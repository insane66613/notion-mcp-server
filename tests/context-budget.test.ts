import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  page: vi.fn(),
  block: vi.fn(),
  dataSource: vi.fn(),
  database: vi.fn(),
}));
vi.mock("../src/services/notion.js", () => ({
  getClient: vi.fn(async () => ({
    pages: { retrieveMarkdown: mocks.page },
    blocks: { retrieve: mocks.block },
    dataSources: { retrieve: mocks.dataSource },
    databases: { retrieve: mocks.database },
  })),
}));
import {
  contextBudgetDecision, readContextBudgets, withContextBudget,
} from "../src/dispatch/context-budget.js";

const ID = "11111111-1111-1111-1111-111111111111";
const UNTRACKED = "22222222-2222-2222-2222-222222222222";
const complete = (markdown: string) => ({
  markdown, truncated: false, unknown_block_ids: [],
});

describe("context budget admission", () => {
  beforeEach(() => {
    mocks.page.mockReset().mockResolvedValue(complete("Original"));
    mocks.block.mockReset().mockResolvedValue({ parent: { type: "page_id", page_id: UNTRACKED } });
    mocks.dataSource.mockReset();
    mocks.database.mockReset();
    vi.stubEnv("NOTION_CONTEXT_PAGE_BUDGETS", JSON.stringify({ [ID]: 1000 }));
  });
  afterEach(() => vi.unstubAllEnvs());

  it("does not enable a scope implicitly", () => {
    expect(readContextBudgets("").size).toBe(0);
  });
  it("accepts a dashed configured page UUID", () => {
    expect(readContextBudgets(JSON.stringify({ [ID]: 6500 })).get(ID.replaceAll("-", ""))).toBe(6500);
  });
  it.each(["{}", "[]", "not json", '{"bad-id":6500}', '{"11111111111111111111111111111111":0}'])
    ("fails closed for invalid entries when applicable: %s", (raw) => {
      if (raw === "{}") expect(readContextBudgets(raw).size).toBe(0);
      else expect(() => readContextBudgets(raw)).toThrow();
    });

  it("allows a bounded append", () => {
    expect(contextBudgetDecision("hello", "append_blocks", { markdown: " world" }, 20))
      .toMatchObject({ projected: 12 });
  });
  it("rejects growth past the budget", () => {
    expect(contextBudgetDecision("hello", "append_blocks", { markdown: " world" }, 10).reason?.code)
      .toBe("context_budget_exceeded");
  });
  it("counts unicode codepoints instead of UTF-16 units", () => {
    expect(contextBudgetDecision("😀", "append_blocks", { markdown: "x" }, 3).projected).toBe(3);
  });
  it("rejects the same receipt ID even when submitted with a different key", () => {
    const prior = "RCP-20261208-NOW-R29 exists";
    const proposed = "RCP-20261208-NOW-R29 | new text";
    expect(contextBudgetDecision(prior, "append_blocks", { markdown: proposed }, 200).reason?.code)
      .toBe("duplicate_receipt_id");
  });
  it("rejects duplicate receipt IDs within a single proposed append", () => {
    const proposed = "RCP-20261208-NOW-R29 | first\nRCP-20261208-NOW-R29 | repeated";
    expect(contextBudgetDecision("baseline", "append_blocks", { markdown: proposed }, 200).reason?.code)
      .toBe("duplicate_receipt_id");
  });
  it("rejects case-variant duplicate IDs within a single append", () => {
    const proposed = "RCP-20261208-NOW-R29 | first\nrcp-20261208-now-r29 | repeated";
    expect(contextBudgetDecision("baseline", "append_blocks", { markdown: proposed }, 200).reason?.code)
      .toBe("duplicate_receipt_id");
  });
  it("allows two distinct receipt IDs in one append within budget", () => {
    const proposed = "RCP-20261208-NOW-R29 | first\nRCP-20261208-NOW-R30 | second";
    expect(contextBudgetDecision("baseline", "append_blocks", { markdown: proposed }, 200).reason)
      .toBeUndefined();
  });
  it("does not confuse receipt ID prefixes", () => {
    const prior = "RCP-20261208-NOW-R290";
    const proposed = "RCP-20261208-NOW-R29 | distinct item";
    expect(contextBudgetDecision(prior, "append_blocks", { markdown: proposed }, 200).reason)
      .toBeUndefined();
  });
  it("rejects duplicate content without an ID", () => {
    expect(contextBudgetDecision("repeat the entire long status record", "append_blocks",
      { markdown: "repeat the entire long status record" }, 200).reason?.code)
      .toBe("duplicate_receipt_content");
  });
  it("holds structured appends that have no measurable Markdown", () => {
    expect(contextBudgetDecision("a", "append_blocks", { children: [{}] }, 100).reason?.code)
      .toBe("context_structured_append_hold");
  });
  it("allows reductions on an already oversized original", () => {
    const d = contextBudgetDecision("A".repeat(101), "update_page_markdown",
      { markdown: "A".repeat(90) }, 80);
    expect(d.reason).toBeUndefined();
    expect(d.projected).toBe(90);
  });
  it("rejects replacements that increase already oversized content", () => {
    expect(contextBudgetDecision("A".repeat(101), "update_page_markdown",
      { markdown: "B".repeat(102) }, 80).reason?.code).toBe("context_budget_exceeded");
  });
  it("checks exact targeted replacement source", () => {
    expect(contextBudgetDecision("status=old", "update_page_markdown",
      { content_updates: [{ old_str: "missing", new_str: "new" }] }, 100).reason?.code)
      .toBe("context_replace_source_mismatch");
  });
  it("rejects asynchronous updates without an immediate readback", () => {
    expect(contextBudgetDecision("x", "update_page_markdown",
      { markdown: "y", allow_async: true }, 100).reason?.code).toBe("context_async_update_hold");
  });
  it("allows text reductions in a block update", () => {
    expect(contextBudgetDecision("a".repeat(100), "update_block",
      { markdown: "short" }, 90, "very long original").reason).toBeUndefined();
  });
  it("holds a table-row update whose nested cells cannot be budgeted", () => {
    const oversized = { type: "table_row", table_row: {
      cells: [[{ type: "text", text: { content: "A".repeat(2000) } }]],
    } };
    expect(contextBudgetDecision("short", "update_block", { data: oversized },
      1000, "").reason?.code).toBe("context_structured_update_hold");
  });
  it("holds non-text rich elements that cannot be measured as plain text", () => {
    const mention = { type: "paragraph", paragraph: {
      rich_text: [{ type: "mention", mention: { type: "page", page: { id: ID } } }],
    } };
    expect(contextBudgetDecision("short", "update_block", { data: mention },
      1000, "").reason?.code).toBe("context_structured_update_hold");
  });
  it("holds update_block when the original native block text was not resolved", () => {
    expect(contextBudgetDecision("short", "update_block",
      { markdown: "replacement" }, 100).reason?.code)
      .toBe("context_block_snapshot_unavailable");
  });
  it.each([
    ["linked rich text", { type: "paragraph", paragraph: {
      rich_text: [{ type: "text", text: { content: "new", link: { url: "https://example.com" } } }],
    } }],
    ["annotated rich text", { type: "paragraph", paragraph: {
      rich_text: [{ type: "text", text: { content: "new" }, annotations: { bold: true } }],
    } }],
    ["mixed text and mention", { type: "paragraph", paragraph: {
      rich_text: [
        { type: "text", text: { content: "new" } },
        { type: "mention", mention: { type: "page", page: { id: ID } } },
      ],
    } }],
    ["metadata-only", { type: "to_do", to_do: { checked: true } }],
    ["malformed rich element", { type: "paragraph", paragraph: { rich_text: [null] } }],
  ])("holds unmeasurable %s", (_label, data) => {
    expect(contextBudgetDecision("old", "update_block",
      { data }, 1000, "old").reason?.code).toBe("context_structured_update_hold");
  });
  it("still permits a measurable plain-rich-text replacement", () => {
    const plain = { type: "paragraph", paragraph: {
      rich_text: [{ type: "text", text: { content: "ok" } }],
    } };
    const result = contextBudgetDecision("a".repeat(100), "update_block",
      { data: plain }, 90, "very long original");
    expect(result.reason).toBeUndefined();
    expect(result.projected).toBeLessThan(100);
  });

  it("runs a bounded write with two complete native reads", async () => {
    const handler = vi.fn(async () => ({ ok: true, data: { appended: 1 } }));
    const result = await withContextBudget("append_blocks", { block_id: ID, markdown: "new" }, handler);
    expect(result.ok).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(mocks.page).toHaveBeenCalledTimes(2);
  });
  it("holds incomplete native Markdown without attempting the write", async () => {
    mocks.page.mockResolvedValue({ markdown: "partial", truncated: true, unknown_block_ids: [] });
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("append_blocks", { block_id: ID, markdown: "new" }, handler);
    expect(result).toMatchObject({ ok: false, error: { code: "context_readback_unavailable" } });
    expect(handler).not.toHaveBeenCalled();
  });
  it("holds exact duplicate receipt IDs before the mutation", async () => {
    mocks.page.mockResolvedValue(complete("RCP-20261208-NOW-R29"));
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("append_blocks",
      { block_id: ID, markdown: "RCP-20261208-NOW-R29 | repeated" }, handler);
    expect(result).toMatchObject({ ok: false, error: { code: "duplicate_receipt_id" } });
    expect(handler).not.toHaveBeenCalled();
  });
  it("reports an already-committed post-write breach as unverified, not a replay", async () => {
    mocks.page.mockResolvedValueOnce(complete("short")).mockResolvedValueOnce(complete("z".repeat(1001)));
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("append_blocks", { block_id: ID, markdown: "new" }, handler);
    expect(result).toMatchObject({ ok: false, error: { code: "context_postwrite_budget_breach" } });
    expect(handler).toHaveBeenCalledTimes(1);
  });
  it("blocks mixed batches touching a registered page", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("batch_mixed_blocks", {
      operations: [{ op: "append", block_id: ID, markdown: "new" }],
    }, handler);
    expect(result).toMatchObject({ ok: false, error: { code: "context_mixed_batch_hold" } });
    expect(handler).not.toHaveBeenCalled();
  });
  it("guards a configured ancestor exactly twelve parent edges away", async () => {
    const chain = Array.from({ length: 12 }, (_, i) => (100 + i).toString(16).padStart(32, "0"));
    mocks.block.mockImplementation(async ({ block_id }: { block_id: string }) => {
      const index = chain.indexOf(block_id);
      return { parent: { type: "block_id", block_id: chain[index + 1] ?? ID } };
    });
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("append_blocks",
      { block_id: chain[0], markdown: "bounded" }, handler);
    expect(result.ok).toBe(true);
    expect(handler).toHaveBeenCalledOnce();
    expect(mocks.block).toHaveBeenCalledTimes(24);
    expect(mocks.page).toHaveBeenCalledTimes(2);
  });
  it("holds ancestry one level beyond the maximum, before any write", async () => {
    const chain = Array.from({ length: 13 }, (_, i) => (200 + i).toString(16).padStart(32, "0"));
    mocks.block.mockImplementation(async ({ block_id }: { block_id: string }) => {
      const index = chain.indexOf(block_id);
      return { parent: { type: "block_id", block_id: chain[index + 1] ?? ID } };
    });
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("append_blocks",
      { block_id: chain[0], markdown: "bounded" }, handler);
    expect(result).toMatchObject({ ok: false, error: { code: "context_ancestry_depth_hold" } });
    expect(mocks.block).toHaveBeenCalledTimes(12);
    expect(handler).not.toHaveBeenCalled();
  });
  it("holds twelve valid parent responses when the ancestor remains unknown", async () => {
    const chain = Array.from({ length: 13 }, (_, i) => (300 + i).toString(16).padStart(32, "0"));
    mocks.block.mockImplementation(async ({ block_id }: { block_id: string }) => {
      const index = chain.indexOf(block_id);
      return { parent: { type: "block_id", block_id: chain[index + 1] ?? UNTRACKED } };
    });
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("update_block",
      { block_id: chain[0], markdown: "changed" }, handler);
    expect(result).toMatchObject({ ok: false, error: { code: "context_ancestry_depth_hold" } });
    expect(handler).not.toHaveBeenCalled();
  });
  it("holds a multi-node ancestry cycle and never invokes the writer", async () => {
    const a = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const b = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    mocks.block.mockImplementation(async ({ block_id }: { block_id: string }) => ({
      parent: { type: "block_id", block_id: block_id === a ? b : a },
    }));
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("append_blocks",
      { block_id: a, markdown: "bounded" }, handler);
    expect(result).toMatchObject({ ok: false, error: { code: "context_ancestry_cycle_hold" } });
    expect(handler).not.toHaveBeenCalled();
  });
  it("also holds unresolved ancestry in a mixed batch", async () => {
    const cycle = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    mocks.block.mockResolvedValue({ parent: { type: "block_id", block_id: cycle } });
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("batch_mixed_blocks", {
      operations: [{ op: "append", block_id: cycle, markdown: "bounded" }],
    }, handler);
    expect(result).toMatchObject({ ok: false, error: { code: "context_ancestry_cycle_hold" } });
    expect(handler).not.toHaveBeenCalled();
  });
  it("permits an unrelated database-backed page after verifying its workspace parent", async () => {
    const row = "33333333333333333333333333333333";
    const source = "44444444444444444444444444444444";
    const database = "55555555555555555555555555555555";
    mocks.block.mockResolvedValueOnce({ parent: { type: "data_source_id", data_source_id: source } });
    mocks.dataSource.mockResolvedValue({ parent: { type: "database_id", database_id: database } });
    mocks.database.mockResolvedValue({ parent: { type: "workspace", workspace: true } });
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("append_blocks", { block_id: row, markdown: "normal" }, handler);
    expect(result.ok).toBe(true);
    expect(handler).toHaveBeenCalledOnce();
    expect(mocks.dataSource).toHaveBeenCalledWith({ data_source_id: source });
    expect(mocks.database).toHaveBeenCalledWith({ database_id: database });
    expect(mocks.page).not.toHaveBeenCalled();
  });

  it("guards a budgeted ancestor across the data-source and database layers", async () => {
    const row = "33333333333333333333333333333333";
    const source = "44444444444444444444444444444444";
    const database = "55555555555555555555555555555555";
    mocks.block.mockResolvedValue({ parent: { type: "data_source_id", data_source_id: source } });
    mocks.dataSource.mockResolvedValue({ parent: { type: "database_id", database_id: database } });
    mocks.database.mockResolvedValue({ parent: { type: "page_id", page_id: ID } });
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("append_blocks", { block_id: row, markdown: "new" }, handler);
    expect(result.ok).toBe(true);
    expect(handler).toHaveBeenCalledOnce();
    expect(mocks.page).toHaveBeenCalledTimes(2);
  });

  it("blocks mixed writes inside a budgeted database without partial mutation", async () => {
    const row = "33333333333333333333333333333333";
    const source = "44444444444444444444444444444444";
    const database = "55555555555555555555555555555555";
    mocks.block.mockResolvedValueOnce({ parent: { type: "data_source_id", data_source_id: source } });
    mocks.dataSource.mockResolvedValue({ parent: { type: "database_id", database_id: database } });
    mocks.database.mockResolvedValue({ parent: { type: "page_id", page_id: ID } });
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("batch_mixed_blocks",
      { operations: [{ op: "append", block_id: row, markdown: "new" }] }, handler);
    expect(result).toMatchObject({ ok: false, error: { code: "context_mixed_batch_hold" } });
    expect(handler).not.toHaveBeenCalled();
  });

  it("holds malformed database parent without attempting a write", async () => {
    const row = "33333333333333333333333333333333";
    mocks.block.mockResolvedValueOnce({
      parent: { type: "data_source_id", data_source_id: "44444444444444444444444444444444" },
    });
    mocks.dataSource.mockResolvedValue({ parent: { type: "database_id" } });
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("append_blocks", { block_id: row, markdown: "new" }, handler);
    expect(result).toMatchObject({ ok: false, error: { code: "context_ancestry_unresolved_hold" } });
    expect(handler).not.toHaveBeenCalled();
  });

  it("does not trust a database row whose data source skips the database layer", async () => {
    const row = "33333333333333333333333333333333";
    mocks.block.mockResolvedValueOnce({
      parent: { type: "data_source_id", data_source_id: "44444444444444444444444444444444" },
    });
    mocks.dataSource.mockResolvedValue({ parent: { type: "workspace", workspace: true } });
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("append_blocks", { block_id: row, markdown: "new" }, handler);
    expect(result).toMatchObject({ ok: false, error: { code: "context_ancestry_unresolved_hold" } });
    expect(mocks.database).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    { type: "workspace" },
    { type: "workspace", workspace: false },
    { type: "workspace", workspace: "true" },
  ])("holds malformed workspace parent %j without writing", async (parent) => {
    mocks.block.mockResolvedValue({ parent });
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("append_blocks",
      { block_id: UNTRACKED, markdown: "unguarded" }, handler);
    expect(result).toMatchObject({ ok: false, error: { code: "context_ancestry_unresolved_hold" } });
    expect(handler).not.toHaveBeenCalled();
  });

  it("follows synchronized data source through another source to a protected page", async () => {
    const row = "33333333333333333333333333333333";
    const source = "44444444444444444444444444444444";
    const nested = "66666666666666666666666666666666";
    const database = "55555555555555555555555555555555";
    mocks.block.mockResolvedValue({ parent: { type: "data_source_id", data_source_id: source } });
    mocks.dataSource.mockImplementation(async ({ data_source_id }: { data_source_id: string }) =>
      ({ parent: data_source_id === source
        ? { type: "data_source_id", data_source_id: nested }
        : { type: "database_id", database_id: database } }));
    mocks.database.mockResolvedValue({ parent: { type: "page_id", page_id: ID } });
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("append_blocks", { block_id: row, markdown: "bounded" }, handler);
    expect(result.ok).toBe(true);
    expect(handler).toHaveBeenCalledOnce();
    expect(mocks.page).toHaveBeenCalledTimes(2);
    expect(mocks.dataSource).toHaveBeenCalledWith({ data_source_id: nested });
  });

  it("holds a cycle between synchronized data sources", async () => {
    const row = "33333333333333333333333333333333";
    const source = "44444444444444444444444444444444";
    const nested = "66666666666666666666666666666666";
    mocks.block.mockResolvedValue({ parent: { type: "data_source_id", data_source_id: source } });
    mocks.dataSource.mockImplementation(async ({ data_source_id }: { data_source_id: string }) =>
      ({ parent: { type: "data_source_id", data_source_id: data_source_id === source ? nested : source } }));
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("append_blocks", { block_id: row, markdown: "new" }, handler);
    expect(result).toMatchObject({ ok: false, error: { code: "context_ancestry_cycle_hold" } });
    expect(handler).not.toHaveBeenCalled();
  });

  it("holds a malformed synchronized data-source parent ID", async () => {
    const row = "33333333333333333333333333333333";
    mocks.block.mockResolvedValue({ parent: {
      type: "data_source_id", data_source_id: "44444444444444444444444444444444",
    } });
    mocks.dataSource.mockResolvedValue({ parent: { type: "data_source_id" } });
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("append_blocks", { block_id: row, markdown: "new" }, handler);
    expect(result).toMatchObject({ ok: false, error: { code: "context_ancestry_unresolved_hold" } });
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses a descendant append reparented before its queued handler", async () => {
    const row = "33333333333333333333333333333333";
    let rowReads = 0;
    mocks.block.mockImplementation(async ({ block_id }: { block_id: string }) => {
      if (block_id !== row) return { parent: { type: "workspace", workspace: true } };
      rowReads += 1;
      return { parent: { type: "page_id", page_id: rowReads === 1 ? ID : UNTRACKED } };
    });
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("append_blocks", { block_id: row, markdown: "new" }, handler);
    expect(result).toMatchObject({ ok: false, error: { code: "context_ancestry_changed_hold" } });
    expect(rowReads).toBe(2);
    expect(handler).not.toHaveBeenCalled();
  });

  it("holds if data-source or database retrieval fails", async () => {
    const row = "33333333333333333333333333333333";
    const source = "44444444444444444444444444444444";
    const database = "55555555555555555555555555555555";
    mocks.block.mockResolvedValue({ parent: { type: "data_source_id", data_source_id: source } });
    mocks.dataSource.mockRejectedValueOnce(new Error("not authorized"));
    const handler = vi.fn(async () => ({ ok: true }));
    await expect(withContextBudget("append_blocks", { block_id: row, markdown: "new" }, handler))
      .rejects.toThrow("Unable to establish page ancestry");
    expect(handler).not.toHaveBeenCalled();

    mocks.dataSource.mockResolvedValue({ parent: { type: "database_id", database_id: database } });
    mocks.database.mockRejectedValueOnce(new Error("not authorized"));
    await expect(withContextBudget("append_blocks", { block_id: row, markdown: "new" }, handler))
      .rejects.toThrow("Unable to establish page ancestry");
    expect(handler).not.toHaveBeenCalled();
  });

  it("serializes two same-page appends and rejects the second duplicate", async () => {
    const receipt = "RCP-20261208-SCCTX-R13-QUEUE";
    let persisted = "baseline";
    mocks.page.mockImplementation(async () => complete(persisted));
    const first = vi.fn(async () => {
      persisted += "\n" + receipt;
      return { ok: true };
    });
    const second = vi.fn(async () => {
      persisted += "\n" + receipt;
      return { ok: true };
    });
    const [one, two] = await Promise.all([
      withContextBudget("append_blocks", { block_id: ID, markdown: receipt }, first),
      withContextBudget("append_blocks", { block_id: ID, markdown: receipt }, second),
    ]);
    expect(one.ok).toBe(true);
    expect(two).toMatchObject({ ok: false, error: { code: "duplicate_receipt_id" } });
    expect(first).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
  });
  it("re-reads update_block text inside the page queue before measuring", async () => {
    let nativeText = "a".repeat(900);
    mocks.page.mockImplementation(async () => complete(nativeText));
    mocks.block.mockImplementation(async () => ({
      type: "paragraph",
      paragraph: { rich_text: [{ type: "text", plain_text: nativeText }] },
      parent: { type: "page_id", page_id: ID },
    }));
    let finishFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { finishFirst = resolve; });
    const firstHandler = vi.fn(async () => {
      await firstGate;
      nativeText = "b".repeat(400);
      return { ok: true };
    });
    const secondHandler = vi.fn(async () => {
      nativeText = "c".repeat(1001);
      return { ok: true };
    });
    const first = withContextBudget("update_block",
      { block_id: UNTRACKED, markdown: "b".repeat(400) }, firstHandler);
    const second = withContextBudget("update_block",
      { block_id: UNTRACKED, markdown: "c".repeat(1001) }, secondHandler);
    // Both callers have already read the original pre-queue text.
    await vi.waitFor(() => expect(mocks.block.mock.calls.length).toBeGreaterThanOrEqual(3));
    finishFirst();
    const [one, two] = await Promise.all([first, second]);
    expect(one.ok).toBe(true);
    expect(two).toMatchObject({ ok: false, error: { code: "context_budget_exceeded" } });
    expect(firstHandler).toHaveBeenCalledOnce();
    expect(secondHandler).not.toHaveBeenCalled();
    expect(mocks.block).toHaveBeenCalledTimes(4);
  });
  it("holds an unknown mixed batch operation before any side effect", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("batch_mixed_blocks", {
      operations: [{ op: "future_mutation", block_id: UNTRACKED }],
    }, handler);
    expect(result).toMatchObject({ ok: false, error: { code: "context_mixed_batch_invalid_op_hold" } });
    expect(handler).not.toHaveBeenCalled();
  });
  it("holds a malformed mixed batch entry before any side effect", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("batch_mixed_blocks", {
      operations: [null, { op: "append", block_id: UNTRACKED, markdown: "new" }],
    }, handler);
    expect(result).toMatchObject({ ok: false, error: { code: "context_mixed_batch_invalid_op_hold" } });
    expect(handler).not.toHaveBeenCalled();
  });
  it("does not alter a proven unregistered workspace-root page", async () => {
    mocks.block.mockResolvedValue({ parent: { type: "workspace", workspace: true } });
    const handler = vi.fn(async () => ({ ok: true }));
    const result = await withContextBudget("append_blocks", {
      block_id: UNTRACKED, markdown: "new",
    }, handler);
    expect(result.ok).toBe(true);
    expect(handler).toHaveBeenCalledOnce();
  });
  it("does not break read operations on malformed write-budget config", async () => {
    vi.stubEnv("NOTION_CONTEXT_PAGE_BUDGETS", "not json");
    const handler = vi.fn(async () => ({ ok: true }));
    expect((await withContextBudget("get_page_markdown", { page_id: ID }, handler)).ok).toBe(true);
    expect(handler).toHaveBeenCalledOnce();
  });
  it("does not treat a queued provider write as verified", async () => {
    const result = await withContextBudget("update_page_markdown",
      { page_id: ID, markdown: "new" },
      async () => ({ ok: true, data: { queued: true, task: { id: "task-123" } } }));
    expect(result).toMatchObject({
      ok: false, error: { code: "context_async_postwrite_unverified" },
      data: { task: { id: "task-123" } },
    });
  });
  it("holds unknown block ancestry instead of bypassing a configured guard", async () => {
    mocks.block.mockRejectedValue(new Error("read failed"));
    const handler = vi.fn(async () => ({ ok: true }));
    await expect(withContextBudget("update_block", {
      block_id: UNTRACKED, markdown: "changed",
    }, handler)).rejects.toThrow("Unable to establish page ancestry");
    expect(handler).not.toHaveBeenCalled();
  });
});
