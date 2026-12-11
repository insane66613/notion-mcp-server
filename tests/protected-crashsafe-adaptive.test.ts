import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { register } from "../src/operations/registry.js";
import type { OperationDef, OperationName } from "../src/operations/types.js";
import { dispatch } from "../src/dispatch/index.js";
import { beginIdempotentRequest, markDownstreamAttempt, recordItemOutcome } from "../src/dispatch/protected-idempotency.js";
import { guardedFetch, MAX_API_REQUESTS, requestBudgetForecast, withItem, withRequest } from "../src/dispatch/protected-storm.js";

const originalLedgerPath = process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH;
const originalReleasePin = process.env.NOTIONNOW_RESUME_DEPLOYMENT_SHA256;
const name = "set_page_title" as OperationName;
const called: number[] = [];
const transport = vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
const sendGet = () => guardedFetch("https://api.notion.com/v1/pages", { method: "GET" },
  transport, async () => undefined);
let temp: string | undefined;
async function newLedger() {
  temp = await mkdtemp(join(tmpdir(), "notionnow-checkpoints-"));
  process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH = join(temp, "ledger.json");
  return process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH;
}
async function formerOwner(path: string) {
  const state = JSON.parse(await readFile(path, "utf8"));
  const entry = Object.values(state.entries)[0] as Record<string, unknown>;
  entry.owner_pid = 2147483601; // no running process in this fixture
  entry.owner_instance = "previous-dead-generation";
  await writeFile(path, JSON.stringify(state));
}
async function interruptedBatch(values: number[], settled: number[]) {
  const path = await newLedger();
  const idempotency_key = "crash-safe-" + randomUUID();
  const payload = { items: values.map((value) => ({ value })), idempotency_key, concurrency: 1 };
  const admission = await beginIdempotentRequest(name, payload, idempotency_key);
  if (admission.action !== "execute") throw new Error("unexpected durable admission");
  for (const index of settled) {
    await markDownstreamAttempt(admission.context, index, payload.items[index]);
    await recordItemOutcome(admission.context, index,
      { index, ok: true, data: { value: values[index], title: "sensitive record" } });
  }
  return { path, payload, context: admission.context };
}
beforeAll(() => {
  const fixture: OperationDef = {
    name, access: "write", domain: "pages", description: "crash-safe fixture",
    batchable: true, schema: z.object({ value: z.number() }), example: { value: 1 },
    handler: async (arg) => {
      const value = (arg as { value: number }).value;
      called.push(value);
      if (value === 6) return { ok: false, error: {
        code: "request_outcome_unknown", message: "Synthetic provider response missing",
        send_state: "sent_outcome_unknown" as const,
      } };
      if (value === 5) for (let i = 0; i < MAX_API_REQUESTS - 2; i++) await sendGet();
      return { ok: true, data: { value } };
    },
  };
  register(fixture);
});
beforeEach(() => { process.env.NOTIONNOW_RESUME_DEPLOYMENT_SHA256 = "a".repeat(64); });
afterEach(async () => {
  if (originalReleasePin === undefined) delete process.env.NOTIONNOW_RESUME_DEPLOYMENT_SHA256;
  else process.env.NOTIONNOW_RESUME_DEPLOYMENT_SHA256 = originalReleasePin;
  if (originalLedgerPath === undefined) delete process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH;
  else process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH = originalLedgerPath;
  called.length = 0;
  transport.mockClear();
  if (temp) { await rm(temp, { force: true, recursive: true }); temp = undefined; }
});

describe("durably gated non-atomic crash recovery", () => {
  it("skips the confirmed settled prefix after a dead process and dispatches only untouched suffix", async () => {
    const { path, payload } = await interruptedBatch([1, 9], [0]);
    const source = await readFile(path, "utf8");
    expect(source).not.toContain("sensitive record");
    await formerOwner(path);
    const result = await dispatch(name, { ...payload, resume_pending: true });
    expect(result).toMatchObject({
      ok: true, summary: { total: 2, succeeded: 2, failed: 0 },
      results: [{ index: 0, ok: true }, { index: 1, ok: true, data: { value: 9 } }],
      idempotency_receipt: { decision: "accepted" },
    });
    expect(called).toEqual([9]);
    const dedup = await dispatch(name, payload);
    expect(dedup).toMatchObject({ idempotency_receipt: { decision: "deduplicated" } });
    expect(called).toEqual([9]);
  });

  it("refuses takeover while the original owner generation is alive", async () => {
    const { payload } = await interruptedBatch([1, 9], [0]);
    const r = await dispatch(name, { ...payload, resume_pending: true });
    expect(r).toMatchObject({ ok: false, error: { code: "resume_reconciliation_required" } });
    expect(called).toEqual([]);
  });

  it("refuses an orphan that crossed the attempt boundary without a terminal checkpoint", async () => {
    const { path, payload, context } = await interruptedBatch([1, 9], []);
    await markDownstreamAttempt(context, 0, payload.items[0]);
    await formerOwner(path);
    const r = await dispatch(name, { ...payload, resume_pending: true });
    expect(r).toMatchObject({ ok: false, error: { code: "resume_reconciliation_required" } });
    expect(called).toEqual([]);
  });

  it("blocks a stale owner epoch after an atomic ledger takeover", async () => {
    const { path, payload, context } = await interruptedBatch([1, 9], [0]);
    await formerOwner(path);
    const takeover = await beginIdempotentRequest(name, { ...payload, resume_pending: true },
      payload.idempotency_key);
    expect(takeover.action).toBe("resume");
    await expect(markDownstreamAttempt(context, 1, payload.items[1]))
      .rejects.toMatchObject({ code: "idempotency_owner_changed" });
    expect(called).toEqual([]);
  });

  it("blocks another release using the SAME ledger pathname", async () => {
    const { path, payload } = await interruptedBatch([1, 9], [0]);
    await formerOwner(path);
    process.env.NOTIONNOW_RESUME_DEPLOYMENT_SHA256 = "b".repeat(64);
    const r = await dispatch(name, { ...payload, resume_pending: true });
    expect(r).toMatchObject({ ok: false, error: { code: "resume_reconciliation_required" } });
    expect(called).toEqual([]);
  });

  it("rejects a legacy checkpoint without immutable deployment provenance", async () => {
    const { path, payload } = await interruptedBatch([1, 9], [0]);
    await formerOwner(path);
    const state = JSON.parse(await readFile(path, "utf8"));
    delete (Object.values(state.entries)[0] as any).resume_deployment_sha256;
    await writeFile(path, JSON.stringify(state));
    const r = await dispatch(name, { ...payload, resume_pending: true });
    expect(r).toMatchObject({ ok: false, error: { code: "resume_reconciliation_required" } });
    expect(called).toEqual([]);
  });

  it("rejects a tampered immutable release fingerprint before owner-epoch takeover", async () => {
    const { path, payload } = await interruptedBatch([1, 9], [0]);
    await formerOwner(path);
    const state = JSON.parse(await readFile(path, "utf8"));
    (Object.values(state.entries)[0] as any).resume_deployment_sha256 = "b".repeat(64);
    await writeFile(path, JSON.stringify(state));
    const r = await dispatch(name, { ...payload, resume_pending: true });
    expect(r).toMatchObject({ ok: false, error: { code: "resume_reconciliation_required" } });
    expect(called).toEqual([]);
  });

  it("blocks automatic recovery if an immutable release copied the ledger to a new path", async () => {
    const { path, payload } = await interruptedBatch([1, 9], [0]);
    await formerOwner(path);
    const moved = join(temp!, "new-release-ledger.json");
    await copyFile(path, moved);
    process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH = moved;
    const r = await dispatch(name, { ...payload, resume_pending: true });
    expect(r).toMatchObject({ ok: false, error: { code: "resume_reconciliation_required" } });
    expect(called).toEqual([]);
  });

  it("rejects a resume marker for an unknown key without reserving or invoking a write", async () => {
    await newLedger();
    const payload = { items: [{ value: 9 }], concurrency: 1,
      idempotency_key: "never-started-" + randomUUID() };
    const r = await dispatch(name, { ...payload, resume_pending: true });
    expect(r).toMatchObject({ ok: false, error: { code: "resume_key_not_found" } });
    expect(called).toEqual([]);
    const fresh = await dispatch(name, payload);
    expect(fresh).toMatchObject({ ok: true });
    expect(called).toEqual([9]);
  });

  it("blocks recovery when an item has a settled but uncertain provider outcome", async () => {
    const { path, payload, context } = await interruptedBatch([1, 9], []);
    await markDownstreamAttempt(context, 0, payload.items[0]);
    await recordItemOutcome(context, 0, {
      index: 0, ok: false, error: { code: "request_outcome_unknown",
        send_state: "sent_outcome_unknown", message: "provider result unknown" },
    });
    await formerOwner(path);
    const r = await dispatch(name, { ...payload, resume_pending: true });
    expect(r).toMatchObject({ ok: false, error: { code: "resume_reconciliation_required" } });
    expect(called).toEqual([]);
  });

  it("rejects mutation of the original intent or atomic recovery before any new write", async () => {
    const { path, payload } = await interruptedBatch([1, 9], [0]);
    await formerOwner(path);
    expect(await dispatch(name, { ...payload, items: [{ value: 1 }, { value: 8 }], resume_pending: true }))
      .toMatchObject({ ok: false, error: { code: "idempotency_conflict" } });
    expect(await dispatch(name, { ...payload, atomic: true, resume_pending: true }))
      .toMatchObject({ ok: false, error: { code: "resume_not_authorized" } });
    expect(called).toEqual([]);
  });

  it("allows one replacement owner and never duplicates its completed effects", async () => {
    const { path, payload } = await interruptedBatch([1, 9], [0]);
    await formerOwner(path);
    const [a, b] = await Promise.all([
      dispatch(name, { ...payload, resume_pending: true }),
      dispatch(name, { ...payload, resume_pending: true }),
    ]);
    expect([a, b].filter((r: any) => r.ok === true)).toHaveLength(1);
    expect(called).toEqual([9]);
  });
});

describe("conservative adaptive forecast", () => {
  it("stops the suffix immediately on a possibly sent earlier write", async () => {
    await newLedger();
    const result = await dispatch(name, {
      items: [{ value: 6 }, { value: 9 }, { value: 8 }], concurrency: 10,
    });
    expect(called).toEqual([6]);
    expect((result as any).results.map((x: any) => x.ok ? "ok" : x.error.code))
      .toEqual(["request_outcome_unknown", "not_started_reconciliation", "not_started_reconciliation"]);
    expect((result as any).manual_resume).toMatchObject({
      not_started_indices: [1, 2], reconcile_before_resume_indices: [0],
    });
  });

  it("cold start and slow observed items never loosen the hard elapsed-time deadline", async () => {
    let now = 10_000;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const output = await withRequest("time-forecast-fixture", async () => {
        const first = requestBudgetForecast();
        expect(first).toMatchObject({ stop: false, samples: 0,
          predicted_ms: 1000, predicted_api: 3 });
        await withItem(0, async () => { now += 11_000; return { ok: true }; });
        now += 9_000;
        const projected = requestBudgetForecast();
        expect(projected).toMatchObject({ stop: true, reason: "estimated_time_budget",
          samples: 1, observed_max_ms: 11000, predicted_ms: 11750 });
        return { ok: true };
      });
      expect(output.request.api_request_limit).toBe(MAX_API_REQUESTS);
      expect(output.request.timeout_ms).toBe(30_000);
      expect(output.request.budget_exhausted).toBe(false);
    } finally { spy.mockRestore(); }
  });

  it("stops before the next item when observed API cost exceeds the remaining budget", async () => {
    await newLedger();
    const result = await dispatch(name, {
      items: [{ value: 5 }, { value: 9 }, { value: 8 }], concurrency: 10,
    });
    expect(called).toEqual([5]);
    expect((result as any).results.map((x: any) => x.ok ? "ok" : x.error.code))
      .toEqual(["ok", "not_started_forecast", "not_started_forecast"]);
    expect((result as any).manual_resume.not_started_indices).toEqual([1, 2]);
    expect((result as any).request).toMatchObject({
      api_attempts: MAX_API_REQUESTS - 2, budget_exhausted: false, forecast_stops: 1,
      forecast: { reason: "estimated_api_budget", estimator: "max-observed-plus-margin-v1" },
    });
    expect(transport).toHaveBeenCalledTimes(MAX_API_REQUESTS - 2);
  });

  it("continues an explicitly requested completed partial batch using the same key without replaying the settled prefix", async () => {
    await newLedger();
    const payload = {
      items: [{ value: 5 }, { value: 9 }, { value: 8 }],
      concurrency: 1, idempotency_key: "segmented-" + randomUUID(),
    };
    const first = await dispatch(name, payload);
    expect(first).toMatchObject({
      ok: false,
      manual_resume: { not_started_indices: [1, 2], reconcile_before_resume_indices: [] },
    });
    expect(called).toEqual([5]);
    const second = await dispatch(name, { ...payload, resume_pending: true });
    expect(second).toMatchObject({
      ok: true, summary: { total: 3, succeeded: 3, failed: 0 },
    });
    expect(called).toEqual([5, 9, 8]);
    expect(transport).toHaveBeenCalledTimes(MAX_API_REQUESTS - 2);
    const dedup = await dispatch(name, payload);
    expect(dedup).toMatchObject({ idempotency_receipt: { decision: "deduplicated" } });
    expect(called).toEqual([5, 9, 8]);
  });
});
