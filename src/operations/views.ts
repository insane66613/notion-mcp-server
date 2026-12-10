import { z } from "zod";
import { APIResponseError, APIErrorCode, RequestTimeoutError, UnknownHTTPResponseError, isFullDatabase } from "../utils/notion-sdk-runtime.js";
import { getClient } from "../services/notion.js";
import { beginProtectedMutationPhase, acknowledgeProtectedDashboardMutationPhase, settleProtectedMutationPhase } from "../dispatch/protected-idempotency.js";
import { guardedDashboardWidgetCreate, getProtectedDashboardWidgetLedger } from "../coordination/widget-runtime-attestation.js";
import type { WidgetCreateResult } from "../coordination/widget-create-protocol.js";
import { clientAuthorizationPartition } from "../services/client-partition.js";
import { register } from "./registry.js";
import { isOperationAllowed } from "./access.js";
import type { OperationResult } from "./types.js";
import { tryHandler } from "../utils/handler.js";
import { slimView, slimPage, truncatedRowWarnings } from "../utils/slim.js";
import { mapWithConcurrency } from "../dispatch/concurrency.js";
import { stableStringify } from "../utils/stable-json.js";
import { WHERE_SCHEMA, compileWhere, type PropertyTypes } from "../schema/filter-dsl.js";
import { TYPED_VIEW_CONFIGURATION_SCHEMA, VIEW_CONFIGURATION_SCHEMA, VIEW_TYPES } from "../schema/view-config.js";
import {
  asSdk,
  type CreateViewBody,
  type UpdateViewBody,
  type CreateViewQueryBody,
  type GetViewQueryResultsBody,
  type DeleteViewQueryBody,
} from "../utils/notion-types.js";
import { notionId } from "../schema/id.js";

const VERBOSE = z.boolean().optional();
// Hydration fans out one pages.retrieve / views.retrieve per id. The dispatch
// rate limiter only gates the operation as a whole, not these inner calls, so
// keep the fan-out gentle (matches the dispatch batch default) to avoid bursting
// past Notion's rate limit — a 429 here would surface as a hydration miss.
const HYDRATE_CONCURRENCY = 3;

// View types whose SDK config carries a required field — we require an explicit
// `configuration` so the call fails locally with a fix instead of a raw API 400.
const REQUIRES_CONFIG: Record<string, string> = {
  calendar: "date_property_id (calendar views group rows by a date property)",
  timeline: "a timeline date/range configuration",
  board: "group_by (board views group by a property)",
  chart: "chart axes/aggregation configuration",
  map: "a location property configuration",
};

const DASHBOARD_PLACEMENT = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("new_row"),
    row_index: z.number().int().min(0).optional(),
  }).strict(),
  z.object({
    type: z.literal("existing_row"),
    row_index: z.number().int().min(0),
  }).strict(),
]);

const VIEW_POSITION_SCHEMA = z.discriminatedUnion("type", [
  z.object({ type: z.literal("start") }).strict(),
  z.object({ type: z.literal("end") }).strict(),
  z.object({
    type: z.literal("after_view"),
    view_id: notionId("view").describe("Existing view ID to insert after."),
  }).strict(),
]).describe("Position of the new view among existing database views (start, end, or after_view).");

const CREATE_DATABASE_TARGET_SCHEMA = z.object({
  parent: z.object({
    type: z.literal("page_id"),
    page_id: notionId().describe("Host page ID where the linked database block will be inserted."),
  }).strict(),
  position: z.object({
    type: z.literal("after_block"),
    block_id: notionId("block").describe("Existing block ID on the page to insert after."),
  }).strict().optional(),
  show_data_source_title: z.boolean().optional().describe(
    "Whether the linked database displays the referenced data source title."
  ),
}).strict().describe("Create a native linked database block on a page referencing data_source_id.");

type ClientInstance = Awaited<ReturnType<typeof getClient>>;
type OpError = { code: string; message: string; fix: string };

// Resolve the (data_source_id, database_id) pair a view is created under.
// Notion's createView requires BOTH in the body — the data source it targets
// and the database it lives in — even though the SDK types database_id as
// optional. We accept either input and look up the other.
async function resolveViewTarget(
  notion: ClientInstance,
  database_id?: string,
  data_source_id?: string
): Promise<{ data_source_id?: string; database_id?: string; error?: OpError }> {
  if (!database_id && !data_source_id) {
    return {
      error: {
        code: "missing_target",
        message: "Pass data_source_id or database_id.",
        fix: "Provide data_source_id (preferred) or database_id.",
      },
    };
  }
  // data_source given without its database → look up the parent database.
  if (data_source_id && !database_id) {
    const ds = await notion.dataSources.retrieve({ data_source_id });
    const parent = (ds as { parent?: { type?: string; database_id?: string } }).parent;
    const dbId = parent?.type === "database_id" ? parent.database_id : undefined;
    if (!dbId) {
      return {
        error: {
          code: "no_parent_database",
          message: `Could not resolve the parent database of data source ${data_source_id}.`,
          fix: "Pass database_id explicitly alongside data_source_id.",
        },
      };
    }
    return { data_source_id, database_id: dbId };
  }
  // Both given → use as-is.
  if (data_source_id && database_id) {
    return { data_source_id, database_id };
  }
  // database given without a data source → resolve its single data source.
  const db = await notion.databases.retrieve({ database_id: database_id! });
  const sources = isFullDatabase(db) ? db.data_sources : [];
  if (sources.length === 0) {
    return {
      error: {
        code: "no_data_source",
        message: `Database ${database_id} has no data sources.`,
        fix: "Pass data_source_id directly, or check the database in Notion.",
      },
    };
  }
  if (sources.length > 1) {
    return {
      error: {
        code: "multi_source_database",
        message: `Database ${database_id} has ${sources.length} data sources.`,
        fix: `Pass data_source_id. Available: ${sources.map((s) => s.id).join(", ")}.`,
      },
    };
  }
  return { data_source_id: sources[0].id, database_id };
}

// Quick-filter values are property conditions without their own property selector.
// CREATE cannot clear individual keys; PATCH can remove one pinned key with null.
const quickFiltersSchema = (allowSelectiveClear: boolean) =>
  z.record(z.string().min(1), z.unknown()).superRefine((input, ctx) => {
    for (const [property, condition] of Object.entries(input)) {
      if (allowSelectiveClear && condition === null) continue;
      if (!condition || typeof condition !== "object" || Array.isArray(condition) ||
          Object.keys(condition).length === 0 ||
          ["property", "and", "or"].some((key) =>
            Object.prototype.hasOwnProperty.call(condition, key))) {
        ctx.addIssue({ code: "custom", path: [property],
          message: "Quick filters require a nonempty property condition without property/and/or." });
      }
    }
  });
const QUICK_FILTERS_SCHEMA = quickFiltersSchema(false);
const QUICK_FILTER_PATCH_SCHEMA = quickFiltersSchema(true);

// Validate mutually exclusive filter inputs before making any API requests.
function viewFilterConflict(where: unknown, filter: unknown): OpError | undefined {
  if (where === undefined || filter === undefined) return undefined;
  return {
    code: "filter_conflict",
    message: "Pass `where` (typed DSL) or `filter` (raw JSON), not both.",
    fix: "Use exactly one of `where` or `filter`.",
  };
}

// Use the data source's property types when compiling `where`, rather than
// misinferring (for example) a status property's string as a select.
function compileViewFilter(
  where: unknown,
  filter: unknown,
  propertyTypes?: PropertyTypes
): { ok: true; filter?: unknown } | { ok: false; error: OpError } {
  const conflict = viewFilterConflict(where, filter);
  if (conflict) return { ok: false, error: conflict };
  if (where !== undefined) {
    try {
      return { ok: true, filter: compileWhere(where as never, propertyTypes) };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: "where_compile_error",
          message: err instanceof Error ? err.message : String(err),
          fix: "Check the `where` clause shape, or fall back to raw `filter`.",
        },
      };
    }
  }
  if (filter !== undefined) return { ok: true, filter };
  return { ok: true };
}

// Reject missing/unusable schemas rather than silently falling back to value
// inference, which is precisely what caused the status/select false conflict.
type ViewFilterProperties = Record<string, { id?: string; type: string }>;
async function resolveViewFilterProperties(
  notion: ClientInstance,
  dataSourceId: string
): Promise<{ ok: true; properties: ViewFilterProperties } | { ok: false; error: OpError }> {
  try {
    const source = await notion.dataSources.retrieve({ data_source_id: dataSourceId });
    const properties = (source as { properties?: unknown }).properties;
    if (
      !properties || typeof properties !== "object" || Array.isArray(properties) ||
      Object.keys(properties).length === 0 ||
      Object.values(properties).some(
        (item) => !item || typeof item !== "object" || Array.isArray(item) ||
          typeof (item as { type?: unknown }).type !== "string" ||
          (item as { type: string }).type.trim().length === 0
      )
    ) {
      return { ok: false, error: {
        code: "view_filter_schema_unavailable",
        message: "The data source did not return usable property types.",
        fix: "Verify the target data_source_id and its schema before retrying.",
      } };
    }
    return { ok: true, properties: properties as ViewFilterProperties };
  } catch {
    return { ok: false, error: {
      code: "view_filter_schema_unavailable",
      message: "The data source's property types could not be retrieved.",
      fix: "Verify data source access and retry only after checking its schema.",
    } };
  }
}

// Notion often returns property IDs, not property names, in saved view filters,
// sorts, and view configurations. Data source property IDs may themselves be
// percent-encoded in API responses. Canonicalize property selectors against the
// same source schema before declaring an exact match, otherwise a safe rerun can
// spuriously conflict or miss configuration/sort drift.
function buildPropertyAliasMap(
  properties: Record<string, { id?: string }> = {}
): { aliases: Map<string, string>; ambiguous: string[] } {
  const decodeId = (value: string): string => {
    try { return decodeURIComponent(value); } catch { return value; }
  };
  const aliases = new Map<string, string>();
  const owners = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const [name, config] of Object.entries(properties)) {
    const rawId = typeof config.id === "string" && config.id.length > 0 ? config.id : name;
    const id = decodeId(rawId);
    for (const alias of new Set([name, rawId, id])) {
      if (owners.has(alias) && owners.get(alias) !== name) {
        ambiguous.add(alias);
      } else {
        owners.set(alias, name);
        aliases.set(alias, id);
      }
    }
  }
  return { aliases, ambiguous: [...ambiguous].sort() };
}

const VIEW_CONFIG_PROPERTY_KEYS = new Set([
  "property",
  "property_id",
  "date_property_id",
  "end_date_property_id",
  "map_by",
  "x_axis_property_id",
  "y_axis_property_id",
  "toggle_column_id",
]);

const RESPONSE_ONLY_CONFIG_KEYS = new Set([
  "property_name",
  "date_property_name",
  "end_date_property_name",
  "map_by_property_name",
]);

function normalizePropertySelectors(
  value: unknown,
  aliases: Map<string, string>,
  keys: ReadonlySet<string>,
  options?: { stripResponseOnly?: boolean; stripReferenceLineIds?: boolean }
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => normalizePropertySelectors(item, aliases, keys, options));
  }
  if (!value || typeof value !== "object") return value;
  const entries: Array<[string, unknown]> = [];
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (options?.stripResponseOnly && RESPONSE_ONLY_CONFIG_KEYS.has(key)) continue;
    if (key === "reference_lines" && Array.isArray(item) && options?.stripReferenceLineIds) {
      entries.push([
        key,
        item.map((line) => {
          if (!line || typeof line !== "object" || Array.isArray(line)) return line;
          const { id: _dropId, ...rest } = line as Record<string, unknown>;
          void _dropId;
          return rest;
        }),
      ]);
      continue;
    }
    entries.push([
      key,
      keys.has(key) && typeof item === "string"
        ? (aliases.get(item) ?? item)
        : normalizePropertySelectors(item, aliases, keys, options),
    ]);
  }
  return Object.fromEntries(entries);
}

function canonicalViewFilter(
  filter: unknown,
  aliases: Map<string, string>
): string {
  return stableStringify(normalizePropertySelectors(filter ?? null, aliases, new Set(["property"])));
}

function canonicalViewSorts(
  sorts: unknown,
  aliases: Map<string, string>
): string {
  if (sorts == null || (Array.isArray(sorts) && sorts.length === 0)) return stableStringify(null);
  // An unexpected non-array response is unverified, not an empty sort list.
  // Preserve its shape so an explicit caller sort cannot falsely match it.
  if (!Array.isArray(sorts)) return stableStringify(sorts);
  // A provider may omit a requested timestamp sort from saved readback.
  // That is not evidence of matching order: preserve timestamp identity and
  // direction as supplied, and let missing readback remain unverified.
  return stableStringify(normalizePropertySelectors(sorts, aliases, new Set(["property"])));
}

// Normalize Dashboard quick filters by property selector, independent of
// Notion name/ID spelling. Any unexpected shape stays visibly unmatched.
function canonicalQuickFilters(value: unknown, aliases: Map<string, string>): string {
  if (value == null) return stableStringify([]);
  if (typeof value !== "object" || Array.isArray(value))
    return stableStringify({ malformed_quick_filters: value });
  const entries = Object.entries(value as Record<string, unknown>)
    .map(([property, condition]) =>
      canonicalViewFilter({ property, condition }, aliases)).sort();
  return stableStringify(entries);
}

function normalizedViewConfiguration(configuration: unknown, aliases: Map<string, string>): unknown {
  return normalizePropertySelectors(configuration ?? null, aliases, VIEW_CONFIG_PROPERTY_KEYS, {
    stripResponseOnly: true,
    stripReferenceLineIds: true,
  });
}

// Saved views may include provider defaults and metadata not supplied by the
// caller. Compare requested keys only, at every nested object level. Missing
// requested fields and changed requested values still fail closed.
function projectRequestedShape(saved: unknown, requested: unknown): unknown {
  if (Array.isArray(requested)) {
    if (!Array.isArray(saved)) return saved;
    // Configuration arrays are ordered, caller-controlled values (including
    // chart reference lines). Ignore provider-added object keys within items,
    // not additional/reordered/duplicate items without evidence they are defaults.
    if (saved.length !== requested.length) return saved;
    return saved.map((item, i) => projectRequestedShape(item, requested[i]));
  }
  if (requested !== null && typeof requested === "object" && !Array.isArray(requested)) {
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return saved;
    return Object.fromEntries(Object.keys(requested).map((key) => [
      key, projectRequestedShape((saved as Record<string, unknown>)[key],
        (requested as Record<string, unknown>)[key]),
    ]));
  }
  return saved;
}

function viewConfigurationMatches(saved: unknown, requested: unknown,
  aliases: Map<string, string>): boolean {
  const normalizedRequested = normalizedViewConfiguration(requested, aliases);
  const normalizedSaved = normalizedViewConfiguration(saved, aliases);
  return stableStringify(projectRequestedShape(normalizedSaved, normalizedRequested)) ===
    stableStringify(normalizedRequested);
}

// ──────────────────────────────────────────────────────────────────────────
// get_view
// ──────────────────────────────────────────────────────────────────────────

const GetViewParams = z.object({
  view_id: notionId("view").describe("View ID to retrieve."),
  verbose: VERBOSE,
});

register({
  name: "get_view",
  access: "read",
  domain: "views",
  description:
    "Retrieve a single database view's configuration (name, type, filter, sorts, layout).",
  batchable: true,
  schema: GetViewParams,
  example: { view_id: "<view-id>" },
  handler: tryHandler(async ({ view_id, verbose }) => {
    const notion = await getClient();
    const view = await notion.views.retrieve({ view_id });
    return { ok: true, data: slimView(view, verbose ?? false) };
  }),
});

// ──────────────────────────────────────────────────────────────────────────
// list_views
// ──────────────────────────────────────────────────────────────────────────

const ListViewsParams = z
  .object({
    database_id: notionId().optional().describe("List views under this database."),
    data_source_id: notionId().optional().describe("List views under this data source."),
    start_cursor: z.string().optional(),
    page_size: z.number().min(1).max(100).optional(),
    hydrate: z
      .boolean()
      .optional()
      .describe("Fetch each view's name/type (default true). Set false for a cheap id-only list."),
    verbose: VERBOSE,
  })
  .refine((v) => Boolean(v.database_id) || Boolean(v.data_source_id), {
    message: "Pass database_id or data_source_id.",
  });

register({
  name: "list_views",
  access: "read",
  domain: "views",
  description:
    "List views under a database or data source. Hydrates id-only refs to {id,name,type} by default.",
  batchable: false,
  schema: ListViewsParams,
  example: { database_id: "<database-id>" },
  handler: tryHandler(async ({ database_id, data_source_id, start_cursor, page_size, hydrate, verbose }) => {
    const notion = await getClient();
    const list = await notion.views.list({
      ...(database_id ? { database_id } : {}),
      ...(data_source_id ? { data_source_id } : {}),
      ...(start_cursor ? { start_cursor } : {}),
      ...(page_size ? { page_size } : {}),
    });
    const refs = (list.results ?? []) as Array<{ id: string }>;
    const envelope = {
      has_more: list.has_more ?? false,
      next_cursor: list.next_cursor ?? null,
    };
    if (hydrate === false) {
      return { ok: true, data: { results: refs.map((r) => ({ id: r.id })), ...envelope } };
    }
    const results = await mapWithConcurrency(refs, HYDRATE_CONCURRENCY, async (ref) => {
      const view = await notion.views.retrieve({ view_id: ref.id });
      return slimView(view, verbose ?? false);
    });
    return { ok: true, data: { results, ...envelope } };
  }),
});

// ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
// query_view
// ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 100;
const DEFAULT_ITEM_LIMIT = 1000;
const MAX_ITEM_LIMIT = 1000;
// A row quota must never permit 1000 empty provider requests.
// Exhaustion is explicitly reported as incomplete, never as a complete query.
const MAX_PAGE_WALK = 64;
const MAX_NO_PROGRESS_PAGES = 4;

const QueryViewParams = z.object({
  view_id: notionId("view").describe("View ID. Executes the view's stored filters/sorts server-side."),
  page_size: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
  paginate: z.boolean().optional().describe("Walk all result pages up to page_limit rows. Without paginate, only the first page is returned; query jobs and cursors are not reusable."),
  page_limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_ITEM_LIMIT)
    .optional()
    .describe(`Max rows when paginate:true (default ${DEFAULT_ITEM_LIMIT}).`),
  hydrate: z
    .boolean()
    .optional()
    .describe("Fetch full row data for each result (default true). Set false to return ordered ids only."),
  verbose: VERBOSE,
});

// Loose narrow over the view-query response (create + results share this shape).
type ViewQueryPage = {
  id: string;
  total_count?: number;
  results: Array<{ id: string }>;
  has_more?: boolean;
  next_cursor?: string | null;
  request_status?: { type: "complete" | "incomplete"; incomplete_reason?: string };
};

register({
  name: "query_view",
  access: "read",
  domain: "views",
  description:
    "Query a view using its stored filters/sorts. One-shot has_more reports upstream omitted rows, not an actionable cursor; continuation_available is always false after query-job cleanup. Hydrates rows by default.",
  batchable: false,
  schema: QueryViewParams,
  example: { view_id: "<view-id>", page_size: 50 },
  handler: tryHandler(async ({
    view_id,
    page_size,
    paginate,
    page_limit,
    hydrate,
    verbose,
  }): Promise<OperationResult<unknown>> => {
    const notion = await getClient();
    // Bound each API page by the caller's item limit to avoid fetching rows
    // that cannot be returned, while retaining an overflow guard below.
    const pageSize = paginate
      ? Math.min(page_size ?? DEFAULT_PAGE_SIZE, page_limit ?? DEFAULT_ITEM_LIMIT)
      : page_size ?? DEFAULT_PAGE_SIZE;
    const doHydrate = hydrate !== false;

    const hydrateIds = async (refs: Array<{ id: string }>) => {
      if (!doHydrate) return { rows: refs.map((r) => ({ id: r.id })), hydrationFailedCount: 0 };
      let hydrationFailedCount = 0;
      const rows = await mapWithConcurrency(refs, HYDRATE_CONCURRENCY, async (ref) => {
        try {
          const page = await notion.pages.retrieve({ page_id: ref.id });
          return slimPage(page, verbose ?? false, true);
        } catch {
          // Any hydration failure makes the result incomplete; preserve the ID
          // without exposing provider errors or assuming the row was deleted.
          hydrationFailedCount += 1;
          return { id: ref.id, _hydration_failed: true };
        }
      });
      return { rows, hydrationFailedCount };
    };

    const first = (await notion.views.queries.create(
      asSdk<CreateViewQueryBody>({ view_id, page_size: pageSize })
    )) as unknown as ViewQueryPage;
    const queryId = first?.id;
    const validQueryId = typeof queryId === "string" && queryId.trim().length > 0;
    const totalCount = first?.total_count;

    // Notion creates a server-side view-query job even for the first page.
    // Release it for every exit path, including a failed follow-up page.
    const cleanupQuery = async () => {
      // A malformed create response cannot identify the job to delete.
      // Never send an undefined, empty, or whitespace-only query_id.
      if (!validQueryId) return;
      try {
        await notion.views.queries.delete(
          asSdk<DeleteViewQueryBody>({ view_id, query_id: queryId })
        );
      } catch {
        /* Best-effort cleanup must not mask the original query result/error. */
      }
    };

    // Do not silently manufacture a complete empty result if the upstream
    // query API omits essential row/completion metadata. A partial/malformed
    // response is an error, not proof that all rows were retrieved.
    const validatePage = (page: ViewQueryPage, isFirst = false): OperationResult<unknown> | null => {
      if ((isFirst && !validQueryId) ||
          !Array.isArray(page?.results) || typeof page.has_more !== "boolean" ||
          page.results.some((row) => !row || typeof row.id !== "string" || !row.id)) {
        return { ok: false, error: {
          code: "view_query_response_incomplete",
          message: "Notion returned a view-query page without valid results or has_more metadata.",
          fix: "Treat this query as indeterminate; verify the original view before relying on its rows.",
        } };
      }
      return null;
    };

    try {
      const malformedFirst = validatePage(first, true);
      if (malformedFirst) return malformedFirst;
      if (!paginate) {
        const { rows, hydrationFailedCount } = await hydrateIds(first.results);
        // This is a one-shot read: the query job is deleted in finally.
        // Never expose a continuation cursor that has already been invalidated.
        const upstreamIncomplete = first.request_status?.type === "incomplete";
        const upstreamReason = upstreamIncomplete ? first.request_status?.incomplete_reason : undefined;
        const incomplete = upstreamIncomplete || hydrationFailedCount > 0;
        const truncated = incomplete || Boolean(first.has_more) ||
          (totalCount !== undefined && totalCount > rows.length);
        return {
          ok: true,
          data: {
            ...(totalCount !== undefined ? { total_count: totalCount } : {}),
            results: rows,
            has_more: first.has_more ?? false, // informational, not a reusable continuation
            continuation_available: false,
            truncated,
            ...(incomplete ? { incomplete: true } : {}),
            ...(upstreamReason ? { incomplete_reason: upstreamReason } : {}),
            ...(hydrationFailedCount > 0 ? {
              incomplete_reason: upstreamReason || "hydration_failed",
              incomplete_reasons: [...new Set([...(upstreamReason ? [upstreamReason] : []), "hydration_failed"])],
              hydration_failed_count: hydrationFailedCount,
            } : {}),
          },
          ...truncatedRowWarnings(rows),
        };
      }

      // paginate: accumulate refs across pages up to page_limit, then hydrate once.
      const limit = page_limit ?? DEFAULT_ITEM_LIMIT;
      const refs: Array<{ id: string }> = [];
      let page: ViewQueryPage = first;
      let pagesWalked = 1;
      let consecutiveEmptyPages = first.results.length === 0 ? 1 : 0;
      let incomplete = first.request_status?.type === "incomplete";
      const incompleteReasons = new Set<string>();
      if (incomplete && first.request_status?.incomplete_reason)
        incompleteReasons.add(first.request_status.incomplete_reason);
      // has_more can be false even when page_limit cuts through the final page.
      let cutWithinPage = false;
      for (const r of page.results ?? []) {
        if (refs.length >= limit) {
          cutWithinPage = true;
          break;
        }
        refs.push({ id: r.id });
      }
      const seenCursors = new Set<string>();
      while (refs.length < limit && page.has_more) {
        const cursor = page.next_cursor;
        if (typeof cursor !== "string" || cursor.trim().length === 0) {
          // Notion reports additional rows but supplies no usable way to
          // retrieve them. Never characterize this as caller-only truncation.
          incomplete = true;
          incompleteReasons.add("missing_cursor");
          break;
        }
        // A long run of empty pages signals no progress even with fresh cursors.
        // Keep this distinct from the ordinary 1000-row caller limit.
        if (consecutiveEmptyPages >= MAX_NO_PROGRESS_PAGES) {
          incomplete = true;
          incompleteReasons.add("no_progress");
          break;
        }
        if (seenCursors.has(cursor) || pagesWalked >= MAX_PAGE_WALK) {
          incomplete = true;
          incompleteReasons.add(seenCursors.has(cursor)
            ? "repeated_cursor" : "page_walk_limit");
          break;
        }
        seenCursors.add(cursor);
        page = (await notion.views.queries.results(
          asSdk<GetViewQueryResultsBody>({
            view_id,
            query_id: queryId,
            start_cursor: cursor,
            page_size: Math.min(pageSize, limit - refs.length),
          })
        )) as unknown as ViewQueryPage;
        pagesWalked += 1;
        const malformedPage = validatePage(page);
        if (malformedPage) return malformedPage;
        consecutiveEmptyPages = page.results.length === 0 ? consecutiveEmptyPages + 1 : 0;
        if (page.request_status?.type === "incomplete") {
          incomplete = true;
          if (page.request_status.incomplete_reason)
            incompleteReasons.add(page.request_status.incomplete_reason);
        }
        for (const r of page.results ?? []) {
          if (refs.length >= limit) {
            cutWithinPage = true;
            break;
          }
          refs.push({ id: r.id });
        }
      }
      const { rows, hydrationFailedCount } = await hydrateIds(refs);
      if (hydrationFailedCount > 0) {
        incomplete = true;
        incompleteReasons.add("hydration_failed");
      }
      const truncated =
        incomplete ||
        cutWithinPage ||
        Boolean(page.has_more) ||
        (totalCount !== undefined && totalCount > refs.length);
      return {
        ok: true,
        data: {
          ...(totalCount !== undefined ? { total_count: totalCount } : {}),
          results: rows,
          truncated,
          pages_walked: pagesWalked,
          continuation_available: false,
          ...(incomplete ? { incomplete: true } : {}),
          ...(incompleteReasons.size ? { incomplete_reasons: [...incompleteReasons] } : {}),
          ...(hydrationFailedCount > 0 ? { hydration_failed_count: hydrationFailedCount } : {}),
        },
        ...truncatedRowWarnings(rows),
      };
    } finally {
      await cleanupQuery();
    }
  }),
});

// ──────────────────────────────────────────────────────────────────────────
// create_view
// ──────────────────────────────────────────────────────────────────────────

// Serialize check-then-create Dashboard mutations per authorization and
// dashboard inside this process. Separate credentials/processes/external
// writers are not coordinated by this mutex.
type AuthorizationPartition = ReturnType<typeof clientAuthorizationPartition>;
const dashboardWrites = new Map<AuthorizationPartition, Map<string, Promise<void>>>();

// A lost create response can conceal a committed Notion widget mutation.
// Pre-arm an unknown hold BEFORE sending, and preserve it until exact native
// membership/settings or a version-matched definitive rejection is observed.
// A process-local hold alone is not crash-safe or cross-process durable.
type PendingWidget = { kind: "unknown" } | { kind: "known"; id: string };

// A verified provider rejection establishes that no widget was committed.
// Unclassified transport outcomes, foreign status-shaped errors, and mismatched
// status/code combinations remain unknown and must not permit replay.
function definitelyRejectedViewMutation(error: unknown): boolean {
  if (!APIResponseError.isAPIResponseError(error)) return false;
  // Only known provider status/code pairings establish a non-commit response.
  // A mismatched or novel SDK response may have followed an attempted write,
  // so it must retain the unknown-result hold.
  return (error.status === 400 && error.code === APIErrorCode.ValidationError) ||
    (error.status === 401 && error.code === APIErrorCode.Unauthorized) ||
    (error.status === 403 && error.code === APIErrorCode.RestrictedResource) ||
    (error.status === 404 && error.code === APIErrorCode.ObjectNotFound) ||
    (error.status === 429 && error.code === APIErrorCode.RateLimited) ||
    (error.status === 529 && error.code === APIErrorCode.ServiceOverload);
}

// Do not echo provider bodies, credentials or URLs in a public operation error.
function safeViewMutationFailure(error: unknown): string {
  if (APIResponseError.isAPIResponseError(error)) return `notion_${error.code}`;
  if (RequestTimeoutError.isRequestTimeoutError(error)) return "sdk_timeout";
  if (UnknownHTTPResponseError.isUnknownHTTPResponseError(error)) return "unclassified_http";
  return "unclassified";
}

const pendingWidgetsByAuthorization = new Map<AuthorizationPartition, Map<string, PendingWidget>>();
function rememberPendingWidget(partition: AuthorizationPartition, key: string, widget: PendingWidget): void {
  let pending = pendingWidgetsByAuthorization.get(partition);
  if (!pending) {
    pending = new Map();
    pendingWidgetsByAuthorization.set(partition, pending);
  }
  pending.set(key, widget);
}

function forgetPendingWidget(partition: AuthorizationPartition, key: string): void {
  const pending = pendingWidgetsByAuthorization.get(partition);
  if (!pending) return;
  pending.delete(key);
  if (pending.size === 0) pendingWidgetsByAuthorization.delete(partition);
}

function serializeDashboardWrite<T>(
  partition: AuthorizationPartition, viewId: string, run: () => Promise<T>
): Promise<T> {
  let writes = dashboardWrites.get(partition);
  if (!writes) {
    writes = new Map();
    dashboardWrites.set(partition, writes);
  }
  const queue = writes;
  const previous = queue.get(viewId) ?? Promise.resolve();
  const current = previous.then(run, run);
  const settled = current.then(() => {}, () => {});
  queue.set(viewId, settled);
  void settled.then(() => {
    // Only the current tail may remove its queue; never remove newer work.
    if (queue.get(viewId) !== settled) return;
    queue.delete(viewId);
    if (queue.size === 0 && dashboardWrites.get(partition) === queue) {
      dashboardWrites.delete(partition);
    }
  });
  return current;
}

function sameNotionId(a: unknown, b: unknown): boolean {
  return typeof a === "string" && typeof b === "string" &&
    a.replace(/-/g, "").toLowerCase() === b.replace(/-/g, "").toLowerCase();
}

function widgetVerificationPending(name: string): OpError {
  return {
    code: "dashboard_widget_verification_pending",
    message: `Widget "${name}" was acknowledged but has not completed native Dashboard verification.`,
    fix: "Reconcile the provider UUID, dashboard membership, and settings from durable receipts. Do not reissue CREATE.",
  };
}

function coordinationHold(result: WidgetCreateResult): OpError {
  const reason = result.kind === "hold" ? result.reason : "provider_outcome_unknown";
  return {
    code: reason === "fingerprint_conflict" ? "dashboard_widget_conflict" :
      reason === "json_checkpoint_not_confirmed" ? "dashboard_widget_checkpoint_pending" :
      "dashboard_widget_coordination_hold",
    message: `Dashboard creation held: ${reason}.`,
    fix: "Inspect the authenticated provider, trusted shared receipt and provider-side outcome before authorizing a new CREATE.",
  };
}

// Notion exposes dashboard rows as read-only layout metadata. Never guess
// row placement or create a duplicate after layout cannot be inspected.
function checkDashboardCapacity(
  dashboard: unknown,
  placement?: z.infer<typeof DASHBOARD_PLACEMENT>
): OpError | undefined {
  const view = dashboard as {
    type?: string;
    configuration?: { type?: string; rows?: Array<{ widgets?: unknown[] }> };
  };
  if (view.type !== "dashboard") return {
    code: "not_dashboard", message: "view_id does not identify a Dashboard view.",
    fix: "Pass the id of a view with type dashboard, not a page or table view.",
  };
  const rows = view.configuration?.rows;
  if (!Array.isArray(rows)) return {
    code: "dashboard_layout_unavailable",
    message: "Dashboard row layout could not be verified.",
    fix: "Retrieve the Dashboard with get_view(verbose:true) and check its configuration.rows.",
  };
  const total = rows.reduce((count, row) => count + (row.widgets?.length ?? 0), 0);
  if (total >= 12) return {
    code: "dashboard_full", message: "Dashboard already has 12 widgets.",
    fix: "Remove or reorganize widgets in Notion before adding another.",
  };
  if (placement?.type === "existing_row") {
    const row = rows[placement.row_index];
    if (!row) return {
      code: "invalid_dashboard_row", message: "Requested Dashboard row does not exist.",
      fix: `Choose an existing row index 0..${Math.max(0, rows.length - 1)} or new_row.`,
    };
    if ((row.widgets?.length ?? 0) >= 4) return {
      code: "dashboard_row_full", message: "Dashboard row already has 4 widgets.",
      fix: "Use placement.type=new_row, or another row with space.",
    };
  }
  if (placement?.type === "new_row" && placement.row_index !== undefined &&
    placement.row_index > rows.length) return {
    code: "invalid_dashboard_row", message: "New row index is beyond the Dashboard.",
    fix: `Choose an insertion index from 0..${rows.length}.`,
  };
  return undefined;
}

const CreateViewParams = z.object({
  data_source_id: notionId().optional(),
  database_id: notionId()
    .optional()
    .describe("Single-source databases are auto-resolved; multi-source require data_source_id."),
  view_id: notionId("view").optional().describe(
    "Target Dashboard view for a widget. Requires data_source_id; cannot combine with database_id or create_database."
  ),
  create_database: CREATE_DATABASE_TARGET_SCHEMA.optional().describe(
    "Create a linked database block on a page referencing data_source_id; cannot combine with database_id or view_id."
  ),
  position: VIEW_POSITION_SCHEMA.optional().describe(
    "View tab position inside an existing database (cannot combine with view_id or create_database)."
  ),
  placement: DASHBOARD_PLACEMENT.optional().describe(
    "Dashboard widget location: new_row (optional row_index) or existing_row (required row_index)."
  ),
  name: z.string().describe("View name."),
  type: z.enum(VIEW_TYPES).describe("View type."),
  where: WHERE_SCHEMA.optional().describe(
    "Typed filter DSL (same shape as query_database `where`). Mutually exclusive with `filter`."
  ),
  filter: z.unknown().optional().describe("Raw Notion view filter JSON. Mutually exclusive with `where`."),
  quick_filters: QUICK_FILTERS_SCHEMA.optional().describe("Pinned property conditions by property name or ID."),
  sorts: z.array(z.unknown()).optional(),
  configuration: VIEW_CONFIGURATION_SCHEMA.optional().describe(
    "Typed layout, grouping, or chart configuration matching `type` (required for calendar/board/timeline/chart/map)."
  ),
  verbose: VERBOSE,
});

register({
  name: "create_view",
  access: "write",
  domain: "views",
  description:
    "Create a database view, or add a filtered widget to an existing Dashboard with view_id, data_source_id and optional placement. Honors 4-per-row/12-total limits. create_database adds a block to a page and requires append_blocks permission; atomic batches are refused because the linked block cannot be rolled back. An uncertain response yields linked_database_outcome_unknown; do not repeat the write without native page-block reconciliation.",
  batchable: true,
  schema: CreateViewParams,
  example: {
    data_source_id: "<data-source-id>",
    name: "Open Tasks",
    type: "table",
    where: { Status: "Open" },
  },
  rollback: async (data) => {
    const id = (data as { id?: string } | null)?.id;
    if (!id) return;
    const notion = await getClient();
    try {
      await notion.views.delete({ view_id: id });
    } catch {
      /* ignore */
    }
  },
  handler: tryHandler(async ({
    data_source_id, database_id, view_id, create_database, position, placement,
    name, type, where, filter, quick_filters, sorts, configuration, verbose,
  }) => {
    if (REQUIRES_CONFIG[type] && configuration === undefined) {
      return { ok: false, error: {
        code: "missing_view_config",
        message: `A ${type} view requires \`configuration\`.`,
        fix: `Pass \`configuration\` with ${REQUIRES_CONFIG[type]}.`,
      } };
    }
    // Creating a linked view appends a block to a page. The views allowlist
    // alone must not grant page-content mutation rights.
    if (create_database && !isOperationAllowed("append_blocks")) return {
      ok: false, error: {
        code: "operation_not_allowed",
        message: "create_database on create_view adds a linked database block to a page and requires append_blocks permission.",
        fix: "Enable append_blocks as well as create_view, or create a view in an existing database.",
      },
    };
    if (create_database && (database_id || view_id || !data_source_id)) {
      return { ok: false, error: {
        code: "invalid_linked_database_target",
        message: "create_database requires data_source_id and cannot combine with database_id or view_id.",
        fix: "Pass { data_source_id, create_database: { parent: { type: 'page_id', page_id } }, name, type }.",
      } };
    }
    if (position && (view_id || create_database)) {
      return { ok: false, error: {
        code: "invalid_view_position",
        message: "Top-level view `position` only applies when adding a view to an existing database (not with view_id or create_database).",
        fix: "Remove `position`, or use create_database.position ({ type: 'after_block', block_id }) for page placement of a linked database.",
      } };
    }
    if (configuration !== undefined && configuration.type !== undefined && configuration.type !== type) {
      return { ok: false, error: {
        code: "configuration_type_mismatch",
        message: `View type is "${type}", but configuration.type is "${configuration.type}".`,
        fix: `Set configuration.type to "${type}" or match the view type.`,
      } };
    }
    if (view_id && (database_id || !data_source_id || type === "dashboard")) {
      return { ok: false, error: {
        code: "invalid_dashboard_target",
        message: "A Dashboard widget needs view_id and data_source_id, no database_id, and cannot itself be a dashboard.",
        fix: "Use {view_id, data_source_id, name, type:'table'|'list'|...} without database_id.",
      } };
    }
    if (placement && !view_id) return { ok: false, error: {
      code: "placement_without_dashboard", message: "placement requires view_id.",
      fix: "Supply the Dashboard view_id or remove placement.",
    } };
    const conflict = viewFilterConflict(where, filter);
    if (conflict) return { ok: false, error: conflict };
    const notion = await getClient();
    const partition = clientAuthorizationPartition(notion);
    const run = async (): Promise<OperationResult<unknown>> => {
    if (view_id) {
      // Raw create_view must never bypass a pending ensure_dashboard_widget or
      // another raw Dashboard creation in the same authorization partition.
      const previous = pendingWidgetsByAuthorization.get(partition);
      const unresolved = [...(previous?.keys() ?? [])].some((key) => {
        const [dashboardId, widgetName] = JSON.parse(key);
        return dashboardId === view_id && widgetName === name;
      });
      if (unresolved) return { ok: false, error: {
        code: "dashboard_widget_verification_pending",
        message: `Widget "${name}" has an unresolved creation on this Dashboard.`,
        fix: "Reconcile native membership via ensure_dashboard_widget before creating again.",
      } };
      const dashboard = await notion.views.retrieve({ view_id });
      const error = checkDashboardCapacity(dashboard, placement);
      if (error) return { ok: false, error };
    }
    const resolved = (view_id || create_database)
      ? { data_source_id }
      : await resolveViewTarget(notion, database_id, data_source_id);
    if (resolved.error) return { ok: false, error: resolved.error };
    if (!resolved.data_source_id) return { ok: false, error: {
      code: "missing_target", message: "The view's data source could not be resolved.",
      fix: "Supply a valid data_source_id.",
    } };
    // Ordinary views and Dashboard widgets use the declared property type.
    const propertyResult = where !== undefined
      ? await resolveViewFilterProperties(notion, resolved.data_source_id)
      : { ok: true as const, properties: {} as ViewFilterProperties };
    if (!propertyResult.ok) return { ok: false, error: propertyResult.error };
    const compiled = compileViewFilter(where, filter, propertyResult.properties);
    if (!compiled.ok) return { ok: false, error: compiled.error };
    const body = {
      data_source_id: resolved.data_source_id,
      ...(create_database
        ? { create_database }
        : view_id
          ? { view_id }
          : { database_id: resolved.database_id }),
      ...(position ? { position } : {}),
      ...(view_id && placement ? { placement } : {}),
      name,
      type,
      ...(compiled.filter !== undefined ? { filter: compiled.filter } : {}),
      ...(quick_filters !== undefined ? { quick_filters } : {}),
      ...(sorts !== undefined ? { sorts } : {}),
      ...(configuration !== undefined ? { configuration } : {}),
    };
    // Retain the incumbent JSON journal and pre-send phase; the operator-owned
    // SQLite ledger is an ADDITIONAL fail-closed native CREATE permission.
    const pendingKey = view_id
      ? JSON.stringify([view_id, name, resolved.data_source_id])
      : null;
    let view: Awaited<ReturnType<typeof notion.views.create>>;
    let coordinationVerified = false;
    let protectedDashboardPhase: number | null = null;
    try {
      if (pendingKey) {
        let guardedResult: Awaited<ReturnType<typeof notion.views.create>> | undefined;
        const coordination = await guardedDashboardWidgetCreate({
          client: notion,
          ledger: getProtectedDashboardWidgetLedger(view_id),
          intent: body,
          create: async (boundClient, immutableIntent) => {
            rememberPendingWidget(partition, pendingKey, { kind: "unknown" });
            protectedDashboardPhase = await beginProtectedMutationPhase("dashboard.widget_create", { block_id: view_id });
            guardedResult = await boundClient.views.create(asSdk<CreateViewBody>(immutableIntent));
            if (protectedDashboardPhase !== null && (!guardedResult || typeof guardedResult.id !== "string" ||
                !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(guardedResult.id)))
              throw new Error("Dashboard widget CREATE returned no attributable native UUID");
            return guardedResult.id;
          },
          onProviderAck: async (providerId) => {
            if (protectedDashboardPhase !== null)
              await acknowledgeProtectedDashboardMutationPhase(protectedDashboardPhase, providerId);
          },
      verify: async (boundClient, providerId, intent) => {
        const [child, parent] = await Promise.all([
          boundClient.views.retrieve({ view_id: providerId }),
          boundClient.views.retrieve({ view_id: view_id! }),
        ]);
        const saved = child as {
          id?: string; name?: string; type?: string; data_source_id?: string;
          dashboard_view_id?: string; filter?: unknown; quick_filters?: unknown;
          sorts?: unknown; configuration?: unknown;
        };
        const layout = parent as { configuration?: {
          rows?: Array<{ widgets?: Array<{ view_id?: string }> }>
        } };
        if (!sameNotionId(saved.id, providerId) || saved.name !== name ||
            saved.type !== type || !sameNotionId(saved.data_source_id, resolved.data_source_id) ||
            !sameNotionId(saved.dashboard_view_id, view_id) ||
            !layout.configuration?.rows?.some(r => r.widgets?.some(w => sameNotionId(w.view_id, providerId))))
          return false;
        const needsSchema = intent.filter !== undefined || intent.quick_filters !== undefined ||
          intent.sorts !== undefined || intent.configuration !== undefined;
        const properties = needsSchema
          ? await resolveViewFilterProperties(boundClient, resolved.data_source_id!)
          : { ok: true as const, properties: {} as ViewFilterProperties };
        if (!properties.ok) return false;
        const aliases = buildPropertyAliasMap(properties.properties);
        if (aliases.ambiguous.length > 0) return false;
        return canonicalViewFilter(saved.filter, aliases.aliases) === canonicalViewFilter(intent.filter, aliases.aliases) &&
          canonicalQuickFilters(saved.quick_filters, aliases.aliases) === canonicalQuickFilters(intent.quick_filters, aliases.aliases) &&
          (intent.sorts === undefined ||
            canonicalViewSorts(saved.sorts, aliases.aliases) === canonicalViewSorts(intent.sorts, aliases.aliases)) &&
          (intent.configuration === undefined ||
            viewConfigurationMatches(saved.configuration, intent.configuration, aliases.aliases));
      },
        });
        if (coordination.kind !== "verified" || !guardedResult) {
          if ("providerId" in coordination && typeof coordination.providerId === "string")
            rememberPendingWidget(partition, pendingKey, { kind: "known", id: coordination.providerId });
          return { ok: false, error: coordination.kind === "verification_pending"
            ? widgetVerificationPending(name) : coordinationHold(coordination) };
        }
        // Keep the exact provider ID in memory before the final fsynced
        // checkpoint. A failed JSON settle must remain a known-ID HOLD.
        rememberPendingWidget(partition, pendingKey, { kind: "known", id: coordination.providerId });
        if (protectedDashboardPhase !== null)
          await settleProtectedMutationPhase(protectedDashboardPhase, { block_id: coordination.providerId });
        view = guardedResult;
        coordinationVerified = true;
      } else {
        view = await notion.views.create(asSdk<CreateViewBody>(body));
      }
    } catch (error) {
      if (pendingKey) {
        if (definitelyRejectedViewMutation(error)) {
          forgetPendingWidget(partition, pendingKey);
          throw error;
        }
        return { ok: false, error: {
          code: "dashboard_widget_verification_pending",
          message: `Widget "${name}" may have been created, but its mutation response is unknown.`,
          fix: `Reconcile native membership and settings before another create (failure: ${safeViewMutationFailure(error)}).`,
        } };
      }
      if (!create_database) throw error;
      // A definite 4xx rejection is not an ambiguous commit. Preserve the
      // native error; network loss and 5xx may happen after page mutation.
      const status = (error as { status?: unknown } | null)?.status;
      if (error instanceof APIResponseError && typeof status === "number" &&
          status >= 400 && status < 500 && status !== 408 && status !== 409) throw error;
      const parentPage = create_database.parent.page_id;
      return { ok: false, error: {
        code: "linked_database_outcome_unknown",
        message: `Linked database creation on page ${parentPage} for data source ${resolved.data_source_id} has an unverified outcome. The page block and view may already exist.`,
        fix: `Do not retry or reissue create_view. Read the child blocks of page ${parentPage} and reconcile linked databases against data source ${resolved.data_source_id}; if identity cannot be proved, keep this operation on HOLD for manual reconciliation. No rollback is claimed.`,
      } };
    }
    if (create_database && (typeof view?.id !== "string" || !view.id.trim())) {
      return { ok: false, error: {
        code: "linked_database_outcome_unknown",
        message: `Linked database creation on page ${create_database.parent.page_id} for data source ${resolved.data_source_id} returned no verifiable view identity. The page block may already exist.`,
        fix: `Do not retry or reissue create_view. Inspect page ${create_database.parent.page_id} for linked database blocks; reconcile the existing view and data source before considering another write.`,
      } };
    }
    if (pendingKey) {
      if (!view || typeof view.id !== "string" || !view.id.trim()) {
        return { ok: false, error: {
          code: "dashboard_widget_verification_pending",
          message: "The Dashboard create response lacked a usable widget ID.",
          fix: "Reconcile native Dashboard membership before another create.",
        } };
      }
      // A returned ID is not proof that the Dashboard reflects the intended
      // widget. Keep the exact-ID hold until ensure verifies native membership.
      if (coordinationVerified) forgetPendingWidget(partition, pendingKey);
      else rememberPendingWidget(partition, pendingKey, { kind: "known", id: view.id });
    }
    return { ok: true, data: slimView(view, verbose ?? false) };
    };
    return view_id ? serializeDashboardWrite(partition, view_id, run) : run();
  }),
});

// ──────────────────────────────────────────────────────────────────────────
// ensure_dashboard_widget
// ──────────────────────────────────────────────────────────────────────────

// A single-widget reconciler. Compare actual dashboard membership, source,
// type and filter before creating. Same-name mismatches are an explicit HOLD.
const EnsureDashboardWidgetParams = CreateViewParams.pick({
  view_id: true, data_source_id: true, placement: true,
  name: true, type: true, where: true, filter: true, quick_filters: true,
  sorts: true, configuration: true, verbose: true,
}).extend({
  view_id: notionId("view"),
  data_source_id: notionId(),
  dry_run: z.boolean().optional().describe("Report create/existing without writing."),
});

register({
  name: "ensure_dashboard_widget",
  access: "write",
  domain: "views",
  description: "Idempotently reconcile one named Dashboard widget by membership, data source, type and filter. A mismatched same-name widget is a conflict, not a duplicate opportunity.",
  batchable: true,
  schema: EnsureDashboardWidgetParams,
  example: {
    view_id: "<dashboard-view-id>", data_source_id: "<data-source-id>",
    name: "Open Tasks", type: "table", where: { Status: "Open" },
    dry_run: true,
  },
  // No atomic rollback: ensure may reuse an existing widget. Deleting it on
  // failure of another batch item would be destructive.
  handler: tryHandler(async ({
    view_id, data_source_id, placement, name, type, where, filter, quick_filters,
    sorts, configuration, verbose, dry_run,
  }): Promise<OperationResult<unknown>> => {
    if (type === "dashboard") return { ok: false, error: {
      code: "nested_dashboard_not_supported",
      message: "A Dashboard widget cannot itself be another Dashboard.",
      fix: "Choose a table, list, chart, board or another widget view type.",
    } };
    if (REQUIRES_CONFIG[type] && configuration === undefined) return { ok: false, error: {
      code: "missing_view_config", message: `A ${type} widget needs configuration.`,
      fix: `Pass configuration with ${REQUIRES_CONFIG[type]}.`,
    } };
    if (configuration !== undefined && configuration.type !== undefined && configuration.type !== type) return { ok: false, error: {
      code: "configuration_type_mismatch",
      message: `Widget type is "${type}", but configuration.type is "${configuration.type}".`,
      fix: `Set configuration.type to "${type}" or match the widget view type.`,
    } };
    const conflict = viewFilterConflict(where, filter);
    if (conflict) return { ok: false, error: conflict };
    // Capture the same client used for authorization and all queued SDK calls.
    const notion = await getClient();
    const partition = clientAuthorizationPartition(notion);
    const run = async (): Promise<OperationResult<unknown>> => {
    const dashboard = await notion.views.retrieve({ view_id });
    const target = dashboard as {
      type?: string; configuration?: { rows?: Array<{widgets?: Array<{view_id?: string}>}> };
    };
    if (target.type !== "dashboard" || !Array.isArray(target.configuration?.rows)) {
      return { ok: false, error: checkDashboardCapacity(dashboard) ?? {
        code: "dashboard_layout_unavailable", message: "Dashboard layout not available.",
        fix: "Inspect get_view(verbose:true).",
      } };
    }
    const ids = target.configuration.rows.flatMap((row) => row.widgets ?? [])
      .map((widget) => widget.view_id).filter((id): id is string => Boolean(id));
    const existingViews = await mapWithConcurrency(ids, HYDRATE_CONCURRENCY, async (id) =>
      notion.views.retrieve({ view_id: id })
    );
    const fullViews = existingViews as Array<{
      id: string; name?: string; type?: string; data_source_id?: string;
      filter?: unknown; quick_filters?: unknown; sorts?: unknown; configuration?: unknown; dashboard_view_id?: string;
    }>;
    const sameName = fullViews.filter((item) => item.name === name);
    const conflictError: OpError = {
      code: "dashboard_widget_conflict",
      message: `Widget "${name}" exists with different source, type, filter, sorts or configuration (or is duplicated).`,
      fix: "Inspect the existing widget and reconcile the intended source, filter, sorts or configuration before creating.",
    };
    // Reject objective source/type conflicts and duplicates *before* asking
    // for a schema. Never interpret a foreign source's filter with ours.
    if (sameName.length > 1 ||
      (sameName.length === 1 && (
        sameName[0].type !== type || sameName[0].data_source_id !== data_source_id
      ))) return { ok: false, error: conflictError };

    const pendingDashboardWidgetIds = pendingWidgetsByAuthorization.get(partition);
    const pendingKey = JSON.stringify([view_id, name, data_source_id]);
    // Same-name uniqueness is dashboard-wide within one authorization scope.
    // A hidden create for another source must not expose its ID or permit a
    // duplicate widget while membership readback is still uncertain.
    const otherSourcePending = [...(pendingDashboardWidgetIds?.keys() ?? [])].some((key) => {
      const [dashboardId, widgetName, sourceId] = JSON.parse(key);
      return dashboardId === view_id && widgetName === name && sourceId !== data_source_id;
    });
    if (otherSourcePending) return { ok: false, error: {
      code: "dashboard_widget_verification_pending",
      message: "A same-name widget creation for another data source is not yet verified.",
      fix: "Reconcile the earlier creation before creating another same-name widget.",
    } };
    const pendingWidget = pendingDashboardWidgetIds?.get(pendingKey);
    const pendingError: OpError | undefined = pendingWidget ? {
      code: "dashboard_widget_verification_pending",
      message: pendingWidget.kind === "known"
        ? `Widget "${name}" was created as ${pendingWidget.id}, but its identity, membership or saved settings are not yet verifiable.`
        : `Widget "${name}" may have been created, but its response was lost before its ID could be verified.`,
      fix: "Reconcile native Dashboard membership and saved settings before attempting another creation.",
    } : undefined;
    // Preserve an unknown-ID hold while native membership is absent. If an
    // exact-ID hold exists, a different matching widget must not clear it.
    if (pendingError && (sameName.length === 0 ||
        (pendingWidget?.kind === "known" && sameName[0].id !== pendingWidget.id)))
      return { ok: false, error: pendingError };

    const needsPropertyMapping = sameName.length === 1 &&
      (filter != null || quick_filters != null || sameName[0].filter != null ||
       sameName[0].quick_filters != null || sorts !== undefined || configuration !== undefined);
    const propertyResult = (where !== undefined || needsPropertyMapping)
      ? await resolveViewFilterProperties(notion, data_source_id)
      : { ok: true as const, properties: {} as ViewFilterProperties };
    if (!propertyResult.ok) return { ok: false, error: pendingError ?? propertyResult.error };
    const properties = propertyResult.properties;
    const compiled = compileViewFilter(where, filter, properties);
    if (!compiled.ok) return { ok: false, error: compiled.error };
    const mapping = buildPropertyAliasMap(properties);
    // Alias uniqueness is needed to compare a saved widget, not to create a
    // new one. A source may legitimately have a property named another ID.
    if (sameName.length === 1 && mapping.ambiguous.length > 0) return { ok: false, error: {
      code: "dashboard_widget_property_alias_ambiguous",
      message: `Ambiguous data source property aliases: ${mapping.ambiguous.join(", ")}.`,
      fix: "Inspect the source property names and IDs before reconciling the widget.",
    } };
    const driftFields = (item: (typeof fullViews)[number], aliases = mapping.aliases): string[] => {
      const drifted: string[] = [];
      if (canonicalViewFilter(item.filter, aliases) !== canonicalViewFilter(compiled.filter, aliases)) drifted.push("filter");
      if (canonicalQuickFilters(item.quick_filters, aliases) !== canonicalQuickFilters(quick_filters, aliases)) drifted.push("quick_filters");
      if (sorts !== undefined && canonicalViewSorts(item.sorts, aliases) !== canonicalViewSorts(sorts, aliases)) drifted.push("sorts");
      if (configuration !== undefined && !viewConfigurationMatches(item.configuration, configuration, aliases)) drifted.push("configuration");
      return drifted;
    };
    const matches = sameName.filter((item) =>
      item.type === type && item.data_source_id === data_source_id &&
      driftFields(item).length === 0
    );
    if (sameName.length === 1 && matches.length === 0) {
      const drifted = driftFields(sameName[0]);
      return { ok: false, error: {
        ...conflictError,
        message: `Widget "${name}" exists with drifted ${drifted.join(", ")}.`,
      } };
    }
    if (matches.length === 1) {
      forgetPendingWidget(partition, pendingKey);
      return {
        ok: true, data: { action: "existing", widget: slimView(matches[0], verbose ?? false), verified: true },
      };
    }
    const capacityError = checkDashboardCapacity(dashboard, placement);
    if (capacityError) return { ok: false, error: capacityError };
    if (dry_run) return { ok: true, data: {
      action: "would_create", dashboard_view_id: view_id,
      data_source_id, name, type, placement: placement ?? { type: "new_row" },
    } };
    let created: Awaited<ReturnType<typeof notion.views.create>>;
    let coordinationVerified = false;
    let protectedDashboardPhase: number | null = null;
    try {
      let guardedResult: Awaited<ReturnType<typeof notion.views.create>> | undefined;
      const intent = {
        view_id, data_source_id, name, type,
        ...(placement ? { placement } : {}),
        ...(compiled.filter !== undefined ? { filter: compiled.filter } : {}),
        ...(quick_filters !== undefined ? { quick_filters } : {}),
        ...(sorts !== undefined ? { sorts } : {}),
        ...(configuration !== undefined ? { configuration } : {}),
      };
      const coordination = await guardedDashboardWidgetCreate({
        client: notion,
        ledger: getProtectedDashboardWidgetLedger(view_id),
        intent,
        create: async (boundClient, immutableIntent) => {
          rememberPendingWidget(partition, pendingKey, { kind: "unknown" });
          protectedDashboardPhase = await beginProtectedMutationPhase("dashboard.widget_create", { block_id: view_id });
          guardedResult = await boundClient.views.create(asSdk<CreateViewBody>(immutableIntent));
          if (protectedDashboardPhase !== null && (!guardedResult || typeof guardedResult.id !== "string" ||
              !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(guardedResult.id)))
            throw new Error("Dashboard widget CREATE response has no attributable native UUID");
          return guardedResult.id;
        },
        onProviderAck: async (providerId) => {
          if (protectedDashboardPhase !== null)
            await acknowledgeProtectedDashboardMutationPhase(protectedDashboardPhase, providerId);
        },
      verify: async (boundClient, providerId) => {
        const [child, parent] = await Promise.all([
          boundClient.views.retrieve({ view_id: providerId }),
          boundClient.views.retrieve({ view_id }),
        ]);
        const saved = child as (typeof fullViews)[number];
        const layout = parent as { configuration?: {
          rows?: Array<{ widgets?: Array<{view_id?: string}> }>
        } };
        let readbackMapping = mapping;
        let schemaVerified = true;
        if (Object.keys(properties).length === 0 &&
            (compiled.filter != null || saved.filter != null ||
             sorts !== undefined || configuration !== undefined)) {
          const readbackProperties = await resolveViewFilterProperties(boundClient, data_source_id);
          schemaVerified = readbackProperties.ok;
          if (readbackProperties.ok)
            readbackMapping = buildPropertyAliasMap(readbackProperties.properties);
        }
        return schemaVerified && readbackMapping.ambiguous.length === 0 &&
          sameNotionId(saved.id, providerId) && saved.name === name && saved.type === type &&
          sameNotionId(saved.data_source_id, data_source_id) &&
          sameNotionId(saved.dashboard_view_id, view_id) &&
          Boolean(layout.configuration?.rows?.some(r =>
            r.widgets?.some(w => sameNotionId(w.view_id, providerId)))) &&
          driftFields(saved, readbackMapping.aliases).length === 0;
      },
      });
      if (coordination.kind !== "verified" || !guardedResult) {
        if ("providerId" in coordination && typeof coordination.providerId === "string")
          rememberPendingWidget(partition, pendingKey, { kind: "known", id: coordination.providerId });
        return { ok: false, error: coordination.kind === "verification_pending"
          ? widgetVerificationPending(name) : coordinationHold(coordination) };
      }
      rememberPendingWidget(partition, pendingKey, { kind: "known", id: coordination.providerId });
      if (protectedDashboardPhase !== null)
        await settleProtectedMutationPhase(protectedDashboardPhase, { block_id: coordination.providerId });
      created = guardedResult;
      coordinationVerified = true;
    } catch (error) {
      if (definitelyRejectedViewMutation(error)) {
        forgetPendingWidget(partition, pendingKey);
        throw error;
      }
      return { ok: false, error: {
        code: "dashboard_widget_verification_pending",
        message: `Widget "${name}" may have been created, but its mutation response is unknown.`,
        fix: `Reconcile native membership and settings before another create (failure: ${safeViewMutationFailure(error)}).`,
      } };
    }
    if (!created || typeof created.id !== "string" || !created.id.trim()) {
      return { ok: false, error: {
        code: "dashboard_widget_verification_pending",
        message: "The Dashboard create response lacked a usable widget ID.",
        fix: "Reconcile native Dashboard membership before another create.",
      } };
    }
    // The operator-approved guarded adapter already performs native readback.
    // An unverified or unknown outcome stays fenced by both receipt layers.
    const verified = coordinationVerified;
    if (verified) forgetPendingWidget(partition, pendingKey);
    else rememberPendingWidget(partition, pendingKey, { kind: "known", id: created.id });
    return { ok: true, data: {
      action: "created", widget: slimView(created, verbose ?? false), verified,
      ...(verified ? {} : { verification_required: true }),
    } };
    };
    return serializeDashboardWrite(partition, view_id, run);
  }),
});

// ──────────────────────────────────────────────────────────────────────────
// update_view
// ──────────────────────────────────────────────────────────────────────────

const UpdateViewParams = z.object({
  view_id: notionId("view"),
  name: z.string().optional(),
  where: WHERE_SCHEMA.optional().describe(
    "Replace the view filter (typed DSL). Mutually exclusive with `filter`."
  ),
  filter: z.unknown().optional().describe("Replace the view filter (raw JSON). Mutually exclusive with `where`."),
  quick_filters: QUICK_FILTER_PATCH_SCHEMA.optional().describe("Patch pinned quick filter keys; null removes one key."),
  sorts: z.array(z.unknown()).optional(),
  configuration: VIEW_CONFIGURATION_SCHEMA.optional().describe(
    "Typed view configuration replacement (table/board/calendar/timeline/gallery/list/map/form/chart)."
  ),
  clear: z
    .array(z.enum(["filter", "quick_filters", "sorts", "configuration"]))
    .optional()
    .describe("Fields to clear (set to null)."),
  verbose: VERBOSE,
});

register({
  name: "update_view",
  access: "write",
  domain: "views",
  description:
    "Update a view's name, filter, pinned quick-filter patch, sorts or configuration; clear may remove all quick_filters.",
  batchable: true,
  schema: UpdateViewParams,
  example: { view_id: "<view-id>", name: "Renamed" },
  handler: tryHandler(async ({ view_id, name, where, filter, quick_filters, sorts, configuration, clear, verbose }) => {
    const compiled = compileViewFilter(where, filter);
    if (!compiled.ok) return { ok: false, error: compiled.error };
    const toClear = new Set(clear ?? []);
    if (quick_filters !== undefined && toClear.has("quick_filters")) return { ok: false, error: {
      code: "quick_filter_conflict",
      message: "Cannot patch and clear quick_filters in one request.",
      fix: "Provide quick_filters or clear:['quick_filters'], not both.",
    } };
    if (configuration !== undefined && toClear.has("configuration")) {
      return { ok: false, error: {
        code: "configuration_clear_conflict",
        message: "Cannot replace and clear view configuration in the same request.",
        fix: "Pass configuration to replace it, or clear:['configuration'] to remove it, not both.",
      } };
    }
    const body: Record<string, unknown> = { view_id };
    if (name !== undefined) body.name = name;
    if (compiled.filter !== undefined) body.filter = compiled.filter;
    if (quick_filters !== undefined) body.quick_filters = quick_filters;
    if (sorts !== undefined) body.sorts = sorts;
    if (configuration !== undefined) body.configuration = configuration;
    if (toClear.has("filter")) body.filter = null;
    if (toClear.has("quick_filters")) body.quick_filters = null;
    if (toClear.has("sorts")) body.sorts = null;
    if (toClear.has("configuration")) body.configuration = null;
    const notion = await getClient();
    // A valid typed configuration is not necessarily valid for the target
    // view. Fail closed before sending a mutation if the existing type cannot
    // be retrieved or does not match. Clearing a configuration has no new
    // type to validate, and should not require an extra read.
    if (configuration !== undefined && !toClear.has("configuration")) {
      // Let the operation error handler preserve genuine Notion retrieve
      // failures (object_not_found, restricted_resource, rate_limited, etc.).
      // A successful response without a usable type is handled separately.
      let existing: Awaited<ReturnType<typeof notion.views.retrieve>> | undefined;
      try {
        existing = await notion.views.retrieve({ view_id });
      } catch (error) {
        // Preserve typed provider failures; an indeterminate read must not
        // authorize a configuration write with an invented view type.
        if (error instanceof APIResponseError) throw error;
        return { ok: false, error: {
          code: "view_type_unverified",
          message: "Existing view type could not be read reliably.",
          fix: "Inspect get_view(verbose:true) before updating configuration.",
        } };
      }
      const targetType: unknown = (existing as { type?: unknown } | null | undefined)?.type;
      if (typeof targetType !== "string" || targetType.trim().length === 0) {
        return { ok: false, error: {
          code: "view_type_unverified",
          message: "The retrieved view has no usable type for configuration replacement.",
          fix: "Inspect get_view(verbose:true) before updating configuration.",
        } };
      }
      if (configuration.type !== undefined && targetType !== configuration.type) {
        return { ok: false, error: {
          code: "configuration_type_mismatch",
          message: `Existing view type is "${targetType}", but configuration.type is "${configuration.type}".`,
          fix: `Use a ${targetType} configuration, or select a view of type ${configuration.type}.`,
        } };
      }
      // The pinned SDK UpdateViewRequest expects a discriminated ViewConfigRequest.
      // Infer the missing discriminator from the retrieved view, not input data,
      // then validate with the typed branch (never the opaque union).
      const typed = TYPED_VIEW_CONFIGURATION_SCHEMA.safeParse({
        ...configuration, type: targetType,
      });
      if (!typed.success) {
        return { ok: false, error: {
          code: "invalid_view_configuration",
          message: "Configuration does not satisfy the typed schema for the retrieved view.",
          fix: "Supply a valid " + targetType + " configuration; inspect notion_describe and get_view(verbose:true).",
        } };
      }
      body.configuration = typed.data;
    }
    const view = await notion.views.update(asSdk<UpdateViewBody>(body));
    return { ok: true, data: slimView(view, verbose ?? false) };
  }),
});

// ──────────────────────────────────────────────────────────────────────────
// delete_view
// ──────────────────────────────────────────────────────────────────────────

const DeleteViewParams = z.object({ view_id: notionId("view") });

register({
  name: "delete_view",
  access: "write",
  domain: "views",
  destructive: true,
  description:
    "Delete a database view. Irreversible. Honors NOTION_READ_ONLY and the operation allow/block lists.",
  batchable: true,
  schema: DeleteViewParams,
  example: { view_id: "<view-id>" },
  handler: tryHandler(async ({ view_id }) => {
    const notion = await getClient();
    const result = await notion.views.delete({ view_id });
    const r = result as { id?: string; deleted?: boolean };
    return { ok: true, data: { id: r.id ?? view_id, deleted: r.deleted ?? true } };
  }),
});
