import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { APIResponseError } from "@notionhq/client";
import { toErrorEnvelope } from "../src/utils/error.js";
import { redactConnectorResult, trustedConnectorAttachmentUrl } from "../src/tools/index.js";
import { initOperations } from "../src/operations/index.js";
import { dispatch } from "../src/dispatch/index.js";

const notion = vi.hoisted(() => ({ pages: { create: vi.fn() }, comments: { create: vi.fn() } }));
vi.mock("../src/services/notion.js", () => ({ getClient: async () => notion }));
beforeAll(async () => { await initOperations(); });
beforeEach(() => vi.resetAllMocks());

describe("protected compatibility", () => {
  const create = { parent: { type: "page_id", page_id: "p-root" }, title: "Async", markdown: "## Async" };

  it("preserves the native async task receipt and sends Markdown, not blocks", async () => {
    const task = { object: "async_task", id: "task-proof", status: "in_progress" };
    notion.pages.create.mockResolvedValue(task);
    expect(await dispatch("create_page", { ...create, allow_async: true })).toMatchObject({ ok: true, data: task });
    expect(notion.pages.create).toHaveBeenCalledWith(expect.objectContaining({ markdown: "## Async", allow_async: true }));
    expect(notion.pages.create.mock.calls[0][0]).not.toHaveProperty("children");
  });

  it("fails closed on async creation combined with children before consulting Notion", async () => {
    expect(await dispatch("create_page", { ...create, allow_async: true, children: [] })).toMatchObject({ ok: false });
    expect(notion.pages.create).not.toHaveBeenCalled();
  });

  it("fails closed on async creation in an atomic batch before the preceding synchronous item", async () => {
    expect(await dispatch("create_page", { items: [create, { ...create, allow_async: true }], atomic: true }))
      .toMatchObject({ ok: false, error: { code: "atomic_async_page_unsupported" } });
    expect(notion.pages.create).not.toHaveBeenCalled();
  });

  const proof = { attachments: [{ type: "file_upload", file_upload_id: "upload-proof" }],
    display_name: { type: "custom", custom: { name: "Agent" } }, verbose: true };
  it.each([
    ["add_page_comment", { page_id: "p1", text: "text" }],
    ["add_discussion_comment", { discussion_id: "d1", markdown: "**text**", markdown_version: "v2" }],
  ])("forwards completed uploads and explicit attribution for %s", async (operation, item) => {
    notion.comments.create.mockResolvedValue({ object: "comment", id: "comment-proof" });
    expect(await dispatch(operation, { ...item, ...proof })).toMatchObject({ ok: true });
    expect(notion.comments.create).toHaveBeenCalledWith(expect.objectContaining({
      attachments: proof.attachments, display_name: proof.display_name,
    }));
  });

  it("does not silently replace malformed custom attribution", async () => {
    expect(await dispatch("add_page_comment", { page_id: "p1", text: "text",
      display_name: { type: "custom", custom: { name: "agent", unexpected: true } }
    })).toMatchObject({ ok: false });
    expect(notion.comments.create).not.toHaveBeenCalled();
  });

  it("preserves safe storm hold and Retry-After metadata", () => {
    const hold = Object.assign(new Error("Busy"), { name: "StormContainmentError", code: "storm_busy", fix: "Hold", path: "/pages" });
    expect(toErrorEnvelope(hold)).toMatchObject({ code: "storm_busy", retryable: false, path: ["/pages"] });
    const limited = new APIResponseError({ code: "rate_limited", status: 429, message: "Slow",
      headers: new Headers({ "Retry-After": "5" }), rawBodyText: "" });
    vi.stubEnv("NOTION_MCP_IDEMPOTENCY_STATE_PATH", "");
    try {
      expect(toErrorEnvelope(limited)).not.toHaveProperty("retry_after");
      expect(toErrorEnvelope(limited)).not.toHaveProperty("retryable");
      vi.stubEnv("NOTION_MCP_IDEMPOTENCY_STATE_PATH", "unused-synthetic-ledger-path");
      expect(toErrorEnvelope(limited)).toMatchObject({ code: "rate_limited", retry_after: "5", retryable: false });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["https://files.oaiusercontent.com/file", true], ["https://chatgpt.com/file", true],
    ["https://oaisdmntpr123.blob.core.windows.net/file", true],
    ["https://oaiusercontent.com.example.com/file", false],
    ["http://files.oaiusercontent.com/file", false],
    ["https://user:pass@files.oaiusercontent.com/file", false],
    ["https://files.oaiusercontent.com:444/file", false],
  ])("applies the exact allowlist and HTTPS guard to %s", (url, allowed) => {
    expect(trustedConnectorAttachmentUrl(url)).toBe(allowed);
  });

  it("strips a source bearer from text and structured envelopes without discarding recovered IDs", () => {
    const source = "https://files.oaiusercontent.com/file?sig=signed-secret%2Fproof";
    const input = { isError: true, content: [{ type: "text" as const, text: JSON.stringify({ source }) }],
      structuredContent: { message: "source rejected: signed-secret/proof", file_upload_id: "trusted-upload-id" } };
    const output = redactConnectorResult(input, source);
    expect(JSON.stringify(output)).not.toContain("signed-secret");
    expect(JSON.stringify(output)).not.toContain(source);
    expect(output).toMatchObject({ isError: true, structuredContent: { file_upload_id: "trusted-upload-id" } });
  });
});


it("advertises the alias and safely rejects an untrusted attachment using its actual MCP route", async () => {
  const { registerAllTools } = await import("../src/tools/index.js");
  const server = { registerTool: vi.fn(), registerResource: vi.fn(), registerPrompt: vi.fn(), isConnected: () => false };
  vi.stubEnv("NOTION_MCP_IDEMPOTENCY_STATE_PATH", "");
  try {
    registerAllTools(server as never);
    // Attachment metadata is discoverable without protected-ledger mode;
    // signed-source and authorization gates still reject untrusted uploads.
    expect(server.registerTool.mock.calls.some(([name]) => name === "notion_upload_file")).toBe(true);
    server.registerTool.mockClear();
    vi.stubEnv("NOTION_MCP_IDEMPOTENCY_STATE_PATH", "unused-synthetic-ledger-path");
    registerAllTools(server as never);
    const alias = server.registerTool.mock.calls.find(([name]) => name === "notion_upload_file");
    expect(alias).toBeDefined();
    expect(alias?.[1]._meta).toEqual({ "openai/fileParams": ["file"] });
    const result = await alias?.[2]({ file: { file_id: "synthetic", download_url: "https://invalid.example/?sig=not-a-real-secret" } }, {});
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: false, error: { code: "invalid_chatgpt_file_url" } });
    expect(result.content[0].text).toContain("invalid_chatgpt_file_url");
    expect(result.content[0].text).not.toContain("not-a-real-secret");
  } finally {
    vi.unstubAllEnvs();
  }
});


it("mirrors protected read, write and describe projected JSON without changing standalone responses", async () => {
  const { registerAllTools } = await import("../src/tools/index.js");
  const server = { registerTool: vi.fn(), registerResource: vi.fn(), registerPrompt: vi.fn(), isConnected: () => false };
  const call = async (tool: string, params: unknown) => {
    const route = server.registerTool.mock.calls.find(([name]) => name === tool);
    expect(route).toBeDefined();
    return route?.[2](params, {});
  };
  vi.stubEnv("NOTION_MCP_IDEMPOTENCY_STATE_PATH", "");
  try {
    registerAllTools(server as never);
    const describeArgs = { operation: "create_page" };
    expect(await call("notion_describe", describeArgs)).not.toHaveProperty("structuredContent");
    vi.stubEnv("NOTION_MCP_IDEMPOTENCY_STATE_PATH", "unused-synthetic-ledger-path");
    server.registerTool.mockClear();
    registerAllTools(server as never);
    const described = await call("notion_describe", describeArgs);
    expect(described.structuredContent).toMatchObject({ name: "create_page", tool: "notion_write" });
    expect(described.structuredContent).toEqual(JSON.parse(described.content[0].text));

    for (const [tool, operation] of [["notion_read", "get_page"], ["notion_write", "create_page"]]) {
      const result = await call(tool, { operation, payload: {} });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ ok: false, error: { code: expect.any(String) } });
      expect(result.structuredContent).toEqual(JSON.parse(result.content[0].text));
    }
    expect(notion.pages.create).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});
