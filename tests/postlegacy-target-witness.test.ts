import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { beginIdempotentRequest, completeIdempotentRequest, legacyWitnessAllowsNewTarget } from "../src/dispatch/protected-idempotency.js";
const hash = (x: string) => createHash("sha256").update(x).digest("hex");
const oldEntry = () => ({
  operation: "ensure_dashboard_widget", state: "completed",
  operation_result_ok: true, downstream_write_attempted: true,
  updated_at: "2026-12-06T21:52:36.146Z",
});
const nativeView = "431e8db4-6926-81d2-a2d5-000c9fe2091a";
const payload = () => ({ view_id: nativeView, name: "QA one", type: "table" });
function fixture() {
  const entries = { ["a".repeat(64)]: oldEntry() };
  const projection = Object.entries(entries).map(([key, e]) =>
    [key, e.operation, e.updated_at, e.state]).sort((a, b) => a[0].localeCompare(b[0]));
  const key = nativeView.replace(/-/g, "");
  const proof = { version: 1, view_id: key,
    evidence_kind: "operator_native_posthistory_empty_view",
    target_created_time: "2026-12-09T03:20:08.043Z",
    native_request_ids: [randomUUID(), randomUUID()],
    native_read_times: ["2026-12-09T08:06:01Z", "2026-12-09T08:06:02Z"],
    legacy_history_digest: hash(JSON.stringify(projection)),
  };
  return { entries, target_claims: {}, target_admission_witnesses: { [key]: proof } };
}
describe("post-legacy target admission", () => {
  it("permits only the new, independently witnessed view", () => {
    const ledger = fixture();
    expect(legacyWitnessAllowsNewTarget(ledger, "ensure_dashboard_widget", payload())).toBe(true);
    expect(legacyWitnessAllowsNewTarget(ledger, "ensure_dashboard_widget",
      { ...payload(), view_id: randomUUID() })).toBe(false);
    expect(legacyWitnessAllowsNewTarget(ledger, "render_visual_component", payload())).toBe(false);
  });
  it("requires every item in a batch to share a verified target", () => {
    const ledger = fixture();
    expect(legacyWitnessAllowsNewTarget(ledger, "ensure_dashboard_widget",
      { items: [payload(), { ...payload(), name: "QA two" }] })).toBe(true);
    expect(legacyWitnessAllowsNewTarget(ledger, "ensure_dashboard_widget",
      { items: [payload(), { ...payload(), view_id: randomUUID() }] })).toBe(false);
  });
  it("rejects newer and unsettled legacy history", () => {
    const ledger = fixture();
    ledger.entries["b".repeat(64)] = oldEntry();
    expect(legacyWitnessAllowsNewTarget(ledger, "ensure_dashboard_widget", payload())).toBe(false);
    const other = fixture();
    other.entries["a".repeat(64)].state = "pending";
    expect(legacyWitnessAllowsNewTarget(other, "ensure_dashboard_widget", payload())).toBe(false);
  });
  it("rejects altered or nonnative operator evidence", () => {
    const ledger = fixture(), key = nativeView.replace(/-/g, "");
    ledger.target_admission_witnesses[key].target_created_time = "2026-12-07T03:20:08Z";
    expect(legacyWitnessAllowsNewTarget(ledger, "ensure_dashboard_widget", payload())).toBe(false);
    ledger.target_admission_witnesses[key].target_created_time = "2026-12-09T03:20:08Z";
    ledger.target_admission_witnesses[key].native_request_ids[1] =
      ledger.target_admission_witnesses[key].native_request_ids[0];
    expect(legacyWitnessAllowsNewTarget(ledger, "ensure_dashboard_widget", payload())).toBe(false);
  });
});

it("admits the proved new view, preserves history and denies conflicting keys", async () => {
  const dir = await mkdtemp(join(tmpdir(), "notion-legacy-proof-"));
  try {
    const path = join(dir, "notion-idempotency-ledger.json");
    const sample = fixture();
    const ledger = {
      version: 1, hash_salt: "f".repeat(64), target_claims: {},
      entries: sample.entries, target_admission_witnesses: sample.target_admission_witnesses,
    };
    await writeFile(path, JSON.stringify(ledger));
    vi.stubEnv("NOTION_MCP_IDEMPOTENCY_STATE_PATH", path);
    vi.stubEnv("NOTION_MCP_IDEMPOTENCY_TTL_MS", "1");
    const first = await beginIdempotentRequest("ensure_dashboard_widget",
      payload(), "posthistory-widget-1");
    expect(first.action).toBe("execute");
    if (first.action !== "execute") throw Error("missing owner context");
    await completeIdempotentRequest(first.context, { ok: true, data: { id: randomUUID() } });
    const changed = JSON.parse(await readFile(path, "utf8"));
    expect(changed.entries["a".repeat(64)]).toBeDefined();
    expect(changed.target_claims).toBeDefined();
    const duplicate = await beginIdempotentRequest("ensure_dashboard_widget",
      payload(), "posthistory-widget-1");
    expect(duplicate.action).toBe("deduplicated");
    const collision = await beginIdempotentRequest("ensure_dashboard_widget",
      payload(), "posthistory-widget-2");
    expect(collision.action).toBe("rejected");
    expect(collision.error.code).toBe("target_reconciliation_required");
    const unrelated = await beginIdempotentRequest("ensure_dashboard_widget",
      { ...payload(), view_id: randomUUID() }, "posthistory-other-view");
    expect(unrelated.action).toBe("rejected");
    expect(unrelated.error.code).toBe("target_reconciliation_required");
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});
