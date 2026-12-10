import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { register } from "../src/operations/registry.js";
import type { OperationDef, OperationName } from "../src/operations/types.js";
import { dispatch } from "../src/dispatch/index.js";
import {
  admissionError, guardedFetch, MAX_API_REQUESTS, MAX_BATCH_ITEMS,
  REQUEST_TIMEOUT_MS, StormContainmentError, requestBudgetExhausted, withItem, withRequest,
} from "../src/dispatch/protected-storm.js";

const originalLedgerPath = process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH;
const fakeName = "set_page_title" as OperationName;
const compensationName = "update_page" as OperationName;
const called: number[] = [];
const compensated: number[] = [];
let deadlineOffsetMs = 0;
let breakLedgerAfterRollback = false;
const syntheticTransport = vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
const budgetFetch = (method: "GET" | "POST") => guardedFetch(
  "https://api.notion.com/v1/pages", { method, ...(method === "POST" ? { body: "{}" } : {}) },
  syntheticTransport, async () => undefined,
);
beforeAll(() => {
  const schema = z.object({ value: z.number() });
  const fake: OperationDef = {
    name: fakeName, access: "write", domain: "pages", description: "budget fixture",
    batchable: true, schema, example: { value: 1 },
    handler: async (input) => {
      const value = (input as { value: number }).value;
      called.push(value);
      if (value === 2) return { ok: false, error: {
        code: "request_budget_exceeded", message: "budget exhausted after a possible write",
      } };
      return { ok: true, data: { value } };
    },
  };
  register(fake);
  register({
    name: compensationName, access: "write", domain: "pages",
    description: "synthetic atomic compensation with exhausted forward budget",
    batchable: true, schema, example: { value: 1 },
    handler: async (input) => {
      const value = (input as { value: number }).value;
      if (value === 1 || value === 4 || value === 7 || value === 9) {
        await budgetFetch("POST");
        return { ok: true, data: { value } };
      }
      if (value === 3) {
        deadlineOffsetMs = REQUEST_TIMEOUT_MS + 2_000;
        await budgetFetch("POST");
        return { ok: true, data: { value } };
      }
      // Consume the rest of the *forward* allowance without a mutation; the
      // next POST must fail before send, leaving the prior item to roll back.
      for (let i = 0; i < MAX_API_REQUESTS - 1; i++) await budgetFetch("GET");
      await budgetFetch("POST");
      return { ok: true, data: { value } };
    },
    rollback: async (value) => {
      if ((value as { value: number }).value === 7) {
        throw Object.assign(new Error("Synthetic durable ledger failure"), { code: "idempotency_state_corrupt" });
      }
      if ((value as { value: number }).value === 4) {
        throw new StormContainmentError("request_outcome_unknown",
          "Synthetic rollback transport outcome unknown.", "Reconcile before retry.",
          undefined, "sent_outcome_unknown");
      }
      await budgetFetch("POST");
      compensated.push((value as { value: number }).value);
      if (breakLedgerAfterRollback && (value as { value: number }).value === 1) {
        // Force the next pre-compensation ledger reservation to read a
        // different ledger. This injects a genuine infrastructure error.
        process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH += ".mismatched";
      }
    },
  } as OperationDef);
});
afterEach(() => {
  if (originalLedgerPath === undefined) delete process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH;
  else process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH = originalLedgerPath;
  called.length = 0;
  compensated.length = 0;
  deadlineOffsetMs = 0;
  breakLedgerAfterRollback = false;
  vi.restoreAllMocks();
  syntheticTransport.mockClear();
});

describe("protected NotionAwkoy budget defaults and admission", () => {
  it("retains the live defaults with additive diagnostics", async () => {
    expect(MAX_BATCH_ITEMS).toBe(20);
    expect(MAX_API_REQUESTS).toBe(60);
    expect(REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(admissionError({ items: Array.from({ length: 21 }, () => ({})) })?.code)
      .toBe("batch_limit_exceeded");
    const output = await withRequest("budget-smoke", async () => ({ ok: true }));
    expect(output.request).toMatchObject({
      api_attempts: 0, api_requests_reserved: 0, api_request_limit: 60,
      timeout_ms: 30_000, budget_exhausted: false, started_item_indices: [],
    });
  });

  it("accepts explicitly bounded overrides and fails closed on oversized budgets", async () => {
    const original = process.env.NOTIONNOW_MAX_API_REQUESTS;
    try {
      process.env.NOTIONNOW_MAX_API_REQUESTS = "90";
      vi.resetModules();
      const allowed = await import("../src/dispatch/protected-storm.js");
      expect(allowed.MAX_API_REQUESTS).toBe(90);
      process.env.NOTIONNOW_MAX_API_REQUESTS = "181";
      vi.resetModules();
      await expect(import("../src/dispatch/protected-storm.js"))
        .rejects.toThrow("NOTIONNOW_MAX_API_REQUESTS must be an integer between 1 and 180");
      process.env.NOTIONNOW_MAX_API_REQUESTS = "garbage";
      vi.resetModules();
      await expect(import("../src/dispatch/protected-storm.js"))
        .rejects.toThrow("NOTIONNOW_MAX_API_REQUESTS must be an integer between 1 and 180");
    } finally {
      if (original === undefined) delete process.env.NOTIONNOW_MAX_API_REQUESTS;
      else process.env.NOTIONNOW_MAX_API_REQUESTS = original;
      vi.resetModules();
    }
  });

  it("counts every outbound attempt and stops before an extra transport", async () => {
    const fetch = vi.fn(async () => new Response("{}", {
      status: 200, headers: { "content-type": "application/json" },
    }));
    const call = () => guardedFetch(
      "https://api.notion.com/v1/pages",
      { method: "POST", body: "{}" }, fetch, async () => undefined,
    );
    const output = await withRequest("budget-exhaustion", async () => {
      for (let i = 0; i < MAX_API_REQUESTS; i++) {
        await withItem(i, call);
      }
      expect(requestBudgetExhausted()).toBe(true);
      let failureCode = "missing_failure";
      try { await withItem(MAX_API_REQUESTS, call); }
      catch (error) { failureCode = (error as { code: string }).code; }
      return { ok: false, error: { code: failureCode } };
    });
    expect(output.error.code).toBe("request_budget_exceeded");
    expect(output.request.api_attempts).toBe(MAX_API_REQUESTS);
    expect(output.request.api_requests_reserved).toBe(MAX_API_REQUESTS);
    expect(output.request.budget_exhausted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(MAX_API_REQUESTS);
    expect(output.request.started_item_indices).toHaveLength(MAX_API_REQUESTS + 1);
  });
});

describe("protected batch budget resumption", () => {
  it("preserves completed outcomes and never launches untouched later writes", async () => {
    process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH = "fixture-protected-ledger-path";
    const result = await dispatch(fakeName, {
      items: [{ value: 1 }, { value: 2 }, { value: 3 }, { value: 4 }],
      concurrency: 10,
    });
    expect(called).toEqual([1, 2]);
    expect((result as any).summary).toEqual({ total: 4, succeeded: 1, failed: 3 });
    expect((result as any).results.map((x: any) => x.ok ? "success" : x.error.code))
      .toEqual(["success", "request_budget_exceeded", "not_started_budget", "not_started_budget"]);
    expect((result as any).manual_resume).toMatchObject({
      automatic_replay: false,
      not_started_indices: [2, 3],
      reconcile_before_resume_indices: [1],
    });
    expect((result as any).manual_resume.not_started_sha256).toHaveLength(2);
    expect((result as any).request.started_item_indices).toEqual([0, 1]);
  });

  it("compensates a successful atomic write with a separate bounded budget", async () => {
    process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH = "fixture-protected-ledger-path";
    const result = await dispatch(compensationName, {
      items: [{ value: 1 }, { value: 2 }], atomic: true, concurrency: 10,
    });
    expect((result as any).ok).toBe(false);
    expect((result as any).rolled_back).toBe(1);
    expect(compensated).toEqual([1]);
    expect((result as any).rollback_outcomes).toMatchObject([
      { index: 0, state: "rolled_back" },
    ]);
    expect((result as any).rollback_request).toMatchObject({
      api_attempts: 1, api_requests_reserved: 1, api_request_limit: 20,
      timeout_ms: 15000,
    });
    expect((result as any).request.api_attempts).toBe(MAX_API_REQUESTS);
    expect(syntheticTransport).toHaveBeenCalledTimes(MAX_API_REQUESTS + 1);
    expect((result as any).manual_resume).toMatchObject({
      pre_send_failed_indices: [1], reconcile_before_resume_indices: [],
    });
    expect((result as any).results[1].error.send_state).toBe("not_sent");
  });

  it("still compensates after the forward request deadline expires", async () => {
    process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH = "fixture-protected-ledger-path";
    const clock = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => clock() + deadlineOffsetMs);
    const result = await dispatch(compensationName, {
      items: [{ value: 1 }, { value: 3 }], atomic: true,
    });
    expect((result as any).ok).toBe(false);
    expect((result as any).results[1].error.send_state).toBe("not_sent");
    expect(compensated).toEqual([1]);
    expect((result as any).rolled_back).toBe(1);
    expect((result as any).rollback_outcomes).toMatchObject([
      { index: 0, state: "rolled_back" },
    ]);
    expect((result as any).rollback_request.api_attempts).toBe(1);
    expect((result as any).request.elapsed_ms).toBeGreaterThanOrEqual(REQUEST_TIMEOUT_MS);
    expect(syntheticTransport).toHaveBeenCalledTimes(2);
  });

  it("includes a forward-successful, rollback-uncertain item in reconciliation", async () => {
    process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH = "fixture-protected-ledger-path";
    const result = await dispatch(compensationName, {
      items: [{ value: 4 }, { value: 2 }], atomic: true,
    });
    expect((result as any).rolled_back).toBe(0);
    expect((result as any).rollback_outcomes).toMatchObject([
      { index: 0, state: "outcome_unknown", error: { send_state: "sent_outcome_unknown" } },
    ]);
    expect((result as any).manual_resume.reconcile_before_resume_indices).toContain(0);
    expect((result as any).results[0].ok).toBe(true);
  });

  it.each([
    { label: "before any rollback success", values: [7, 2], expected: [
      { index: 0, state: "outcome_unknown" },
    ], reconcile: [0], rollbackCount: 0 },
    { label: "after prior compensation, preserving untouched originals",
      values: [9, 7, 1, 2], expected: [
        { index: 2, state: "rolled_back" },
        { index: 1, state: "outcome_unknown" },
        { index: 0, state: "not_started_infrastructure" },
      ], reconcile: [0, 1], rollbackCount: 1 },
  ])("durable rollback failure $label is structured and never replayed", async (caseData) => {
    const root = await mkdtemp(join(tmpdir(), "notionnow-budget-infra-"));
    const key = `synthetic-infra-${randomUUID()}`;
    try {
      process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH = join(root, "ledger.json");
      const input = {
        items: caseData.values.map((value) => ({ value })), atomic: true,
        idempotency_key: key,
      };
      const result = await dispatch(compensationName, input);
      expect(result).toMatchObject({ ok: false,
        error: { code: "idempotency_indeterminate" },
        fatal_error: { code: "idempotency_infrastructure_error" },
        rollback_outcomes: caseData.expected,
        rolled_back: caseData.rollbackCount,
        idempotency_receipt: { durable: false, decision: "indeterminate" },
      });
      const partial = result as any;
      expect(partial.manual_resume.reconcile_before_resume_indices).toEqual(caseData.reconcile);
      expect(partial.rollback_request).toMatchObject({
        api_attempts: caseData.rollbackCount,
        api_request_limit: 20,
      });
      expect(partial.rollback_outcomes).toHaveLength(caseData.expected.length);
      const previousCalls = syntheticTransport.mock.calls.length;
      const repeated = await dispatch(compensationName, input);
      expect(repeated).toMatchObject({ok:false,
        error: { code: "idempotency_indeterminate" },
      });
      expect(syntheticTransport).toHaveBeenCalledTimes(previousCalls);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves prior rollback receipts when the next durable ledger reservation fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "notionnow-budget-ledger-fence-"));
    const originalPath = join(root, "ledger.json");
    try {
      process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH = originalPath;
      breakLedgerAfterRollback = true;
      const input = {
        items: [{ value: 9 }, { value: 1 }, { value: 2 }],
        atomic: true, idempotency_key: `ledger-failure-${randomUUID()}`,
      };
      const result = await dispatch(compensationName, input);
      expect(result).toMatchObject({ ok: false,
        error: { code: "idempotency_indeterminate" },
        fatal_error: { code: "idempotency_infrastructure_error" },
        rollback_outcomes: [
          { index: 1, state: "rolled_back" },
          { index: 0, state: "outcome_unknown" },
        ],
        rolled_back: 1,
        idempotency_receipt: { durable: false },
      });
      expect((result as any).manual_resume.reconcile_before_resume_indices).toEqual([0]);
      expect((result as any).rollback_request).toMatchObject({ api_attempts: 1, api_request_limit: 20 });
      expect(compensated).toEqual([1]);
      const transportCount = syntheticTransport.mock.calls.length;
      process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH = originalPath;
      const replay = await dispatch(compensationName, input);
      expect(replay).toMatchObject({ ok: false, error: { code: "idempotency_indeterminate" } });
      expect(syntheticTransport).toHaveBeenCalledTimes(transportCount);
    } finally {
      breakLedgerAfterRollback = false;
      await rm(root, { recursive: true, force: true });
    }
  });
});
