import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { planReconciliation } from "../scripts/reconcile-legacy-dashboard-ledger.mjs";
const uuid = () => randomUUID();
const witness = () => ({
  view_id: uuid(), native_request_a: uuid(), native_request_b: uuid(),
  created_time: "2026-12-09T03:20:08.043Z",
  read_time_a: "2026-12-09T08:06:01.000Z",
  read_time_b: "2026-12-09T08:06:02.000Z",
  empty_a: true, empty_b: true,
});
const success = () => ({
  operation: "ensure_dashboard_widget", state: "completed",
  downstream_write_attempted: true, downstream_write_count: 1,
  updated_at: "2026-12-06T21:52:36.146Z", operation_result_ok: true,
  stored_result: { ok: true, summary: { total: 1, succeeded: 1, failed: 0 },
    results: [{ ok: true, data: { widget: {
      dashboard_view_id: "test_view1", name: "qa_widget1", id: uuid(),
    } } }] },
});
const rejected = () => ({
  operation: "ensure_dashboard_widget", state: "completed",
  downstream_write_attempted: true, downstream_write_count: 1,
  updated_at: "2026-11-29T14:50:17.461Z", operation_result_ok: false,
  stored_result: { ok: false, summary: { total: 1, succeeded: 0, failed: 1 },
    results: [{ ok: false, error: { code: "validation_error", retryable: false } }] },
});
function fixture() {
  return { version: 1, hash_salt: "a".repeat(64), target_claims: {}, entries: {
    s0: success(), s1: success(), r0: rejected(),
    unrelated: { operation: "set_page_properties", state: "indeterminate",
      downstream_write_attempted: true, updated_at: "2026-12-08T23:00:00Z" },
  } };
}
const sha = "b".repeat(64);
test("attests only a newly created target without modifying old receipts", () => {
  const ledger = fixture(), w = witness();
  const before = JSON.stringify(ledger);
  const { next, summary } = planReconciliation(ledger, w, sha);
  assert.equal(summary.legacy, 3);
  assert.equal(JSON.stringify(ledger), before);
  assert.equal(JSON.stringify(next.entries), JSON.stringify(ledger.entries));
  assert.deepEqual(next.target_claims, {});
  const key = w.view_id.replace(/-/g, "").toLowerCase();
  assert.equal(next.target_admission_witnesses[key].view_id, key);
  assert.equal(next.target_admission_witnesses[key].original_ledger_sha256, sha);
});
test("historical native-target effects are preserved, not declared harmless", () => {
  const ledger = fixture();
  ledger.entries.s0.stored_result.results[0].data.widget.dashboard_view_id = uuid();
  const { next } = planReconciliation(ledger, witness(), sha);
  assert.deepEqual(next.entries.s0, ledger.entries.s0);
});
test("rejects unknown or in-flight targeted writes", () => {
  const ledger = fixture(); ledger.entries.s1.state = "pending";
  assert.throws(() => planReconciliation(ledger, witness(), sha), /UNRESOLVED_LEGACY_ITEM/);
});
test("historical completed errors stay untouched even if their outcome is uncertain", () => {
  const ledger = fixture(); ledger.entries.r0.stored_result.results[0].error.code = "timeout";
  const { next } = planReconciliation(ledger, witness(), sha);
  assert.deepEqual(next.entries.r0, ledger.entries.r0);
});
test("rejects target predating the historical operations", () => {
  const w = witness(); w.created_time = "2026-12-06T22:00:00.000Z";
  assert.throws(() => planReconciliation(fixture(), w, sha), /TARGET_NOT_NEWER_THAN_HISTORY/);
});
test("rejects conflicting claims and repeated migrations", () => {
  const ledger = fixture();
  ledger.target_claims["sha256:" + "f".repeat(64)] = "a".repeat(64);
  assert.throws(() => planReconciliation(ledger, witness(), sha), /LEDGER_BASELINE_UNEXPECTED/);
  const w = witness(), prior = fixture(); prior.target_admission_witnesses = {
    [w.view_id.replace(/-/g, "").toLowerCase()]: { version: 1 },
  };
  assert.throws(() => planReconciliation(prior, w, sha), /TARGET_ALREADY_WITNESSED/);
});
test("rejects dishonest or insufficient native witnesses", () => {
  const w = witness(); w.empty_b = false;
  assert.throws(() => planReconciliation(fixture(), w, sha), /NATIVE_WITNESS_INVALID/);
  const v = witness(); v.native_request_b = v.native_request_a;
  assert.throws(() => planReconciliation(fixture(), v, sha), /NATIVE_WITNESS_INVALID/);
});
