import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { register } from "../src/operations/registry.js";
import type { OperationDef, OperationName } from "../src/operations/types.js";
import { dispatch } from "../src/dispatch/index.js";
import {
  admissionError, guardedFetch, MAX_API_REQUESTS, MAX_BATCH_ITEMS,
  REQUEST_TIMEOUT_MS, requestBudgetExhausted, withItem, withRequest,
} from "../src/dispatch/protected-storm.js";

const originalLedgerPath = process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH;
const fakeName = "set_page_title" as OperationName;
const called: number[] = [];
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
});
afterEach(() => {
  if (originalLedgerPath === undefined) delete process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH;
  else process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH = originalLedgerPath;
  called.length = 0;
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
});
