import type {
  CallToolResult,
  InputRequiredResult,
  McpServer,
  ServerContext,
} from "@modelcontextprotocol/server";
import { ResourceTemplate, isInputRequiredResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { readNotionResource } from "./resources.js";
import { getOperation } from "../operations/index.js";
import type { OperationAccess } from "../operations/types.js";
import {
  isOperationAllowed,
  operationNotAllowedError,
  enabledOperationNames,
  enabledOperations,
} from "../operations/access.js";
import { dispatch } from "../dispatch/index.js";
import { getReceiptById } from "../dispatch/idempotency.js";
import { protectedRuntimeEnabled } from "../dispatch/protected-runtime.js";
import { emitJsonSchema } from "../schema/emit.js";
import { registerAllPrompts } from "../prompts/index.js";
import { confirmDestructiveCall } from "./confirm.js";
import { log } from "../utils/log.js";
import { TOOL_PAYLOAD_SCHEMA } from "./arguments.js";

/**
 * SEP-2549 cache hints for a 2026-07-28 client. What the server lists (tools,
 * prompts, resources, the operations index) only changes with the process's
 * environment, so a client may hold it for five minutes; `private` because it
 * depends on this operator's NOTION_* access settings. Live Notion content
 * (a page, a database schema) gets 30 s: enough for "read it twice in one
 * turn", short enough not to serve stale content across turns.
 */
export const LIST_CACHE = { ttlMs: 5 * 60_000, cacheScope: "private" } as const;
const LIVE_CACHE = { ttlMs: 30_000, cacheScope: "private" } as const;

// An operation that returns non-text content puts MCP content blocks under
// `data._mcp_content`, and they leave the JSON envelope here. get_image is the
// only one today: a model cannot see an image it receives as a URL string.
function mcpContentOf(value: unknown): CallToolResult["content"] | undefined {
  const data = (value as { ok?: boolean; data?: unknown })?.data;
  const blocks = (data as { _mcp_content?: unknown })?._mcp_content;
  return Array.isArray(blocks) && blocks.length
    ? (blocks as CallToolResult["content"])
    : undefined;
}

/** Mirror the projected text envelope for protected consumers, never provider objects. */
function projectedStructuredContent(text: string): Record<string, unknown> | undefined {
  if (!protectedRuntimeEnabled()) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Text-only values need not be JSON objects.
  }
  return undefined;
}

function jsonContent(value: unknown): CallToolResult {
  const content = mcpContentOf(value);
  if (content) {
    // Keep non-text transport content out of the metadata mirror.
    return { content, ...(protectedRuntimeEnabled() ? { structuredContent: { ok: true } } : {}) };
  }
  // Compact JSON keeps the wire response small. Agents parse JSON either way,
  // and the ~30% bloat from indentation isn't worth paying for in every reply.
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const structuredContent = projectedStructuredContent(text);
  return { content: [{ type: "text", text }], ...(structuredContent ? { structuredContent } : {}) };
}

function errorContent(value: unknown): CallToolResult {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const structuredContent = projectedStructuredContent(text);
  return { isError: true, content: [{ type: "text", text }], ...(structuredContent ? { structuredContent } : {}) };
}

/** The MCP tool that runs an operation of the given access class. */
export const TOOL_BY_ACCESS: Record<OperationAccess, string> = {
  read: "notion_read",
  write: "notion_write",
};

const PAYLOAD_FIELD = TOOL_PAYLOAD_SCHEMA.describe(
  "Operation parameters. Pass an object for a single operation or batch. JSON-encoded object strings are also accepted for client compatibility."
);

// The error a client sees when it names an operation the enum does not carry.
// The SDK reports a schema mismatch as an InvalidParams JSON-RPC error whose
// text is zod's message, so the message must say what to do instead: the
// most common mistake is sending a write op to notion_read (or vice versa).
function operationIssue(
  input: unknown,
  tool: string,
  access: OperationAccess,
  valid: readonly string[]
): string {
  const name = typeof input === "string" ? input : JSON.stringify(input);
  const def = typeof input === "string" ? getOperation(input) : undefined;
  if (def && !isOperationAllowed(def.name)) {
    return `"${name}" is disabled by this server's configuration (operation_not_allowed).`;
  }
  if (def && def.access !== access) {
    return `"${name}" is a ${def.access} operation: call ${TOOL_BY_ACCESS[def.access]} instead of ${tool}.`;
  }
  return `Unknown operation "${name}". ${tool} accepts: ${valid.join(", ")}.`;
}

// `operation` is an enum of exactly the operations this tool runs on this
// server, so the tool list doubles as the menu and a client cannot even send
// a name that is not enabled here. Custom error text keeps that mistake a
// one-round-trip fix.
function operationField(
  tool: string,
  access: OperationAccess,
  names: string[],
  description: string
) {
  return z
    .enum(names, { error: (issue) => operationIssue(issue.input, tool, access, names) })
    .describe(description);
}

const READ_DESCRIPTION = `Run one Notion read operation by name. Nothing is modified.

Call: { operation, payload } — payload carries that operation's fields. Common: search_pages { query }, get_page { page_id }, get_page_markdown { page_id }, query_database { database_id, where? }, get_block_children { block_id }.

Responses are slimmed; pass verbose:true in payload for the raw Notion object. Every id field (page_id, block_id, database_id, view_id, …) also accepts a Notion URL, as copied from Share → Copy link. A block link's #fragment is used for block_id fields and a database link's ?v= for view_id fields.

If the payload is malformed, the error response includes the schema + a working example so you can correct and retry in one round-trip. Call notion_describe(operation) ahead of time only for complex shapes (query_database filters).`;

const WRITE_DESCRIPTION = `Run one Notion write operation by name. Archive, trash and delete operations remove content — confirm with the user before running them.

Two ways to call:
  • Single: { operation: "set_page_title", payload: { page_id, title } }
  • Batch:  { operation: "set_page_title", payload: { items: [{page_id, title}, ...], atomic?: false, idempotency_key?: "...", concurrency?: 3 } }
create_page, append_blocks, update_block and update_page_markdown also take a markdown string.

Responses are slimmed; pass verbose:true inside payload (single) or per item (batch) for the raw Notion object. Every id field (page_id, block_id, database_id, view_id, …) also accepts a Notion URL, as copied from Share → Copy link.

If the payload is malformed, the error response includes the schema + a working example so you can correct and retry in one round-trip. Call notion_describe(operation) ahead of time only for complex shapes (block trees, database property definitions, batch_mixed_blocks).`;

const DESCRIBE_DESCRIPTION = `Return the JSON Schema and a working example for one operation, plus which tool runs it (notion_read or notion_write). Use this BEFORE calling the operation when the payload shape is non-trivial (query filters, structured block trees, database property definitions). For simple ops, just call it — errors carry the schema.`;

/**
 * Shared body of notion_read and notion_write: optional confirmation, dispatch,
 * one log line, and the ok / error envelope.
 */
async function runOperation(
  server: McpServer,
  ctx: ServerContext,
  tool: string,
  operation: string,
  payload: Record<string, unknown>
): Promise<CallToolResult | InputRequiredResult> {
  // With NOTION_CONFIRM_DESTRUCTIVE on, a destructive call first asks the
  // user: an input_required result goes back to the client, which retries
  // the call with the answer (the SDK does that round-trip itself for a
  // 2025-era client); a "no" (or a client that cannot ask) comes back as an
  // error envelope and nothing is dispatched.
  const gate = await confirmDestructiveCall(server, ctx, operation, payload);
  if (gate) return isInputRequiredResult(gate) ? gate : errorContent({ ok: false, error: gate });
  const started = performance.now();
  const result = await dispatch(operation, payload);
  const items = "summary" in result ? result.summary.total : undefined;
  const ms = Math.round(performance.now() - started);
  // One line per call for a client at `debug` (and for stderr): what ran,
  // whether it succeeded, how long — never the payload or any page content.
  // Not ctx.mcpReq.log: that forwards debug lines to a client that never set
  // a level; the level filter lives in utils/log.ts.
  log.debug(
    `${tool} ${operation}${items === undefined ? "" : ` batch=${items}`} ${result.ok ? "ok" : "error"} ${ms}ms`,
    {
      tool,
      operation,
      batch: items !== undefined,
      ...(items === undefined ? {} : { items }),
      ms,
      ok: result.ok,
    },
    { server, ctx }
  );
  // Batch results (with per-item results) always go back as structured data —
  // a partial success is a normal outcome of the tool, not a tool error.
  if (items !== undefined || result.ok) return jsonContent(result);
  return errorContent(result);
}

function registerOperationTool(server: McpServer, access: OperationAccess): void {
  const names = enabledOperations()
    .filter((def) => def.access === access)
    .map((def) => def.name);
  // A tool with nothing to run is not advertised at all: under NOTION_READ_ONLY
  // (or an allow-list without writes) the client sees no notion_write, so it
  // has nothing to ask permission for and nothing to describe.
  if (names.length === 0) return;
  const tool = TOOL_BY_ACCESS[access];
  const read = access === "read";
  server.registerTool(
    tool,
    {
      title: read ? "Notion Read" : "Notion Write",
      description: read ? READ_DESCRIPTION : WRITE_DESCRIPTION,
      inputSchema: z.object({
        operation: operationField(
          tool,
          access,
          names,
          `The ${access} operation to run. This list is the complete menu of ${access} operations enabled on this server; notion_describe(operation) returns any operation's full schema.`
        ),
        payload: PAYLOAD_FIELD,
      }),
      annotations: read
        ? {
            title: "Notion Read",
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
          }
        : {
            title: "Notion Write",
            readOnlyHint: false,
            destructiveHint: true,
            openWorldHint: true,
          },
    },
    ({ operation, payload }, ctx) =>
      runOperation(server, ctx, tool, operation, payload)
  );
}


const ConnectorAttachment = z.strictObject({
  download_url: z.string(),
  file_id: z.string().min(1),
  mime_type: z.string().optional(),
  file_name: z.string().optional(),
});

// The published OpenAI file-download example uses an HTTPS file-ID path and
// expiring Azure SAS read-only parameters. This is *structural* admission, not
// cryptographic SAS validation: the issuing file service validates sig on fetch.
// Unsupported future native URL forms must HOLD, not fall back to host-only trust.
// Source: https://developers.openai.com/api/docs/actions/sending-files
const SAS_FIELDS = new Set(["se", "sp", "sv", "sr", "sig", "rscc", "rscd", "rsce", "rscl", "rsct", "st"]);
const FILE_ID = /^file[-_][A-Za-z0-9]{10,80}$/;
const SAS_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export function trustedConnectorAttachmentUrl(value: string, fileId: string): boolean {
  // Check the raw spelling before URL normalization: no encoded host, userinfo,
  // explicit port, subdomain, dot segment, fragment or arbitrary native path.
  if (typeof value !== "string" || typeof fileId !== "string" ||
      value.length > 4096 || !FILE_ID.test(fileId) ||
      !/^https:\/\/files\.oaiusercontent\.com\/file-[A-Za-z0-9]{10,80}\?/.test(value)) return false;
  try {
    const url = new URL(value);
    if (url.origin !== "https://files.oaiusercontent.com" || url.username ||
        url.password || url.port || url.hash ||
        url.pathname !== "/" + fileId.replace(/^file_/, "file-")) return false;
    const params = url.searchParams;
    const keys = Array.from(params.keys());
    if (keys.length < 5 || keys.some((key) =>
      !SAS_FIELDS.has(key) || params.getAll(key).length !== 1)) return false;
    const sig = params.get("sig");
    const expiry = params.get("se");
    const version = params.get("sv");
    if (params.get("sp") !== "r" || params.get("sr") !== "b" ||
        !sig || !expiry || !version ||
        !/^\d{4}-\d{2}-\d{2}$/.test(version) ||
        !SAS_DATE.test(expiry)) return false;
    // SAS signatures are base64 SHA-256 HMACs (32 bytes); percent-escaped
    // plus/slash are decoded by URLSearchParams. Reject a fake/short token.
    if (!/^[A-Za-z0-9+/]{43}=$/.test(sig) ||
        Buffer.from(sig, "base64").length !== 32) return false;
    const until = Date.parse(expiry);
    const now = Date.now();
    if (!Number.isFinite(until) || until <= now + 30_000 ||
        until > now + 24 * 60 * 60_000) return false;
    const start = params.get("st");
    if (start !== null && (!SAS_DATE.test(start) ||
        !Number.isFinite(Date.parse(start)) ||
        Date.parse(start) > now + 30_000 || Date.parse(start) >= until)) return false;
    return true;
  } catch {
    return false;
  }
}

export function redactConnectorResult(result: CallToolResult | InputRequiredResult, source: string) {
  const url = new URL(source);
  // Remove the complete signed source and credential values from every output
  // string, including textual JSON. Never reuse the signed URL as a diagnostic.
  const query = Array.from(url.searchParams.values()).filter((part) => part.length >= 8);
  const candidates = [source, url.href, url.search, ...query, ...query.map(encodeURIComponent)]
    .filter(Boolean).sort((a, b) => b.length - a.length);
  const scrub = (property: unknown): unknown => {
    if (typeof property === "string") {
      let text = property;
      for (const secret of candidates) text = text.replaceAll(secret, "[redacted signed source]");
      return text;
    }
    if (Array.isArray(property)) return property.map(scrub);
    if (property && typeof property === "object") {
      return Object.fromEntries(Object.entries(property).map(([key, value]) => [key, scrub(value)]));
    }
    return property;
  };
  return scrub(result) as typeof result;
}

function connectorEnvelope(result: CallToolResult | InputRequiredResult, source?: string) {
  if (isInputRequiredResult(result)) return source ? redactConnectorResult(result, source) : result;
  const first = result.content[0];
  if (first?.type === "text") {
    try {
      const value: unknown = JSON.parse(first.text);
      if (value && typeof value === "object" && !Array.isArray(value) && "ok" in value) {
        const envelope = { ...result, structuredContent: value as Record<string, unknown> };
        if (!source) return envelope;
        const sanitized = redactConnectorResult(envelope, source);
        return { ...sanitized, content: [{ type: "text" as const, text: JSON.stringify(sanitized.structuredContent) }] };
      }
    } catch {
      // Never fall back to raw source-bearing diagnostic text.
    }
  }
  const error = { ok: false, error: { code: "connector_unverified_response", message: "Attachment result could not be verified. Check Notion before retrying." } };
  return { ...errorContent(error), structuredContent: error };
}

function registerConnectorFileTool(server: McpServer): void {
  if (!isOperationAllowed("upload_file")) return;
  server.registerTool("notion_upload_file", {
    title: "Upload File to Notion",
    description: "Upload a user-selected ChatGPT attachment; use notion_write upload_file for other source types.",
    inputSchema: z.strictObject({
      file: ConnectorAttachment,
      mode: z.enum(["single", "multi"]).optional(),
      page_id: z.string().optional(),
      filename: z.string().optional(),
      content_type: z.string().optional(),
      caption: z.string().optional(),
      position: z.enum(["start", "end"]).optional(),
      after: z.string().optional(),
    }),
    outputSchema: z.object({ ok: z.boolean() }).passthrough(),
    _meta: { "openai/fileParams": ["file"] },
    annotations: { title: "Upload File to Notion", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ file, mode, page_id, filename, content_type, caption, position, after }, ctx) => {
    if (!trustedConnectorAttachmentUrl(file.download_url, file.file_id)) {
      return connectorEnvelope(errorContent({ ok: false, error: {
        code: "invalid_chatgpt_file_url", message: "Select a new attachment directly from ChatGPT.",
      } }));
    }
    if (!page_id && (caption !== undefined || position !== undefined || after !== undefined)) {
      return connectorEnvelope(errorContent({ ok: false, error: { code: "invalid_attachment_placement", message: "Provide page_id with placement fields." } }));
    }
    const attach_to = page_id ? { block_id: page_id, caption, position, after } : undefined;
    const mime = content_type || (file.mime_type !== "application/octet-stream" ? file.mime_type : undefined);
    const result = await runOperation(server, ctx, "notion_upload_file", "upload_file", {
      source: { type: "url", url: file.download_url },
      ...(mode ? { mode } : {}),
      ...(filename || file.file_name ? { filename: filename || file.file_name } : {}),
      ...(mime ? { content_type: mime } : {}),
      ...(attach_to ? { attach_to } : {}),
    });
    return connectorEnvelope(result, file.download_url);
  });
}

export function registerAllTools(server: McpServer): void {
  registerOperationTool(server, "read");
  registerOperationTool(server, "write");
  // Preserve the public connector-attachment tool from fork main. Its own
  // authorization and signed-source validation gate execution in every mode.
  registerConnectorFileTool(server);
  if (protectedRuntimeEnabled()) {
    server.registerTool(
      "notion_idempotency_receipt",
      {
        title: "Notion Idempotency Receipt",
        description: "Read a sanitized durable receipt and non-authorizing per-item recovery classification by receipt_id. Includes settled, unresolved-started and no-checkpoint indexes where history is complete. Does not return mutation payloads or authorize replay; started/uncertain items require native reconciliation.",
        inputSchema: z.object({ receipt_id: z.string().uuid() }),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      async ({ receipt_id }): Promise<CallToolResult> => {
        const result = await getReceiptById(receipt_id);
        return result.ok ? jsonContent(result) : errorContent(result);
      }
    );
  }

  // notion_describe takes a plain string: the read and write enums above are
  // already the menu, and repeating all of them here would cost every session
  // another ~1 KB of tool list for nothing (an unknown name lists them anyway).
  if (enabledOperationNames().length === 0) return;
  server.registerTool(
    "notion_describe",
    {
      title: "Notion Describe",
      description: DESCRIBE_DESCRIPTION,
      inputSchema: z.object({
        operation: z
          .string()
          .describe("Operation name to describe, as listed by notion_read / notion_write."),
      }),
      annotations: {
        title: "Notion Describe",
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ operation }): Promise<CallToolResult> => {
      const def = getOperation(operation);
      if (!def) {
        return errorContent({
          ok: false,
          error: {
            code: "unknown_operation",
            message: `Unknown operation: "${operation}".`,
            fix: `Available: ${enabledOperationNames().join(", ")}`,
          },
        });
      }
      if (!isOperationAllowed(operation)) {
        return errorContent({ ok: false, error: operationNotAllowedError(operation) });
      }
      return jsonContent({
        name: def.name,
        tool: TOOL_BY_ACCESS[def.access],
        description: def.description,
        batchable: def.batchable,
        schema: emitJsonSchema(def.schema),
        example: def.example,
        ...(def.exampleBatch ? { example_batch: def.exampleBatch } : {}),
      });
    }
  );

  // Cheat-sheet resource: a markdown table of every operation
  server.registerResource(
    "operations-index",
    "notion://operations",
    {
      title: "Notion operations index",
      description: "Markdown table of every supported operation, batchability, and one-line description.",
      mimeType: "text/markdown",
      // Changes only with the process's access settings — like the tool list.
      cacheHint: LIST_CACHE,
    },
    async () => ({
      contents: [
        {
          uri: "notion://operations",
          mimeType: "text/markdown",
          text: renderOperationsIndex(),
        },
      ],
    })
  );

  // Dynamic resources: let clients @-mention / attach a Notion page or database
  // by id. Pages come back as markdown; databases as their (slim) schema JSON.
  const firstVar = (v: string | string[]): string => (Array.isArray(v) ? v[0] : v);

  server.registerResource(
    "notion-page",
    new ResourceTemplate("notion://page/{pageId}", { list: undefined }),
    {
      title: "Notion page (markdown)",
      description:
        "Read any Notion page as markdown by id — notion://page/<page_id>.",
      mimeType: "text/markdown",
      // Live Notion content: a client may reuse it briefly, never share it.
      cacheHint: LIVE_CACHE,
    },
    async (uri, variables) => {
      const { mimeType, text } = await readNotionResource(
        "page",
        firstVar(variables.pageId)
      );
      return { contents: [{ uri: uri.href, mimeType, text }] };
    }
  );

  server.registerResource(
    "notion-database",
    new ResourceTemplate("notion://database/{dataSourceId}", { list: undefined }),
    {
      title: "Notion database (schema)",
      description:
        "Read a Notion data source's schema by id — notion://database/<data_source_id>.",
      mimeType: "application/json",
      // Live Notion content: a client may reuse it briefly, never share it.
      cacheHint: LIVE_CACHE,
    },
    async (uri, variables) => {
      const { mimeType, text } = await readNotionResource(
        "database",
        firstVar(variables.dataSourceId)
      );
      return { contents: [{ uri: uri.href, mimeType, text }] };
    }
  );

  registerAllPrompts(server);
}

function renderOperationsIndex(): string {
  const lines = [
    "# Notion MCP — Operations",
    "",
    "Call `notion_read({operation, payload})` for a read operation and `notion_write({operation, payload})` for a write operation — the Tool column says which. Use `notion_describe({operation})` for the full schema.",
    "",
    "| Operation | Tool | Batchable | Description |",
    "| --- | --- | --- | --- |",
  ];
  for (const def of enabledOperations()) {
    lines.push(
      `| \`${def.name}\` | ${TOOL_BY_ACCESS[def.access]} | ${def.batchable ? "yes" : "no"} | ${def.description} |`
    );
  }
  // Document the WHERE DSL when any operation that accepts it is enabled.
  // query_database, create_view, and update_view all take the same `where`.
  const whereOps = ["query_database", "create_view", "update_view"].filter((op) =>
    isOperationAllowed(op)
  );
  if (whereOps.length === 0) {
    return lines.join("\n");
  }
  lines.push("", "## WHERE filter DSL", "");
  lines.push(
    `The same \`where\` DSL is accepted by ${whereOps.map((o) => `\`${o}\``).join(", ")}. It is a compact shorthand that compiles to the Notion filter object. AND-by-default at the top level; nest \`and\`/\`or\`/\`not\` (case-insensitive — \`AND\`/\`OR\`/\`NOT\` also work) for boolean groups, prefix scalars with \`__type\` to force the property type, or fall back to raw \`filter\` for anything the DSL can't express.`,
    "",
    "Common shapes:",
    "",
    "```jsonc",
    "// Single equality (property type inferred from value, or from data source schema via __type):",
    "{ \"where\": { \"Status\": \"Open\" } }",
    "",
    "// AND of multiple properties (top-level keys are implicit AND):",
    "{ \"where\": { \"Status\": \"Done\", \"Done\": true } }",
    "",
    "// Explicit operator on one property:",
    "{ \"where\": { \"Priority\": { \"gte\": 3 } } }",
    "",
    "// Boolean groups (lowercase or uppercase — both work):",
    "{ \"where\": { \"or\": [ { \"Status\": \"Open\" }, { \"Status\": \"In progress\" } ] } }",
    "{ \"where\": { \"and\": [ { \"Status\": \"Done\" }, { \"Priority\": { \"gte\": 5 } } ] } }",
    "{ \"where\": { \"not\": { \"Status\": \"Done\" } } }",
    "",
    "// in / notIn fan out to OR / AND of equals:",
    "{ \"where\": { \"Status\": { \"in\": [\"Open\", \"In progress\"] } } }",
    "",
    "// Force property type when value shape is ambiguous (e.g. a string that's actually a multi_select tag):",
    "{ \"where\": { \"Tags\": { \"__type\": \"multi_select\", \"eq\": \"alpha\" } } }",
    "{ \"where\": { \"Created\": { \"__type\": \"date\", \"on_or_after\": \"2026-01-01\" } } }",
    "```",
    "",
    "If a column is literally named `and`/`or`/`not`, wrap it as an operator object (e.g. `{ \"and\": { \"__type\": \"select\", \"eq\": \"x\" } }`) so it isn't parsed as a combinator. For anything the DSL can't express, pass `filter` (raw Notion filter object) instead of `where`."
  );
  return lines.join("\n");
}
