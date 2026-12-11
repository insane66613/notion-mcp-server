import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  getApprovedDashboardWidgetLedger,
  parseApprovedWidgetPolicy,
} from "../src/coordination/protected-widget-ledger.js";

const modules = [
  "coordination/dashboard-widget-receipts.js",
  "coordination/widget-runtime-attestation.js",
  "coordination/protected-widget-ledger.js",
  "coordination/widget-create-protocol.js",
  "coordination/widget-identity.js",
  "operations/views.js",
  "services/notion.js",
];
function approved() {
  return {
    schema_version: 2, approval_id: randomUUID(), workspace_id: randomUUID(),
    principal_id: randomUUID(),
    windows_service_sid_sha256: "500fc917a1a4ab8da4cbc487a0da50c1c37cfa3b445705debdb50bf89653bdf9",
    allowed_dashboard_view_ids: [randomUUID()],
    approved_modules: Object.fromEntries(modules.map(s =>
      [s, createHash("sha256").update(s).digest("hex")])),
  };
}
const bytes = (v: unknown) => Buffer.from(JSON.stringify(v), "utf8");

describe("protected Dashboard ledger activation policy", () => {
  it("accepts only a complete, exact v2 policy shape", () => {
    const p = approved();
    expect(parseApprovedWidgetPolicy(bytes(p))).toMatchObject(p);
    expect(parseApprovedWidgetPolicy(bytes({ ...p, schema_version: 1 }))).toBeUndefined();
    expect(parseApprovedWidgetPolicy(bytes({ ...p, enabled: true }))).toBeUndefined();
    expect(parseApprovedWidgetPolicy(bytes({ ...p,
      windows_service_sid_sha256: "a".repeat(64),
    }))).toBeUndefined();
    expect(parseApprovedWidgetPolicy(bytes({ ...p, approved_modules: {} }))).toBeUndefined();
    expect(parseApprovedWidgetPolicy(bytes({ ...p, approved_modules: {
      ...p.approved_modules, "extra.js": "a".repeat(64),
    } }))).toBeUndefined();
    expect(parseApprovedWidgetPolicy(bytes({ ...p, workspace_id: randomUUID().slice(0, 30) })))
      .toBeUndefined();
  });
  it("refuses a duplicate Dashboard allowlist and malformed build digests", () => {
    const p = approved();
    expect(parseApprovedWidgetPolicy(bytes({ ...p, allowed_dashboard_view_ids: [
      p.allowed_dashboard_view_ids[0], p.allowed_dashboard_view_ids[0].replace(/-/g, ""),
    ] }))).toBeUndefined();
    expect(parseApprovedWidgetPolicy(bytes({ ...p, allowed_dashboard_view_ids: [] })))
      .toBeUndefined();
    expect(parseApprovedWidgetPolicy(bytes({ ...p, approved_modules: {
      ...p.approved_modules, "operations/views.js": "f".repeat(63),
    } }))).toBeUndefined();
    expect(parseApprovedWidgetPolicy(Buffer.alloc(8193))).toBeUndefined();
    expect(parseApprovedWidgetPolicy(Buffer.from("{bad json"))).toBeUndefined();
  });
  it("rejects nil UUIDs at every operator approval and target boundary", () => {
    const p = approved();
    const nil = "00000000-0000-0000-0000-000000000000";
    for (const field of ["approval_id", "workspace_id", "principal_id"] as const) {
      expect(parseApprovedWidgetPolicy(bytes({ ...p, [field]: nil }))).toBeUndefined();
      expect(parseApprovedWidgetPolicy(bytes({ ...p, [field]: nil.replace(/-/g, "") })))
        .toBeUndefined();
    }
    expect(parseApprovedWidgetPolicy(bytes({ ...p, allowed_dashboard_view_ids: [nil] })))
      .toBeUndefined();
    expect(parseApprovedWidgetPolicy(bytes({ ...p,
      allowed_dashboard_view_ids: [nil.replace(/-/g, "")],
    }))).toBeUndefined();
    expect(getApprovedDashboardWidgetLedger(nil)).toBeUndefined();
  });
  it("never authorizes arbitrary or syntactically invalid Dashboard IDs", () => {
    expect(getApprovedDashboardWidgetLedger("")).toBeUndefined();
    expect(getApprovedDashboardWidgetLedger("../test")).toBeUndefined();
    expect(getApprovedDashboardWidgetLedger("00000000")).toBeUndefined();
    // A fresh random UUID is not an operator-allowlisted live Dashboard.
    expect(getApprovedDashboardWidgetLedger(randomUUID())).toBeUndefined();
  });
});
