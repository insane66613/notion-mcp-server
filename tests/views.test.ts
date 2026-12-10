import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";

type Call = { method: string; args: unknown };
const calls: Call[] = [];

const notionStub = {
  pages: { retrieve: vi.fn() },
  databases: { retrieve: vi.fn(), create: vi.fn(), update: vi.fn() },
  dataSources: { retrieve: vi.fn() },
  views: {
    list: vi.fn(),
    retrieve: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    queries: { create: vi.fn(), results: vi.fn(), delete: vi.fn() },
  },
};

vi.mock("../src/services/notion.js", () => ({ getClient: async () => notionStub }));

import { initOperations } from "../src/operations/index.js";
import { dispatch } from "../src/dispatch/index.js";

beforeAll(async () => {
  await initOperations();
});

beforeEach(() => {
  calls.length = 0;
  const resetAll = (obj: unknown): void => {
    if (typeof obj === "function" && "mockReset" in (obj as object)) {
      (obj as ReturnType<typeof vi.fn>).mockReset();
      return;
    }
    if (obj && typeof obj === "object")
      for (const v of Object.values(obj as Record<string, unknown>)) resetAll(v);
  };
  resetAll(notionStub);
});

// ────────────────────────────────────────────────────────────────────────
// get_view
// ────────────────────────────────────────────────────────────────────────

describe("get_view", () => {
  it("retrieves and slims a view", async () => {
    notionStub.views.retrieve.mockImplementation(async (args) => {
      calls.push({ method: "views.retrieve", args });
      return {
        object: "view",
        id: "v-1",
        name: "In Progress",
        type: "board",
        filter: { x: 1 },
        sorts: [],
        configuration: { huge: "blob" },
      };
    });
    const res = (await dispatch("get_view", { view_id: "v-1" })) as { ok: boolean; data: any };
    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({ id: "v-1", name: "In Progress", type: "board", filter: { x: 1 } });
    // configuration is omitted unless verbose
    expect(res.data).not.toHaveProperty("configuration");
    expect(calls[0]).toMatchObject({ method: "views.retrieve", args: { view_id: "v-1" } });
  });

  it("returns the full object with verbose:true", async () => {
    notionStub.views.retrieve.mockResolvedValue({
      object: "view",
      id: "v-1",
      name: "X",
      type: "table",
      configuration: { huge: "blob" },
    });
    const res = (await dispatch("get_view", { view_id: "v-1", verbose: true })) as { ok: boolean; data: any };
    expect(res.data).toHaveProperty("configuration");
  });
});

// ────────────────────────────────────────────────────────────────────────
// list_views
// ────────────────────────────────────────────────────────────────────────

describe("list_views", () => {
  it("hydrates view refs to {id,name,type} by default", async () => {
    notionStub.views.list.mockImplementation(async (args) => {
      calls.push({ method: "views.list", args });
      return {
        object: "list",
        results: [
          { object: "view", id: "v-1" },
          { object: "view", id: "v-2" },
        ],
        has_more: false,
        next_cursor: null,
      };
    });
    notionStub.views.retrieve.mockImplementation(async ({ view_id }) => ({
      object: "view",
      id: view_id,
      name: `N-${view_id}`,
      type: "table",
    }));
    const res = (await dispatch("list_views", { database_id: "db-1" })) as { ok: boolean; data: any };
    expect(res.ok).toBe(true);
    expect(res.data.results).toEqual([
      { id: "v-1", name: "N-v-1", type: "table" },
      { id: "v-2", name: "N-v-2", type: "table" },
    ]);
    expect(calls[0]).toMatchObject({ method: "views.list", args: { database_id: "db-1" } });
  });

  it("returns raw ids when hydrate:false (no retrieve calls)", async () => {
    notionStub.views.list.mockResolvedValue({
      object: "list",
      results: [{ object: "view", id: "v-9" }],
      has_more: false,
      next_cursor: null,
    });
    const res = (await dispatch("list_views", { database_id: "db-1", hydrate: false })) as {
      ok: boolean;
      data: any;
    };
    expect(res.data.results).toEqual([{ id: "v-9" }]);
    expect(notionStub.views.retrieve).not.toHaveBeenCalled();
  });

  it("rejects when neither database_id nor data_source_id is given", async () => {
    const res = (await dispatch("list_views", {})) as { ok: boolean };
    expect(res.ok).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────────
// query_view
// ────────────────────────────────────────────────────────────────────────

describe("query_view", () => {
  describe.each([false, true])("hydration completeness (paginate=%s)", (paginate) => {
    const cases = [
      { label: "401 authentication failure", status: 401, code: "unauthorized", mixed: false },
      { label: "403 authorization failure", status: 403, code: "restricted_resource", mixed: false },
      { label: "429 rate limit", status: 429, code: "rate_limited", mixed: false },
      { label: "mixed success and deleted row", status: 404, code: "object_not_found", mixed: true },
      { label: "all rows succeed", status: 0, code: "", mixed: false },
    ];

    it.each(cases)("$label", async ({ status, code, mixed }) => {
      const refs = [{ id: "p-1" }, { id: "p-2" }];
      notionStub.views.queries.create.mockResolvedValue({
        id: "q-hydration", total_count: 2,
        results: paginate ? refs.slice(0, 1) : refs,
        has_more: paginate, next_cursor: paginate ? "c1" : null,
      });
      notionStub.views.queries.results.mockResolvedValue({
        id: "q-hydration", results: refs.slice(1), has_more: false, next_cursor: null,
      });
      const sensitive = "synthetic-sensitive-provider-detail";
      notionStub.pages.retrieve.mockImplementation(async ({ page_id }) => {
        if (status && (!mixed || page_id === "p-2")) {
          throw Object.assign(new Error(sensitive), { status, code });
        }
        return {
          object: "page", id: page_id,
          properties: { Name: { type: "title", title: [{ plain_text: `T-${page_id}` }] } },
          url: `https://n/${page_id}`, parent: { type: "database_id", database_id: "db" },
        };
      });
      const res = (await dispatch("query_view", {
        view_id: "v-1", paginate,
      })) as { ok: boolean; data: any };
      expect(res.ok).toBe(true);
      expect(res.data.total_count).toBe(2);
      expect(res.data.results.map((row: { id: string }) => row.id)).toEqual(["p-1", "p-2"]);
      expect(res.data.continuation_available).toBe(false);
      expect(notionStub.pages.retrieve).toHaveBeenCalledTimes(2);
      expect(notionStub.views.queries.results).toHaveBeenCalledTimes(paginate ? 1 : 0);
      expect(notionStub.views.queries.delete).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(res)).not.toContain(sensitive);
      if (status) {
        expect(res.data).toMatchObject({
          incomplete: true, truncated: true, hydration_failed_count: mixed ? 1 : 2,
          ...(paginate ? { incomplete_reasons: ["hydration_failed"] }
            : { incomplete_reason: "hydration_failed", incomplete_reasons: ["hydration_failed"] }),
        });
        expect(res.data.results[1]).toEqual({ id: "p-2", _hydration_failed: true });
        if (mixed) expect(res.data.results[0]).toMatchObject({ id: "p-1", title: "T-p-1" });
        else expect(res.data.results[0]).toEqual({ id: "p-1", _hydration_failed: true });
      } else {
        expect(res.data.truncated).toBe(false);
        expect(res.data).not.toHaveProperty("incomplete");
        expect(res.data).not.toHaveProperty("incomplete_reason");
        expect(res.data).not.toHaveProperty("incomplete_reasons");
        expect(res.data).not.toHaveProperty("hydration_failed_count");
        expect(res.data.results[0]).toMatchObject({ id: "p-1", title: "T-p-1" });
        expect(res.data.results[1]).toMatchObject({ id: "p-2", title: "T-p-2" });
      }
    });

    it("preserves upstream incompleteness alongside hydration failure", async () => {
      notionStub.views.queries.create.mockResolvedValue({
        id: "q-hydration-upstream", results: [{ id: "p-1" }], has_more: false,
        request_status: { type: "incomplete", incomplete_reason: "provider_timeout" },
      });
      notionStub.pages.retrieve.mockRejectedValue(new Error("synthetic failure"));
      const res = await dispatch("query_view", { view_id: "v-1", paginate });
      expect(res).toMatchObject({ ok: true, data: {
        results: [{ id: "p-1", _hydration_failed: true }],
        incomplete: true, truncated: true, hydration_failed_count: 1,
        incomplete_reasons: ["provider_timeout", "hydration_failed"],
        ...(!paginate ? { incomplete_reason: "provider_timeout" } : {}),
      } });
    });
  });

  it.each(["initial", "later"])(
    "marks %s missing or whitespace cursor as incomplete",
    async (stage) => {
      notionStub.views.queries.create.mockResolvedValue({
        id: "q-cursor-missing",
        results: [{ id: "p-1" }], has_more: true,
        next_cursor: stage === "later" ? "c1" : null,
      });
      if (stage === "later") {
        let pages = 0;
        notionStub.views.queries.results.mockImplementation(async () => {
          if (++pages > 3) throw new Error("unbounded whitespace cursor");
          return {
            id: "q-cursor-missing",
            results: [{ id: "p-2" }], has_more: true,
            next_cursor: "   ",
          };
        });
      }
      const response = await dispatch("query_view", {
        view_id: "v-1", hydrate: false, paginate: true,
      });
      expect(response).toMatchObject({ ok: true, data: {
        truncated: true, incomplete: true,
        incomplete_reasons: ["missing_cursor"],
        continuation_available: false,
      } });
      expect(notionStub.views.queries.results).toHaveBeenCalledTimes(stage === "later" ? 1 : 0);
      expect(notionStub.views.queries.delete).toHaveBeenCalledTimes(1);
    }
  );

  it("quarantines a repeated cursor on a zero-row query job", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      id: "q-cycle", results: [], has_more: true, next_cursor: "c1",
    });
    let pages = 0;
    notionStub.views.queries.results.mockImplementation(async () => {
      if (++pages > 3) throw new Error("unbounded repeated cursor");
      return { id: "q-cycle", results: [], has_more: true, next_cursor: "c1" };
    });
    const response = await dispatch("query_view", {
      view_id: "v-1", hydrate: false, paginate: true,
    });
    expect(response).toMatchObject({ ok: true, data: {
      results: [], truncated: true, incomplete: true,
      incomplete_reasons: ["repeated_cursor"], pages_walked: 2,
      continuation_available: false,
    } });
    expect(notionStub.views.queries.results).toHaveBeenCalledTimes(1);
    expect(notionStub.views.queries.delete).toHaveBeenCalledTimes(1);
  });

  it("bounds distinct-cursor empty responses after four no-progress pages", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      id: "q-unique", results: [], has_more: true, next_cursor: "c0",
    });
    let count = 0;
    notionStub.views.queries.results.mockImplementation(async () => ({
      id: "q-unique", results: [], has_more: true, next_cursor: `c${++count}`,
    }));
    const result = await dispatch("query_view", {
      view_id: "v-1", paginate: true, hydrate: false,
    });
    expect(result).toMatchObject({ ok: true, data: {
      truncated: true, incomplete: true,
      incomplete_reasons: ["no_progress"],
      pages_walked: 4, continuation_available: false,
    } });
    expect(notionStub.views.queries.results).toHaveBeenCalledTimes(3);
    expect(notionStub.views.queries.delete).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: "missing", id: undefined },
    { label: "empty", id: "" },
    { label: "whitespace", id: "   " },
  ])("rejects an invalid initial query job ID ($label) before hydration or cleanup", async ({ id }) => {
    notionStub.views.queries.create.mockResolvedValue({
      ...(id === undefined ? {} : { id }),
      results: [{ id: "p-1" }], has_more: true, next_cursor: "c1",
    });
    const response = await dispatch("query_view", {
      view_id: "v-1", hydrate: false, paginate: true,
    });
    expect(response).toMatchObject({
      ok: false, error: { code: "view_query_response_incomplete" },
    });
    expect(notionStub.views.queries.results).not.toHaveBeenCalled();
    expect(notionStub.views.queries.delete).not.toHaveBeenCalled();
    expect(notionStub.pages.retrieve).not.toHaveBeenCalled();
  });

  it.each([
    { id: "q-no-rows", has_more: false },
    { id: "q-no-completion", results: [{ id: "p-1" }] },
  ])("rejects malformed upstream query metadata instead of claiming completeness: %j", async (first) => {
    notionStub.views.queries.create.mockResolvedValue(first);
    const response = await dispatch("query_view", { view_id: "v-1", hydrate: false });
    expect(response).toMatchObject({
      ok: false,
      error: { code: "view_query_response_incomplete" },
    });
    expect(notionStub.views.queries.delete).toHaveBeenCalledWith({
      view_id: "v-1", query_id: first.id,
    });
  });

  it.each(["initial", "later"])(
    "flags missing continuation cursor on %s page without falsely claiming completeness",
    async (stage) => {
      notionStub.views.queries.create.mockResolvedValue({
        id: "q-no-cursor", results: [{ id: "p-1" }], has_more: true,
        next_cursor: stage === "later" ? "c1" : null,
      });
      if (stage === "later") {
        notionStub.views.queries.results.mockResolvedValue({
          id: "q-no-cursor", results: [{ id: "p-2" }], has_more: true,
          next_cursor: "   ",
        });
      }
      const response = await dispatch("query_view", {
        view_id: "v-1", hydrate: false, paginate: true,
      });
      expect(response).toMatchObject({ ok: true, data: {
        truncated: true, incomplete: true,
        incomplete_reasons: ["missing_cursor"],
        continuation_available: false,
      } });
      expect(notionStub.views.queries.results).toHaveBeenCalledTimes(stage === "later" ? 1 : 0);
      expect(notionStub.views.queries.delete).toHaveBeenCalledTimes(1);
    }
  );

  it("stops a repeated cursor even if empty pages never advance the row count", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      id: "q-repeat", results: [], has_more: true, next_cursor: "c1",
    });
    notionStub.views.queries.results.mockResolvedValue({
      id: "q-repeat", results: [], has_more: true, next_cursor: "c1",
    });
    const response = await dispatch("query_view", {
      view_id: "v-1", hydrate: false, paginate: true,
    });
    expect(response).toMatchObject({ ok: true, data: {
      results: [], truncated: true, incomplete: true,
      incomplete_reasons: ["repeated_cursor"], pages_walked: 2,
      continuation_available: false,
    } });
    expect(notionStub.views.queries.results).toHaveBeenCalledTimes(1);
    expect(notionStub.views.queries.delete).toHaveBeenCalledTimes(1);
  });

  it("quarantines an empty stream after four provider pages", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      id: "q-empty", results: [], has_more: true, next_cursor: "c0",
    });
    let sequence = 0;
    notionStub.views.queries.results.mockImplementation(async () => ({
      id: "q-empty", results: [], has_more: true, next_cursor: `c${++sequence}`,
    }));
    const response = await dispatch("query_view", {
      view_id: "v-1", hydrate: false, paginate: true,
    });
    expect(response).toMatchObject({ ok: true, data: {
      results: [], truncated: true, incomplete: true,
      incomplete_reasons: ["no_progress"], pages_walked: 4,
      continuation_available: false,
    } });
    expect(notionStub.views.queries.results).toHaveBeenCalledTimes(3);
    expect(notionStub.views.queries.delete).toHaveBeenCalledTimes(1);
  });

  it("caps advancing one-row pages independently of the row quota", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      id: "q-page-cap", results: [{ id: "r0" }],
      has_more: true, next_cursor: "c1",
    });
    let next = 1;
    notionStub.views.queries.results.mockImplementation(async () => {
      const n = next++;
      return {
        id: "q-page-cap", results: [{ id: `r${n}` }],
        has_more: true, next_cursor: `c${n + 1}`,
      };
    });
    const res = await dispatch("query_view", {
      view_id: "v-1", paginate: true, page_size: 1,
      page_limit: 1000, hydrate: false,
    });
    expect(res).toMatchObject({ ok: true, data: {
      truncated: true, incomplete: true,
      incomplete_reasons: ["page_walk_limit"],
      pages_walked: 64, continuation_available: false,
    } });
    expect((res as { data: { results: unknown[] } }).data.results).toHaveLength(64);
    expect(notionStub.views.queries.results).toHaveBeenCalledTimes(63);
    expect(notionStub.views.queries.delete).toHaveBeenCalledTimes(1);
  });

  it("accepts exactly 64 terminal populated pages without false truncation", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      id: "q-64-complete", results: [{ id: "r0" }],
      has_more: true, next_cursor: "c1",
    });
    let next = 1;
    notionStub.views.queries.results.mockImplementation(async () => {
      const n = next++;
      return {
        id: "q-64-complete", results: [{ id: `r${n}` }],
        has_more: n < 63, next_cursor: n < 63 ? `c${n + 1}` : null,
      };
    });
    const res = await dispatch("query_view", {
      view_id: "v-1", paginate: true, page_size: 1,
      page_limit: 1000, hydrate: false,
    });
    expect(res).toMatchObject({ ok: true, data: {
      truncated: false, pages_walked: 64, continuation_available: false,
    } });
    expect((res as { data: { results: unknown[] } }).data.results).toHaveLength(64);
    expect((res as { data: object }).data).not.toHaveProperty("incomplete");
    expect(notionStub.views.queries.results).toHaveBeenCalledTimes(63);
    expect(notionStub.views.queries.delete).toHaveBeenCalledTimes(1);
  });

  it("preserves complete 1000-row pagination over 20 populated pages", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      id: "q-rows", total_count: 1000,
      results: Array.from({ length: 50 }, (_, n) => ({ id: `r${n}` })),
      has_more: true, next_cursor: "c1",
    });
    let pageNumber = 1;
    notionStub.views.queries.results.mockImplementation(async () => {
      const n = pageNumber++;
      return {
        id: "q-rows",
        results: Array.from({ length: 50 }, (_, i) => ({ id: `r${n * 50 + i}` })),
        has_more: n < 19, next_cursor: n < 19 ? `c${n + 1}` : null,
      };
    });
    const result = await dispatch("query_view", {
      view_id: "v-1", paginate: true, page_size: 50,
      page_limit: 1000, hydrate: false,
    });
    expect(result).toMatchObject({ ok: true, data: {
      truncated: false, pages_walked: 20,
      continuation_available: false, total_count: 1000,
    } });
    expect((result as { data: { results: unknown[] } }).data.results).toHaveLength(1000);
    expect((result as { data: object }).data).not.toHaveProperty("incomplete");
    expect(notionStub.views.queries.results).toHaveBeenCalledTimes(19);
    expect(notionStub.views.queries.delete).toHaveBeenCalledTimes(1);
  });

  it("allows intermittent empty pages without a false no-progress hold", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      id: "q-intermittent", results: [], has_more: true, next_cursor: "c1",
    });
    const batches = [
      { results: [], has_more: true },
      { results: [{ id: "r1" }], has_more: true },
      { results: [], has_more: true },
      { results: [], has_more: true },
      { results: [{ id: "r2" }], has_more: false },
    ];
    let index = 0;
    notionStub.views.queries.results.mockImplementation(async () => {
      const n = index++;
      return { id: "q-intermittent", ...batches[n], next_cursor: `c${n + 2}` };
    });
    const res = await dispatch("query_view", {
      view_id: "v-1", paginate: true, hydrate: false,
    });
    expect(res).toMatchObject({ ok: true, data: {
      results: [{ id: "r1" }, { id: "r2" }],
      truncated: false, pages_walked: 6,
    } });
    expect((res as { data: object }).data).not.toHaveProperty("incomplete");
    expect(notionStub.views.queries.results).toHaveBeenCalledTimes(5);
    expect(notionStub.views.queries.delete).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed follow-up pages while still deleting the server-side query", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      id: "q-later-missing", results: [{ id: "p-1" }],
      has_more: true, next_cursor: "c1",
    });
    notionStub.views.queries.results.mockResolvedValue({
      id: "q-later-missing", results: [{ id: "p-2" }],
      // has_more missing: this must not be silently treated as terminal.
    });
    const response = await dispatch("query_view", {
      view_id: "v-1", hydrate: false, paginate: true,
    });
    expect(response).toMatchObject({
      ok: false, error: { code: "view_query_response_incomplete" },
    });
    expect(notionStub.views.queries.delete).toHaveBeenCalledWith({
      view_id: "v-1", query_id: "q-later-missing",
    });
  });

  it("creates a query and hydrates first-page ids to rows", async () => {
    notionStub.views.queries.create.mockImplementation(async (args) => {
      calls.push({ method: "views.queries.create", args });
      return {
        object: "view_query",
        id: "q-1",
        view_id: "v-1",
        total_count: 2,
        results: [{ id: "p-1" }, { id: "p-2" }],
        has_more: false,
        next_cursor: null,
      };
    });
    notionStub.pages.retrieve.mockImplementation(async ({ page_id }) => ({
      object: "page",
      id: page_id,
      properties: { Name: { type: "title", title: [{ plain_text: `T-${page_id}` }] } },
      url: `https://n/${page_id}`,
      parent: { type: "database_id", database_id: "db" },
    }));
    const res = (await dispatch("query_view", { view_id: "v-1" })) as { ok: boolean; data: any };
    expect(res.ok).toBe(true);
    expect(res.data.total_count).toBe(2);
    expect(res.data.results).toHaveLength(2);
    expect(res.data.results[0]).toMatchObject({ id: "p-1", title: "T-p-1" });
    expect(calls[0]).toMatchObject({ method: "views.queries.create", args: { view_id: "v-1" } });
  });

  it("does not expose a dead cursor after one-shot query cleanup", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      object: "view_query", id: "q-one-shot", view_id: "v-1",
      total_count: 3, results: [{ id: "p-1" }],
      has_more: true, next_cursor: "c-dead",
    });
    const res = (await dispatch("query_view", {
      view_id: "v-1", hydrate: false,
    })) as { ok: boolean; data: any };
    expect(res.ok).toBe(true);
    expect(res.data.results).toEqual([{ id: "p-1" }]);
    expect(res.data.truncated).toBe(true);
    expect(res.data.has_more).toBe(true); // informational: upstream rows remain
    expect(res.data.continuation_available).toBe(false);
    expect(res.data).not.toHaveProperty("next_cursor");
    expect(notionStub.views.queries.delete).toHaveBeenCalledWith({
      view_id: "v-1", query_id: "q-one-shot",
    });
  });

  it("marks first-page incomplete without a reusable cursor", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      object: "view_query", id: "q-incomplete", view_id: "v-1",
      results: [{ id: "p-1" }], has_more: false, next_cursor: null,
      request_status: { type: "incomplete", incomplete_reason: "query_result_limit_reached" },
    });
    const res = (await dispatch("query_view", {
      view_id: "v-1", hydrate: false,
    })) as { ok: boolean; data: any };
    expect(res.data.truncated).toBe(true);
    expect(res.data.incomplete).toBe(true);
    expect(res.data.incomplete_reason).toBe("query_result_limit_reached");
    expect(res.data).not.toHaveProperty("next_cursor");
  });

  it("returns ids only when hydrate:false (no page retrieves)", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      object: "view_query",
      id: "q-2",
      view_id: "v-1",
      total_count: 1,
      results: [{ id: "p-9" }],
      has_more: false,
      next_cursor: null,
    });
    const res = (await dispatch("query_view", { view_id: "v-1", hydrate: false })) as {
      ok: boolean;
      data: any;
    };
    expect(res.data.results).toEqual([{ id: "p-9" }]);
    expect(notionStub.pages.retrieve).not.toHaveBeenCalled();
  });

  it("surfaces truncated when request_status is incomplete", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      object: "view_query",
      id: "q-3",
      view_id: "v-1",
      total_count: 5000,
      results: [{ id: "p-1" }],
      has_more: true,
      next_cursor: "c1",
      request_status: { type: "incomplete", incomplete_reason: "query_result_limit_reached" },
    });
    const res = (await dispatch("query_view", {
      view_id: "v-1",
      hydrate: false,
      paginate: true,
      page_limit: 1,
    })) as { ok: boolean; data: any };
    expect(res.data.truncated).toBe(true);
  });

  it("walks pages when paginate:true", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      object: "view_query",
      id: "q-4",
      view_id: "v-1",
      total_count: 3,
      results: [{ id: "p-1" }],
      has_more: true,
      next_cursor: "c1",
    });
    notionStub.views.queries.results.mockResolvedValue({
      object: "view_query",
      id: "q-4",
      view_id: "v-1",
      results: [{ id: "p-2" }, { id: "p-3" }],
      has_more: false,
      next_cursor: null,
    });
    const res = (await dispatch("query_view", {
      view_id: "v-1",
      hydrate: false,
      paginate: true,
    })) as { ok: boolean; data: any };
    expect(res.data.results).toEqual([{ id: "p-1" }, { id: "p-2" }, { id: "p-3" }]);
    expect(res.data.pages_walked).toBe(2);
    expect(notionStub.views.queries.delete).toHaveBeenCalled();
  });

  it("preserves distinct incomplete reasons across paginated response pages", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      object: "view_query", id: "q-reasons", view_id: "v-1", total_count: 2,
      results: [{ id: "p-1" }], has_more: true, next_cursor: "c1",
      request_status: { type: "incomplete", incomplete_reason: "query_result_limit_reached" },
    });
    notionStub.views.queries.results.mockResolvedValue({
      object: "view_query", id: "q-reasons", view_id: "v-1",
      results: [{ id: "p-2" }], has_more: false, next_cursor: null,
      request_status: { type: "incomplete", incomplete_reason: "provider_timeout" },
    });
    const res = (await dispatch("query_view", {
      view_id: "v-1", hydrate: false, paginate: true,
    })) as { ok: boolean; data: any };
    expect(res.ok).toBe(true);
    expect(res.data.truncated).toBe(true);
    expect(res.data.incomplete).toBe(true);
    expect(res.data.incomplete_reasons).toEqual([
      "query_result_limit_reached", "provider_timeout",
    ]);
    expect(res.data.continuation_available).toBe(false);
  });

  it("marks truncated when page_limit cuts a terminal response page", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      object: "view_query", id: "q-limit", view_id: "v-1",
      total_count: 3,
      results: [{ id: "p-1" }, { id: "p-2" }, { id: "p-3" }],
      has_more: false, next_cursor: null,
    });
    const res = (await dispatch("query_view", {
      view_id: "v-1", hydrate: false, paginate: true, page_limit: 2,
    })) as { ok: boolean; data: any };
    expect(res.ok).toBe(true);
    expect(res.data.results).toEqual([{ id: "p-1" }, { id: "p-2" }]);
    expect(res.data.truncated).toBe(true);
    expect(res.data.incomplete).toBeUndefined(); // caller limit alone is not provider incompleteness
  });

  it("does not mark an exact-limit terminal page as truncated", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      object: "view_query", id: "q-exact", view_id: "v-1", total_count: 2,
      results: [{ id: "p-1" }, { id: "p-2" }],
      has_more: false, next_cursor: null,
    });
    const res = (await dispatch("query_view", {
      view_id: "v-1", hydrate: false, paginate: true, page_limit: 2,
    })) as { ok: boolean; data: any };
    expect(res.ok).toBe(true);
    expect(res.data.truncated).toBe(false);
    expect(notionStub.views.queries.create).toHaveBeenCalledWith({
      view_id: "v-1", page_size: 2,
    });
  });

  it("marks pagination incomplete when Notion reports more without a cursor", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      object: "view_query", id: "q-no-cursor", view_id: "v-1",
      results: [{ id: "p-1" }], has_more: true, next_cursor: null,
    });
    const res = (await dispatch("query_view", {
      view_id: "v-1", hydrate: false, paginate: true, page_limit: 10,
    })) as { ok: boolean; data: any };
    expect(res.ok).toBe(true);
    expect(res.data.results).toEqual([{ id: "p-1" }]);
    expect(res.data.truncated).toBe(true);
    expect(notionStub.views.queries.results).not.toHaveBeenCalled();
  });

  it("terminates after a later page reports has_more without a cursor", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      object: "view_query", id: "q-later-no-cursor", view_id: "v-1",
      results: [{ id: "p-1" }], has_more: true, next_cursor: "first-cursor",
    });
    notionStub.views.queries.results.mockResolvedValue({
      object: "view_query", id: "q-later-no-cursor", view_id: "v-1",
      results: [{ id: "p-2" }], has_more: true, next_cursor: null,
    });
    const res = (await dispatch("query_view", {
      view_id: "v-1", hydrate: false, paginate: true, page_limit: 10,
    })) as { ok: boolean; data: any };
    expect(res.ok).toBe(true);
    expect(res.data.results).toEqual([{ id: "p-1" }, { id: "p-2" }]);
    expect(res.data.truncated).toBe(true);
    expect(res.data.continuation_available).toBe(false);
    expect(notionStub.views.queries.results).toHaveBeenCalledTimes(1);
    expect(notionStub.views.queries.delete).toHaveBeenCalledWith({
      view_id: "v-1", query_id: "q-later-no-cursor",
    });
  });

  it("caps cross-page oversupply at the caller row limit", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      object: "view_query", id: "q-cross-cap", view_id: "v-1",
      results: [{ id: "p-1" }, { id: "p-2" }],
      has_more: true, next_cursor: "next",
    });
    notionStub.views.queries.results.mockResolvedValue({
      object: "view_query", id: "q-cross-cap", view_id: "v-1",
      results: [{ id: "p-3" }, { id: "p-4" }, { id: "p-5" }],
      has_more: false, next_cursor: null,
    });
    const res = (await dispatch("query_view", {
      view_id: "v-1", hydrate: false, paginate: true, page_limit: 4,
    })) as { ok: boolean; data: any };
    expect(res.ok).toBe(true);
    expect(res.data.results).toEqual(["p-1", "p-2", "p-3", "p-4"].map((id) => ({ id })));
    expect(res.data.truncated).toBe(true);
    expect(res.data.incomplete).toBeUndefined();
    expect(notionStub.views.queries.results).toHaveBeenCalledWith({
      view_id: "v-1", query_id: "q-cross-cap",
      start_cursor: "next", page_size: 2,
    });
  });

  it("preserves the original provider error when cleanup also fails", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      object: "view_query", id: "q-double-fail", view_id: "v-1",
      results: [{ id: "p-1" }], has_more: true, next_cursor: "c1",
    });
    notionStub.views.queries.results.mockRejectedValue(new Error("distinct-followup-error"));
    notionStub.views.queries.delete.mockRejectedValue(new Error("distinct-cleanup-error"));
    const res = (await dispatch("query_view", {
      view_id: "v-1", hydrate: false, paginate: true,
    })) as { ok: boolean; error?: { message: string } };
    expect(res.ok).toBe(false);
    expect(res.error?.message).toContain("distinct-followup-error");
    expect(res.error?.message).not.toContain("distinct-cleanup-error");
    expect(notionStub.views.queries.delete).toHaveBeenCalledTimes(1);
  });

  it("cleans up the query job for non-paginated reads", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      object: "view_query", id: "q-clean", view_id: "v-1",
      results: [{ id: "p-1" }], has_more: false, next_cursor: null,
    });
    const res = (await dispatch("query_view", {
      view_id: "v-1", hydrate: false,
    })) as { ok: boolean; data: any };
    expect(res.ok).toBe(true);
    expect(notionStub.views.queries.delete).toHaveBeenCalledWith({
      view_id: "v-1", query_id: "q-clean",
    });
  });

  it("rejects fractional page limits before creating a query job", async () => {
    const res = (await dispatch("query_view", {
      view_id: "v-1", hydrate: false, paginate: true, page_limit: 2.5,
    })) as { ok: boolean };
    expect(res.ok).toBe(false);
    expect(notionStub.views.queries.create).not.toHaveBeenCalled();
  });

  it("cleans up an open query job when a pagination request fails", async () => {
    notionStub.views.queries.create.mockResolvedValue({
      object: "view_query", id: "q-fail", view_id: "v-1",
      results: [{ id: "p-1" }], has_more: true, next_cursor: "c1",
    });
    notionStub.views.queries.results.mockRejectedValue(new Error("upstream failure"));
    const res = (await dispatch("query_view", {
      view_id: "v-1", hydrate: false, paginate: true,
    })) as { ok: boolean };
    expect(res.ok).toBe(false);
    expect(notionStub.views.queries.delete).toHaveBeenCalledWith({
      view_id: "v-1", query_id: "q-fail",
    });
  });

  describe("rows whose relation or people lists may be cut", () => {
    const refs = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `r-${i}` }));
    const rowPage = (page_id: string) => ({
      object: "page",
      id: page_id,
      properties: {
        Name: { id: "title", type: "title", title: [{ plain_text: page_id }] },
        Tasks:
          page_id === "p-cut"
            ? { id: "t", type: "relation", relation: refs(25), has_more: true }
            : { id: "t", type: "relation", relation: refs(2), has_more: false },
      },
      url: `https://n/${page_id}`,
      parent: { type: "data_source_id", data_source_id: "ds" },
    });

    beforeEach(() => {
      notionStub.pages.retrieve.mockImplementation(async ({ page_id }) => rowPage(page_id));
    });

    it("warns about them on the first page", async () => {
      notionStub.views.queries.create.mockResolvedValue({
        object: "view_query",
        id: "q-5",
        view_id: "v-1",
        results: [{ id: "p-cut" }, { id: "p-whole" }],
        has_more: false,
        next_cursor: null,
      });
      const res = (await dispatch("query_view", { view_id: "v-1" })) as { ok: boolean; data: any; warnings?: string[] };
      expect(res.ok).toBe(true);
      expect(res.data.results[0].truncated_properties).toEqual(["Tasks"]);
      expect(res.data.results[1]).not.toHaveProperty("truncated_properties");
      expect(res.warnings).toEqual([expect.stringContaining('1 row(s) may hold more relation or people values')]);
      expect(res.warnings?.[0]).toContain('"Tasks"');
    });

    it("warns about them when paginate:true", async () => {
      notionStub.views.queries.create.mockResolvedValue({
        object: "view_query",
        id: "q-6",
        view_id: "v-1",
        results: [{ id: "p-whole" }],
        has_more: true,
        next_cursor: "c1",
      });
      notionStub.views.queries.results.mockResolvedValue({
        object: "view_query",
        id: "q-6",
        view_id: "v-1",
        results: [{ id: "p-cut" }],
        has_more: false,
        next_cursor: null,
      });
      const res = (await dispatch("query_view", { view_id: "v-1", paginate: true })) as {
        ok: boolean;
        data: any;
        warnings?: string[];
      };
      expect(res.data.results.map((r: any) => r.id)).toEqual(["p-whole", "p-cut"]);
      expect(res.warnings).toEqual([expect.stringContaining('1 row(s) may hold more relation or people values')]);
    });

    it("adds no warning when every list is whole", async () => {
      notionStub.views.queries.create.mockResolvedValue({
        object: "view_query",
        id: "q-7",
        view_id: "v-1",
        results: [{ id: "p-whole" }],
        has_more: false,
        next_cursor: null,
      });
      const res = (await dispatch("query_view", { view_id: "v-1" })) as { ok: boolean; warnings?: string[] };
      expect(res.ok).toBe(true);
      expect(res.warnings ?? []).toEqual([]);
    });
  });
});

// ────────────────────────────────────────────────────────────────────────
// create_view
// ────────────────────────────────────────────────────────────────────────

describe("create_view", () => {
  it("creates a table view, resolving database_id from data_source_id and compiling where", async () => {
    notionStub.dataSources.retrieve.mockResolvedValue({
      object: "data_source",
      id: "ds-1",
      parent: { type: "database_id", database_id: "db-parent" },
      properties: { Status: { id: "status-id", type: "status" } },
    });
    notionStub.views.create.mockImplementation(async (args) => {
      calls.push({ method: "views.create", args });
      return { object: "view", id: "v-new", name: "Open", type: "table" };
    });
    const res = (await dispatch("create_view", {
      data_source_id: "ds-1",
      name: "Open",
      type: "table",
      where: { Status: "Open" },
    })) as { ok: boolean; data: any };
    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({ id: "v-new", name: "Open", type: "table" });
    const call = calls[0].args as Record<string, unknown>;
    // createView requires BOTH data_source_id and database_id in the body.
    expect(call).toMatchObject({
      data_source_id: "ds-1",
      database_id: "db-parent",
      name: "Open",
      type: "table",
    });
    expect(call).toHaveProperty("filter", {
      property: "Status", status: { equals: "Open" },
    });
    expect(notionStub.dataSources.retrieve).toHaveBeenCalledWith({ data_source_id: "ds-1" });
  });

  it("creates saved quick filters independently of the advanced filter", async () => {
    notionStub.dataSources.retrieve.mockResolvedValue({
      object: "data_source", id: "ds-1",
      parent: { type: "database_id", database_id: "db-parent" },
    });
    notionStub.views.create.mockImplementation(async (args) => {
      calls.push({ method: "views.create", args });
      return { id: "v-quick", name: "Priority", type: "table",
        quick_filters: args.quick_filters };
    });
    const res = await dispatch("create_view", {
      data_source_id: "ds-1", name: "Priority", type: "table",
      quick_filters: { Status: { status: { equals: "In progress" } } },
    });
    expect(res).toMatchObject({ ok: true, data: {
      quick_filters: { Status: { status: { equals: "In progress" } } },
    } });
    expect(calls[0].args).toMatchObject({
      quick_filters: { Status: { status: { equals: "In progress" } } },
    });
    expect(calls[0].args).not.toHaveProperty("filter");
  });

  it("rejects invalid quick filters before any network call", async () => {
    for (const quick_filters of [
      { Status: {} }, { Status: { property: "Status", status: { equals: "Done" } } },
      { Status: { and: [{ status: { equals: "Done" } }] } },
      { Status: "Done" },
      { Status: null },
    ]) {
      const res = await dispatch("create_view", {
        data_source_id: "ds-1", name: "Bad", type: "table", quick_filters,
      });
      expect(res).toMatchObject({ ok: false });
    }
    expect(notionStub.views.create).not.toHaveBeenCalled();
  });

  it("rejects a calendar view without required configuration", async () => {
    const res = (await dispatch("create_view", {
      data_source_id: "ds-1",
      name: "Cal",
      type: "calendar",
    })) as { ok: boolean; error: any };
    expect(res.ok).toBe(false);
    expect(res.error.code).toBe("missing_view_config");
    expect(notionStub.views.create).not.toHaveBeenCalled();
  });

  it("resolves a single-source database_id", async () => {
    notionStub.databases.retrieve.mockResolvedValue({
      object: "database", title: [],
      id: "db-1",
      data_sources: [{ id: "ds-only", name: "S" }],
    });
    notionStub.views.create.mockImplementation(async (args) => {
      calls.push({ method: "views.create", args });
      return { object: "view", id: "v-x", name: "T", type: "table" };
    });
    await dispatch("create_view", { database_id: "db-1", name: "T", type: "table" });
    expect(calls[0].args as Record<string, unknown>).toMatchObject({
      data_source_id: "ds-only",
      database_id: "db-1",
    });
  });

  it("rejects when both where and filter are passed", async () => {
    const res = (await dispatch("create_view", {
      data_source_id: "ds-1",
      name: "X",
      type: "table",
      where: { Status: "Open" },
      filter: { property: "Status", status: { equals: "Open" } },
    })) as { ok: boolean; error: any };
    expect(res.ok).toBe(false);
    expect(res.error.code).toBe("filter_conflict");
  });
});

// ────────────────────────────────────────────────────────────────────────
// update_view
// ────────────────────────────────────────────────────────────────────────

describe("update_view", () => {
  it("updates name and compiles where against the authenticated source schema", async () => {
    notionStub.views.retrieve.mockResolvedValue({
      object: "view", id: "v-1", type: "table", data_source_id: "source-1",
    });
    notionStub.dataSources.retrieve.mockResolvedValue({
      properties: { Status: { id: "status-id", type: "status" } },
    });
    notionStub.views.update.mockImplementation(async (args) => {
      calls.push({ method: "views.update", args });
      return { object: "view", id: "v-1", name: "Renamed", type: "table" };
    });
    const res = (await dispatch("update_view", {
      view_id: "v-1",
      name: "Renamed",
      where: { Status: "Done" },
    })) as { ok: boolean };
    expect(res.ok).toBe(true);
    const call = calls[0].args as Record<string, unknown>;
    expect(call).toMatchObject({ view_id: "v-1", name: "Renamed" });
    expect(call).toMatchObject({ filter: { property: "Status", status: { equals: "Done" } } });
    expect(notionStub.dataSources.retrieve).toHaveBeenCalledWith({ data_source_id: "source-1" });
  });

  it("rejects typed view filters without a verified data source before provider writes", async () => {
    notionStub.views.retrieve.mockResolvedValue({ object: "view", id: "v-1", type: "table", data_source_id: null });
    const result = await dispatch("update_view", { view_id: "v-1", where: { Status: "Done" } });
    expect(result).toMatchObject({ ok: false, error: { code: "view_filter_schema_unavailable" } });
    expect(notionStub.views.update).not.toHaveBeenCalled();
    expect(notionStub.dataSources.retrieve).not.toHaveBeenCalled();
  });

  it("updates and explicitly clears pinned quick filters", async () => {
    notionStub.views.update.mockImplementation(async (args) => {
      calls.push({ method: "views.update", args });
      return { id: "v-1", type: "table", quick_filters: args.quick_filters };
    });
    const changed = await dispatch("update_view", {
      view_id: "v-1", quick_filters: { Status: { status: { equals: "Done" } } },
    });
    expect(changed).toMatchObject({ ok: true });
    expect(calls[0].args).toMatchObject({
      view_id: "v-1", quick_filters: { Status: { status: { equals: "Done" } } },
    });
    const cleared = await dispatch("update_view", {
      view_id: "v-1", clear: ["quick_filters"],
    });
    expect(cleared).toMatchObject({ ok: true });
    expect(calls[1].args).toMatchObject({ view_id: "v-1", quick_filters: null });
  });

  it("patches individual quick filter keys while preserving omitted keys", async () => {
    const saved: Record<string, unknown> = {
      Status: { status: { equals: "Open" } },
      Owner: { people: { contains: "user-1" } },
    };
    notionStub.views.update.mockImplementation(async (args) => {
      calls.push({ method: "views.update", args });
      for (const [key, value] of Object.entries(args.quick_filters ?? {})) {
        if (value === null) delete saved[key];
        else saved[key] = value;
      }
      return { id: "v-1", type: "table", quick_filters: { ...saved } };
    });
    const changed = await dispatch("update_view", {
      view_id: "v-1", quick_filters: { Status: { status: { equals: "Done" } } },
    }) as { ok: boolean; data: { quick_filters: Record<string, unknown> } };
    expect(changed.ok).toBe(true);
    expect(changed.data.quick_filters).toHaveProperty("Owner");
    expect(changed.data.quick_filters).toHaveProperty("Status");
    const removed = await dispatch("update_view", {
      view_id: "v-1", quick_filters: { Status: null },
    }) as { ok: boolean; data: { quick_filters: Record<string, unknown> } };
    expect(removed.ok).toBe(true);
    expect(calls[1].args).toMatchObject({ quick_filters: { Status: null } });
    expect(removed.data.quick_filters).toHaveProperty("Owner");
    expect(removed.data.quick_filters).not.toHaveProperty("Status");
  });

  it("rejects invalid quick filter conditions even during a patch", async () => {
    for (const value of [[], {}, "Done", { property: "Status" }]) {
      const res = await dispatch("update_view", { view_id: "v-1", quick_filters: { Status: value } });
      expect(res).toMatchObject({ ok: false });
    }
    expect(notionStub.views.update).not.toHaveBeenCalled();
  });

  it("rejects simultaneous clear and replacement of quick filters", async () => {
    const res = await dispatch("update_view", {
      view_id: "v-1",
      quick_filters: { Status: { status: { equals: "Done" } } },
      clear: ["quick_filters"],
    });
    expect(res).toMatchObject({ ok: false, error: { code: "quick_filter_conflict" } });
    expect(notionStub.views.update).not.toHaveBeenCalled();
  });

  it("clears filter when clear includes 'filter'", async () => {
    notionStub.views.update.mockImplementation(async (args) => {
      calls.push({ method: "views.update", args });
      return { object: "view", id: "v-1", name: "X", type: "table" };
    });
    await dispatch("update_view", { view_id: "v-1", clear: ["filter"] });
    expect((calls[0].args as Record<string, unknown>).filter).toBeNull();
  });
});

// ────────────────────────────────────────────────────────────────────────
// delete_view
// ────────────────────────────────────────────────────────────────────────

describe("delete_view", () => {
  it("deletes a view by id", async () => {
    notionStub.views.delete.mockImplementation(async (args) => {
      calls.push({ method: "views.delete", args });
      return { object: "view", id: "v-1", deleted: true };
    });
    const res = (await dispatch("delete_view", { view_id: "v-1" })) as { ok: boolean; data: any };
    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({ id: "v-1", deleted: true });
    expect(calls[0]).toMatchObject({ method: "views.delete", args: { view_id: "v-1" } });
  });
});

describe("quick_filters parity across v3.6 view writes", () => {
  it("forwards pinned filters when creating a view", async () => {
    notionStub.views.create.mockResolvedValue({ id: "created", type: "table", name: "Open" });
    const quick_filters = { Status: { status: { equals: "Open" } } };
    const res = await dispatch("create_view", {
      data_source_id: "source1", database_id: "db1",
      name: "Open", type: "table", quick_filters,
    });
    expect(res.ok).toBe(true);
    expect(notionStub.views.create).toHaveBeenCalledWith(
      expect.objectContaining({ quick_filters })
    );
  });

  it("rejects forbidden selector structures before a Notion write", async () => {
    const invalid = await dispatch("create_view", {
      data_source_id: "source1", database_id: "db1",
      name: "Open", type: "table", quick_filters: {
        Status: { property: "Status", status: { equals: "Open" } },
      },
    });
    expect(invalid.ok).toBe(false);
    expect(notionStub.views.create).not.toHaveBeenCalled();
  });

  it("patches selected filter keys and supports explicit full clear", async () => {
    notionStub.views.update.mockResolvedValue({ id: "v-1", type: "table" });
    const patch = { Status: null, Priority: { select: { equals: "High" } } };
    const changed = await dispatch("update_view", { view_id: "v-1", quick_filters: patch });
    expect(changed.ok).toBe(true);
    expect(notionStub.views.update).toHaveBeenCalledWith(
      expect.objectContaining({ view_id: "v-1", quick_filters: patch })
    );
    const cleared = await dispatch("update_view", {
      view_id: "v-1", clear: ["quick_filters"],
    });
    expect(cleared.ok).toBe(true);
    expect(notionStub.views.update).toHaveBeenCalledWith(
      expect.objectContaining({ view_id: "v-1", quick_filters: null })
    );
  });

  it("refuses contradictory patch and clear in one operation", async () => {
    const result = await dispatch("update_view", {
      view_id: "v-1",
      quick_filters: { Status: { select: { equals: "Open" } } },
      clear: ["quick_filters"],
    });
    expect(result).toMatchObject({
      ok: false, error: { code: "quick_filter_conflict" },
    });
    expect(notionStub.views.update).not.toHaveBeenCalled();
  });
});

// ────────────────────────────────────────────────────────────────────────
// linked database creation & view positioning
// ────────────────────────────────────────────────────────────────────────

describe("linked databases, view positioning, and data source title visibility", () => {
  it("creates a native linked database block via create_database without database_id", async () => {
    notionStub.views.create.mockImplementation(async (args) => {
      calls.push({ method: "views.create", args });
      return { object: "view", id: "v-linked", name: "Linked Tasks", type: "table" };
    });
    const res = await dispatch("create_view", {
      data_source_id: "ds-canonical",
      name: "Linked Tasks",
      type: "table",
      create_database: {
        parent: { type: "page_id", page_id: "p-dashboard" },
        position: { type: "after_block", block_id: "blk-anchor" },
        show_data_source_title: false,
      },
    });
    expect(res).toMatchObject({ ok: true, data: { id: "v-linked", name: "Linked Tasks", type: "table" } });
    expect(notionStub.databases.retrieve).not.toHaveBeenCalled();
    expect(calls[0].args).toMatchObject({
      data_source_id: "ds-canonical",
      name: "Linked Tasks",
      type: "table",
      create_database: {
        parent: { type: "page_id", page_id: "p-dashboard" },
        position: { type: "after_block", block_id: "blk-anchor" },
        show_data_source_title: false,
      },
    });
    expect(calls[0].args).not.toHaveProperty("database_id");
  });

  it("preserves typed chart configuration while creating a positioned linked database", async () => {
    notionStub.views.create.mockImplementation(async (args) => {
      calls.push({ method: "views.create", args });
      return { object: "view", id: "v-linked-chart", name: "Metrics", type: "chart" };
    });
    const configuration = {
      type: "chart" as const,
      chart_type: "donut" as const,
      x_axis: {
        type: "status" as const,
        property_id: "prop-status",
        group_by: "option" as const,
        sort: { type: "ascending" as const },
      },
      value: { aggregator: "count" as const },
      donut_labels: "name_and_value" as const,
      color_theme: "colorful" as const,
    };
    const linked = {
      parent: { type: "page_id", page_id: "p-dashboard" },
      position: { type: "after_block", block_id: "blk-anchor" },
      show_data_source_title: false,
    };
    const result = await dispatch("create_view", {
      data_source_id: "ds-metrics",
      name: "Metrics",
      type: "chart",
      configuration,
      create_database: linked,
    });
    expect(result).toMatchObject({ ok: true, data: { id: "v-linked-chart", type: "chart" } });
    expect(notionStub.views.create).toHaveBeenCalledTimes(1);
    expect(calls[0].args).toMatchObject({
      data_source_id: "ds-metrics", name: "Metrics", type: "chart",
      create_database: linked, configuration,
    });
    expect(calls[0].args).not.toHaveProperty("database_id");

    const mismatch = await dispatch("create_view", {
      data_source_id: "ds-metrics",
      name: "Bad Metrics",
      type: "chart",
      create_database: linked,
      configuration: { type: "board", group_by: { type: "select", property_id: "p", sort: { type: "manual" } } },
    });
    expect(mismatch).toMatchObject({
      ok: false, error: { code: "configuration_type_mismatch" },
    });
    expect(notionStub.views.create).toHaveBeenCalledTimes(1);
  });

  it("supports view tab positioning (start, end, after_view) on existing databases", async () => {
    notionStub.views.create.mockImplementation(async (args) => {
      calls.push({ method: "views.create", args });
      return { object: "view", id: "v-pos", name: "Positioned", type: "list" };
    });
    const res = await dispatch("create_view", {
      database_id: "db-1",
      data_source_id: "ds-1",
      name: "Positioned",
      type: "list",
      position: { type: "after_view", view_id: "v-prev" },
    });
    expect(res).toMatchObject({ ok: true });
    expect(calls[0].args).toMatchObject({
      database_id: "db-1",
      data_source_id: "ds-1",
      position: { type: "after_view", view_id: "v-prev" },
    });
  });

  it("rejects conflicting create_database + database_id and invalid position targets", async () => {
    const conflict = await dispatch("create_view", {
      data_source_id: "ds-1",
      database_id: "db-1",
      name: "Bad",
      type: "table",
      create_database: { parent: { type: "page_id", page_id: "p-1" } },
    });
    expect(conflict).toMatchObject({ ok: false, error: { code: "invalid_linked_database_target" } });

    const badPos = await dispatch("create_view", {
      data_source_id: "ds-1",
      name: "Bad Pos",
      type: "table",
      create_database: { parent: { type: "page_id", page_id: "p-1" } },
      position: { type: "start" },
    });
    expect(badPos).toMatchObject({ ok: false, error: { code: "invalid_view_position" } });
    expect(notionStub.views.create).not.toHaveBeenCalled();
  });

  it("passes and slims show_data_source_title on create_database and update_database", async () => {
    notionStub.databases.create.mockResolvedValue({
      object: "database",
      id: "db-new",
      url: "https://notion.so/db-new",
      title: [{ type: "text", plain_text: "Cases", annotations: {}, href: null }],
      description: [],
      parent: { type: "page_id", page_id: "p-1" },
      show_data_source_title: false,
      data_sources: [{ id: "ds-1", name: "Cases" }],
    } as any);
    const created = await dispatch("create_database", {
      parent: { type: "page_id", page_id: "p-1" },
      title: "Cases",
      properties: { Name: { type: "title", title: {} } },
      show_data_source_title: false,
    });
    expect(created).toMatchObject({ ok: true, data: { id: "db-new", show_data_source_title: false } });
    expect(notionStub.databases.create).toHaveBeenCalledWith(
      expect.objectContaining({ show_data_source_title: false })
    );

    notionStub.databases.update.mockResolvedValue({
      object: "database",
      id: "db-new",
      url: "https://notion.so/db-new",
      title: [{ type: "text", plain_text: "Cases", annotations: {}, href: null }],
      description: [],
      parent: { type: "page_id", page_id: "p-1" },
      show_data_source_title: true,
      data_sources: [{ id: "ds-1", name: "Cases" }],
    } as any);
    const updated = await dispatch("update_database", {
      database_id: "db-new",
      show_data_source_title: true,
    });
    expect(updated).toMatchObject({ ok: true, data: { id: "db-new", show_data_source_title: true } });
    expect(notionStub.databases.update).toHaveBeenCalledWith(
      expect.objectContaining({ database_id: "db-new", show_data_source_title: true })
    );
  });
});

// typed view and advanced chart configuration
// ────────────────────────────────────────────────────────────────────────

describe("typed view and advanced chart configuration", () => {
  it("accepts rich chart configuration with stacked series, reference lines, axes, and donut/number configs", async () => {
    notionStub.views.create.mockImplementation(async (args) => {
      calls.push({ method: "views.create", args });
      return { object: "view", id: "v-chart", name: "Filings Chart", type: "chart" };
    });

    const config = {
      type: "chart" as const,
      chart_type: "column" as const,
      x_axis: {
        type: "select" as const,
        property_id: "prop_category",
        sort: { type: "ascending" as const },
        hide_empty_groups: true,
      },
      y_axis: { aggregator: "sum" as const, property_id: "prop_amount" },
      stack_by: {
        type: "status" as const,
        property_id: "prop_status",
        group_by: "group" as const,
        sort: { type: "manual" as const },
      },
      group_style: "percent" as const,
      cumulative: true,
      axis_labels: "both" as const,
      grid_lines: "horizontal" as const,
      show_data_labels: true,
      legend_position: "bottom" as const,
      color_theme: "colorful" as const,
      y_axis_min: 0,
      y_axis_max: 100,
      reference_lines: [
        { value: 80, label: "Target Threshold", color: "green" as const, dash_style: "dash" as const },
      ],
    };

    const res = await dispatch("create_view", {
      database_id: "db-1",
      data_source_id: "ds-1",
      name: "Filings Chart",
      type: "chart",
      configuration: config,
    });
    expect(res).toMatchObject({ ok: true, data: { id: "v-chart", type: "chart" } });
    expect(calls[0].args).toMatchObject({ configuration: config });
  });

  it("rejects mismatched chart types and invalid axes, while permitting aggregation-free number charts", async () => {
    const mismatch = await dispatch("create_view", {
      database_id: "db-1",
      data_source_id: "ds-1",
      name: "Bad",
      type: "table",
      configuration: { type: "board", group_by: { type: "select", property_id: "s", sort: { type: "manual" } } },
    });
    expect(mismatch).toMatchObject({ ok: false, error: { code: "configuration_type_mismatch" } });

    const invertedRange = await dispatch("create_view", {
      database_id: "db-1",
      data_source_id: "ds-1",
      name: "Inverted",
      type: "chart",
      configuration: {
        type: "chart",
        chart_type: "line",
        smooth_line: true,
        hide_line_fill_area: true,
        y_axis_min: 50,
        y_axis_max: 10,
      },
    });
    expect(invertedRange).toMatchObject({ ok: false });

    const missingNumberValue = await dispatch("create_view", {
      database_id: "db-1",
      data_source_id: "ds-1",
      name: "KPI",
      type: "chart",
      configuration: { type: "chart", chart_type: "number" },
    });
    // Pinned SDK allows chart_type=number without a value aggregation.
    expect(missingNumberValue.ok).toBe(true);
    expect(notionStub.views.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      configuration: { type: "chart", chart_type: "number" },
    }));
  });

  it.each([undefined, "", " ", 42])(
    "fails closed on a successfully retrieved view with unusable type %s",
    async (type) => {
      notionStub.views.retrieve.mockResolvedValue({
        object: "view", id: "v-malformed", name: "Unknown",
        ...(type === undefined ? {} : { type }),
      });
      const result = await dispatch("update_view", {
        view_id: "v-malformed",
        configuration: {
          type: "chart", chart_type: "donut",
          value: { aggregator: "count" },
        },
      });
      expect(result).toMatchObject({
        ok: false, error: { code: "view_type_unverified" },
      });
      expect(notionStub.views.update).not.toHaveBeenCalled();
    }
  );

  it("rejects simultaneous configuration replacement and clearing before mutation", async () => {
    const result = await dispatch("update_view", {
      view_id: "v-chart",
      configuration: {
        type: "chart", chart_type: "donut",
        value: { aggregator: "count" },
      },
      clear: ["configuration"],
    });
    expect(result).toMatchObject({
      ok: false, error: { code: "configuration_clear_conflict" },
    });
    expect(notionStub.views.retrieve).not.toHaveBeenCalled();
    expect(notionStub.views.update).not.toHaveBeenCalled();
  });

  it("rejects a valid chart configuration for an existing table view before mutation", async () => {
    notionStub.views.retrieve.mockResolvedValue({
      object: "view", id: "v-table", name: "Rows", type: "table",
    });
    const result = await dispatch("update_view", {
      view_id: "v-table",
      configuration: {
        type: "chart", chart_type: "donut",
        value: { aggregator: "count" },
      },
    });
    expect(result).toMatchObject({
      ok: false, error: { code: "configuration_type_mismatch" },
    });
    expect(notionStub.views.retrieve).toHaveBeenCalledWith({ view_id: "v-table" });
    expect(notionStub.views.update).not.toHaveBeenCalled();
  });

  it("fails closed when the existing view type cannot be verified", async () => {
    notionStub.views.retrieve.mockRejectedValue(new Error("Notion read unavailable"));
    const result = await dispatch("update_view", {
      view_id: "v-unknown",
      configuration: {
        type: "chart", chart_type: "donut",
        value: { aggregator: "count" },
      },
    });
    expect(result).toMatchObject({
      ok: false, error: { code: "view_type_unverified" },
    });
    expect(notionStub.views.update).not.toHaveBeenCalled();
  });

  it("does not require a type readback when clearing configuration or renaming only", async () => {
    notionStub.views.retrieve.mockRejectedValue(new Error("Read should not be called"));
    notionStub.views.update.mockResolvedValue({
      object: "view", id: "v-table", name: "Renamed", type: "table",
    });
    const cleared = await dispatch("update_view", {
      view_id: "v-table",
      clear: ["configuration"],
    });
    expect(cleared).toMatchObject({ ok: true });
    expect(notionStub.views.update).toHaveBeenCalledWith({
      view_id: "v-table", configuration: null,
    });
    const renamed = await dispatch("update_view", {
      view_id: "v-table", name: "Renamed",
    });
    expect(renamed).toMatchObject({ ok: true });
    expect(notionStub.views.retrieve).not.toHaveBeenCalled();
    expect(notionStub.views.update).toHaveBeenCalledTimes(2);
  });

  it("validates typed configuration updates on update_view", async () => {
    notionStub.views.retrieve.mockResolvedValue({
      object: "view", id: "v-donut", name: "Mix", type: "chart",
    });
    notionStub.views.update.mockImplementation(async (args) => {
      calls.push({ method: "views.update", args });
      return { object: "view", id: "v-donut", name: "Mix", type: "chart" };
    });
    const res = await dispatch("update_view", {
      view_id: "v-donut",
      configuration: {
        type: "chart",
        chart_type: "donut",
        value: { aggregator: "count" },
        donut_labels: "name_and_value",
        color_theme: "blue",
      },
    });
    expect(res).toMatchObject({ ok: true });
    expect(calls[0].args).toMatchObject({
      view_id: "v-donut",
      configuration: { type: "chart", chart_type: "donut", donut_labels: "name_and_value" },
    });
  });
});
