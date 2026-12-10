import { types } from "node:util";
import { createHash } from "node:crypto";
import { WHERE_SCHEMA } from "../schema/filter-dsl.js";
import { fingerprintWidgetIntent } from "../coordination/widget-identity.js";
import { VIEW_TYPES, VIEW_CONFIGURATION_SCHEMA } from "../schema/view-config.js";
import { stableStringify } from "../utils/stable-json.js";

// Resolved CREATE intent only. Typed `where` and composite operation planning
// require a separate worker-owned raw-to-resolved request contract.
export const MAX_MUTATION_FRAME_BYTES = 8 * 1024;
export const MUTATION_OPERATION = "dashboard.widget_create" as const;
export type WidgetPlacement = Readonly<{ type: "new_row"; row_index?: number } | { type: "existing_row"; row_index: number }>;
export type WidgetIntent = Readonly<{
  view_id: string; data_source_id: string; name: string; type: Exclude<(typeof VIEW_TYPES)[number], "dashboard">;
  placement?: WidgetPlacement; filter?: unknown; sorts?: unknown[];
  quick_filters?: Record<string, unknown>; configuration?: Record<string, unknown>;
}>;
export type MutationRequest = Readonly<{
  version: 1; operation: typeof MUTATION_OPERATION; payload: WidgetIntent;
  idempotency_key: string; correlation_id: string;
}>;
export function canonicalId(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value)) return;
  const id = value.replace(/-/g, "").toLowerCase();
  return /^0{32}$/.test(id) ? undefined : id;
}
function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !types.isProxy(v) && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const baseFields = ["view_id", "data_source_id", "name", "type"];
const optionalFields = ["placement", "filter", "sorts", "quick_filters", "configuration"];
const needsConfig = new Set(["calendar", "timeline", "board", "chart", "map"]);
function placementValid(v: unknown): v is WidgetPlacement {
  if (!record(v) || Object.keys(v).some(k => k !== "type" && k !== "row_index")) return false;
  const row = v.row_index;
  const validRow = typeof row === "number" && Number.isSafeInteger(row) && row >= 0;
  return v.type === "new_row" ? (!Object.hasOwn(v,"row_index") || validRow) : v.type === "existing_row" && validRow;
}
function filterValid(v: unknown, depth = 0): boolean {
  if (v === null && depth === 0) return true;
  if (depth > 16 || !record(v)) return false;
  const keys = Object.keys(v);
  if (keys.length === 1 && (keys[0] === "and" || keys[0] === "or")) {
    const group = v[keys[0]]; return Array.isArray(group) && group.length > 0 && group.length <= 100 && group.every(x => filterValid(x, depth + 1));
  }
  // The provider's predicate vocabulary is preserved, not inferred. Reject
  // empty conditions and ambiguous mixed compound/property envelopes.
  if (keys.some(k => k === "and" || k === "or") || keys.length !== 2) return false;
  const selector = typeof v.property === "string" && !!v.property.trim() ? "property" :
    (v.timestamp === "created_time" || v.timestamp === "last_edited_time") ? "timestamp" : undefined;
  if (!selector) return false;
  const conditionKey = keys.find(k => k !== selector)!;
  return (selector !== "timestamp" || conditionKey === v.timestamp) && record(v[conditionKey]) && Object.keys(v[conditionKey] as object).length > 0;
}
function freeze<T>(v: T): T {
  if (v && typeof v === "object") { for (const child of Object.values(v)) freeze(child); Object.freeze(v); }
  return v;
}
export function canonicalGatewayWidgetIntent(operation: unknown, value: unknown): WidgetIntent | undefined {
  try {
    if (operation !== "create_view" && operation !== "ensure_dashboard_widget" || !record(value)) return;
    const allowed = new Set([...baseFields, ...optionalFields, "verbose", ...(operation === "ensure_dashboard_widget" ? ["dry_run"] : [])]);
    const fields: Record<string, unknown> = Object.create(null);
    for (const field of Reflect.ownKeys(value)) {
      if (typeof field !== "string" || !allowed.has(field)) return;
      const d = Object.getOwnPropertyDescriptor(value, field);
      if (!d || !("value" in d) || !d.enumerable) return;
      fields[field] = d.value;
    }
    if (Object.hasOwn(fields, "verbose") && fields.verbose !== false || Object.hasOwn(fields, "dry_run") && fields.dry_run !== false) return;
    const view_id = canonicalId(fields.view_id), data_source_id = canonicalId(fields.data_source_id), name = fields.name, type = fields.type;
    if (!view_id || !data_source_id || typeof name !== "string" || !name.trim() || name.length > 256 || /\p{C}/u.test(name) ||
        typeof type !== "string" || type === "dashboard" || !(VIEW_TYPES as readonly string[]).includes(type)) return;
    const intent: Record<string, unknown> = { view_id, data_source_id, name, type };
    for (const field of optionalFields) if (Object.hasOwn(fields, field)) intent[field] = fields[field];
    // Validate bounded plain JSON via the existing canonicalizer before
    // inspecting nested fields. Never invoke input accessors or proxies.
    fingerprintWidgetIntent(intent);
    const copy = structuredClone(intent);
    if (Object.hasOwn(copy,"placement") && !placementValid(copy.placement)) return;
    if (Object.hasOwn(copy,"filter") && !filterValid(copy.filter)) return;
    if (Object.hasOwn(copy,"sorts") && (!Array.isArray(copy.sorts) || copy.sorts.some(s => !record(s) || Object.keys(s).length !== 2 ||
      (s.direction !== "ascending" && s.direction !== "descending") || !(typeof s.property === "string" && !!s.property.trim() || s.timestamp === "created_time" || s.timestamp === "last_edited_time")))) return;
    if (Object.hasOwn(copy,"quick_filters") && (!record(copy.quick_filters) || Object.values(copy.quick_filters).some(x => !record(x) || !Object.keys(x).length))) return;
    if (needsConfig.has(type) && !Object.hasOwn(copy,"configuration")) return;
    if (Object.hasOwn(copy,"configuration")) {
      const c = copy.configuration;
      if (!record(c) || !Object.keys(c).length || (Object.hasOwn(c,"type") && c.type !== type)) return;
      const parsed = VIEW_CONFIGURATION_SCHEMA.safeParse(c);
      if (!parsed.success || stableStringify(parsed.data) !== stableStringify(c)) return;
    }
    return freeze(copy) as WidgetIntent;
  } catch { return; }
}
export function parseMutationFrame(frame: Uint8Array): MutationRequest | undefined {
  try {
    if (!(frame instanceof Uint8Array) || !frame.byteLength || frame.byteLength > MAX_MUTATION_FRAME_BYTES) return;
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(frame);
    const raw: unknown = JSON.parse(text);
    if (JSON.stringify(raw) !== text || !exactKeys(raw, ["version", "operation", "payload", "idempotency_key", "correlation_id"]) ||
        raw.version !== 1 || raw.operation !== MUTATION_OPERATION || !record(raw.payload) || Object.keys(raw.payload).some(k => !baseFields.includes(k) && !optionalFields.includes(k))) return;
    const payload = canonicalGatewayWidgetIntent("create_view", raw.payload), correlation_id = canonicalId(raw.correlation_id);
    if (!payload || !correlation_id) return;
    const { fingerprint } = fingerprintWidgetIntent(payload);
    if (raw.idempotency_key !== fingerprint.sha256) return;
    return Object.freeze({ version: 1, operation: MUTATION_OPERATION, payload, idempotency_key: fingerprint.sha256, correlation_id });
  } catch { return; }
}
export function minimalGatewayWidgetIntent(operation: unknown, value: unknown, key: unknown): WidgetIntent | undefined {
  const intent = canonicalGatewayWidgetIntent(operation, value);
  return intent && key === fingerprintWidgetIntent(intent).fingerprint.sha256 ? intent : undefined;
}
export type WidgetWhereRefusalCode = "view_filter_schema_unavailable" | "where_compile_error";
// Trusted, bounded diagnostics from read-only typed-filter resolution.
export class WidgetWhereResolutionError extends Error {
  readonly code: WidgetWhereRefusalCode;
  constructor(code: WidgetWhereRefusalCode) { super(code); this.code = code; }
}
export const TYPED_MUTATION_OPERATION = "dashboard.widget_where_create" as const;
export type TypedWidgetRequest = Readonly<{ base: WidgetIntent; where: Record<string, unknown>; requestFingerprint: string }>;
export function canonicalTypedGatewayWidgetRequest(operation: unknown, value: unknown): TypedWidgetRequest | undefined {
  try {
    if ((operation !== "create_view" && operation !== "ensure_dashboard_widget") || !record(value)) return;
    const raw: Record<string, unknown> = Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") return;
      const d = Object.getOwnPropertyDescriptor(value,key);
      if (!d?.enumerable || !("value" in d)) return;
      raw[key] = d.value;
    }
    if (!Object.hasOwn(raw,"where") || Object.hasOwn(raw,"filter") || !record(raw.where)) return;
    const { where, ...rest } = raw;
    const base = canonicalGatewayWidgetIntent(operation, rest);
    if (!base) return;
    // Reuse the existing bounded JSON/metaproperty validator before touching
    // nested where fields. This is a RAW request, not the approved CREATE hash.
    fingerprintWidgetIntent({ ...base, filter: where });
    const copied = structuredClone(where);
    const parsed = WHERE_SCHEMA.safeParse(copied);
    if (!Object.keys(copied).length || !parsed.success || stableStringify(parsed.data) !== stableStringify(copied)) return;
    const requestFingerprint = createHash("sha256").update("notionawkoy:typed-widget-request:v1\0").update(stableStringify({ operation, base, where: copied })).digest("hex");
    return Object.freeze({ base, where: freeze(copied), requestFingerprint });
  } catch { return; }
}
export function parseTypedMutationFrame(frame: Uint8Array, operation: unknown): { request: TypedWidgetRequest; correlation_id: string } | undefined {
  try {
    if (!(frame instanceof Uint8Array) || !frame.byteLength || frame.byteLength > MAX_MUTATION_FRAME_BYTES) return;
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(frame);
    const raw: unknown = JSON.parse(text);
    if (JSON.stringify(raw) !== text || !exactKeys(raw, ["version", "operation", "payload", "idempotency_key", "correlation_id"]) || raw.version !== 1 || raw.operation !== TYPED_MUTATION_OPERATION || !record(raw.payload) || Object.keys(raw.payload).some(k => !baseFields.includes(k) && !optionalFields.includes(k) && k !== "where")) return;
    const correlation_id = canonicalId(raw.correlation_id), request = canonicalTypedGatewayWidgetRequest(operation, raw.payload);
    if (!request || !correlation_id || raw.idempotency_key !== request.requestFingerprint) return;
    return { request, correlation_id };
  } catch { return; }
}
export function matchResolvedTypedIntent(request: TypedWidgetRequest, resolved: unknown, fingerprint: unknown): WidgetIntent | undefined {
  try {
    const intent = canonicalGatewayWidgetIntent("create_view", resolved);
    if (!intent || !Object.hasOwn(intent,"filter") || intent.filter === null || fingerprint !== fingerprintWidgetIntent(intent).fingerprint.sha256) return;
    const { filter, ...rest } = intent; void filter;
    return stableStringify(rest) === stableStringify(request.base) ? intent : undefined;
  } catch { return; }
}