import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { planLegacyWidgetMigration, type LegacyProof } from "../src/coordination/dashboard-widget-receipt-migration.js";
const scope = { workspaceId: randomUUID(), principalId: randomUUID() };
const key = { dashboardId: randomUUID(), widgetName: "Open Items" };
const providerId = randomUUID(), fingerprint = { version: 1, sha256: "a".repeat(64) };
const k = "b".repeat(64);
function entry(id = k) {
  return { key_hash: id, operation: "ensure_dashboard_widget", request_fingerprint: "sha256:" + "a".repeat(64),
    target_fingerprint: "sha256:" + "c".repeat(64), state: "completed", operation_result_ok: true,
    downstream_write_attempted: true, downstream_write_count: 1, updated_at: new Date().toISOString(),
    attempts: [{ receipt_id: randomUUID() }], submitted_attempt_count: 1, effect_identifiers: [providerId] };
}
function fixture(entries = { [k]: entry() }) {
  const raw = Buffer.from(JSON.stringify({ version: 1, hash_salt: "f".repeat(64), entries }, null, 2) + "\n");
  const proof: LegacyProof = { sha256: createHash("sha256").update(raw).digest("hex"), count: Object.keys(entries).length,
    verifyComplete: () => true, reconcile: () => ({ kind: "widget", scope, key, fingerprint, verifiedProviderId: providerId }) };
  return { raw, proof };
}
describe("legacy migration planning", () => {
  it("requires independently reconciled identity and effect", () => {
    const { raw, proof } = fixture();
    expect(planLegacyWidgetMigration(raw, proof)[0]).toMatchObject({ state: "VERIFIED" });
    expect(() => planLegacyWidgetMigration(raw, { ...proof, verifyComplete: () => false })).toThrow();
    expect(() => planLegacyWidgetMigration(raw, { ...proof, reconcile: () => undefined })).toThrow();
  });
  it("preserves unresolved sends as permanent ambiguity, never a permit", () => {
    const { raw, proof } = fixture({ [k]: { ...entry(), state: "indeterminate" } });
    expect(() => planLegacyWidgetMigration(raw, proof)).toThrow();
    expect(planLegacyWidgetMigration(raw, { ...proof, reconcile: () => ({ kind: "widget", scope, key, fingerprint }) })[0])
      .toMatchObject({ state: "AMBIGUOUS", providerId: null });
  });
  it("rejects missing effects, duplicate logical identity and byte mismatch", () => {
    const noEffect = fixture({ [k]: { ...entry(), effect_identifiers: [] } });
    expect(() => planLegacyWidgetMigration(noEffect.raw, noEffect.proof)).toThrow();
    const other = "d".repeat(64), duplicate = fixture({ [k]: entry(), [other]: entry(other) });
    expect(() => planLegacyWidgetMigration(duplicate.raw, duplicate.proof)).toThrow();
    expect(() => planLegacyWidgetMigration(Buffer.concat([duplicate.raw, Buffer.from(" ")]), duplicate.proof)).toThrow();
  });
});


import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DashboardWidgetReceipts } from "../src/coordination/dashboard-widget-receipts.js";
it("reopens migrated ambiguity without issuing a provider permit", () => {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "widget-migration-")));
  const options = { databasePath: path.join(dir, "history.sqlite"), verifyLocalPath: () => true, verifyScope: () => true };
  const { raw, proof } = fixture({ [k]: { ...entry(), state: "indeterminate" } });
  const result = DashboardWidgetReceipts.migrateLegacy({ ...options, mode: "initialize" }, raw,
    { ...proof, reconcile: () => ({ kind: "widget", scope, key, fingerprint }) });
  try {
    if (result.kind !== "opened") throw Error("migration refused");
    result.ledger.close();
    const next = DashboardWidgetReceipts.open(options);
    if (next.kind !== "opened") throw Error("reopen refused");
    try {
      expect(next.ledger.admit(scope, key, fingerprint, randomUUID())).toMatchObject({ kind: "hold" });
      expect(next.ledger.admit(scope, { ...key, widgetName: "different" }, fingerprint, randomUUID())).toMatchObject({ kind: "hold" });
      expect(next.ledger.recover(scope, key, fingerprint, 1, randomUUID())).toMatchObject({ kind: "hold" });
    } finally { next.ledger.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
