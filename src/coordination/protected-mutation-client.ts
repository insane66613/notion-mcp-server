import { randomUUID } from "node:crypto";
import { canonicalId, minimalGatewayWidgetIntent, canonicalTypedGatewayWidgetRequest, matchResolvedTypedIntent } from "../protected-mutation-service/protocol.js";
import type { BatchResult, OperationResult } from "../operations/types.js";

export const PROTECTED_MUTATION_VERSION = 1 as const;
export type ProtectedMutationOperation = "create_view" | "ensure_dashboard_widget" |
  "apply_dashboard_manifest" | "reconcile_dashboard" | "render_visual_component";
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export type ProtectedMutationRequest = Readonly<{
  version: typeof PROTECTED_MUTATION_VERSION;
  operation: ProtectedMutationOperation;
  payload: Json;
  idempotency_key: string;
  correlation_id: string;
}>;
export type ProtectedMutationReply = Readonly<{
  version: typeof PROTECTED_MUTATION_VERSION;
  operation: ProtectedMutationOperation;
  idempotency_key: string;
  correlation_id: string;
  state: "settled" | "refused" | "hold";
  receipt_id?: string;
  receipt_fingerprint?: string;
  refusal_code?: string;
  pending_provider_id?: string;
  resolved_intent?: unknown;
  request_fingerprint?: string;
  caller_key_bound?: true;
  result?: OperationResult | BatchResult;
}>;

// Trusted bootstrap must bind an authenticated, service-owned transport.
// This interface is NOT an authentication mechanism; never use caller input
// to select the IPC endpoint, principal, credential, ledger or provider ACK.
export type ProtectedMutationTransport = (request: ProtectedMutationRequest) => Promise<unknown>;
type Result = OperationResult | BatchResult;
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const own = (value: unknown, key: string): unknown => {
  if (!value || typeof value !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
};
const nonempty = (value: unknown) => typeof value === "string" && value.trim().length > 0;
const hasItems = (value: unknown) => Array.isArray(value) && value.length > 0;

// Scope includes every existing protected-runtime keyed visual mutation,
// plus Dashboard widgets and compiler native-view CREATE in every mode.
export function requiresProtectedMutationWorker(
  operation: string, payload: unknown, protectedRuntime: boolean
): operation is ProtectedMutationOperation {
  const items = own(payload, "items");
  const values = Array.isArray(items) ? items : [payload];
  return values.some(item => {
    if (operation === "create_view")
      return protectedRuntime || own(item, "view_id") !== undefined || own(item, "type") === "dashboard";
    if (operation === "ensure_dashboard_widget") return own(item, "dry_run") !== true;
    if (own(item, "dry_run") === true) return false;
    if (operation === "render_visual_component")
      return protectedRuntime && nonempty(own(item, "attach_to_page_id"));
    const manifest = own(item, "manifest");
    if (operation === "apply_dashboard_manifest")
      return hasItems(own(manifest, "native_views")) || (protectedRuntime &&
        (Boolean(own(manifest, "banner_callout")) || hasItems(own(manifest, "tabs")) ||
          hasItems(own(manifest, "visuals"))));
    return operation === "reconcile_dashboard" && protectedRuntime && hasItems(own(manifest, "visuals"));
  });
}

export function protectedMutationDirectHold(): { ok: false; error: import("../operations/types.js").OperationError } {
  return { ok: false, error: {
    code: "protected_mutation_worker_required",
    message: "Protected mutation requires the separately authenticated mutation service.",
    fix: "Submit through the gateway with the original durable key; do not bypass the service.",
    send_state: "not_sent", retryable: false,
  } };
}

// Reject accessors, prototypes, sparse arrays, cycles, non-JSON values and
// oversized/deep inputs before transport. Never interpret nested payload data
// as authorization. Schema validation is performed by the gateway and must
// be repeated by the worker against its independently bound target.
export function sanitizeProtectedMutationPayload(value: unknown, maxBytes = MAX_REQUEST_BYTES): Json {
  let nodes = 0;
  let stringBytes = 0;
  function visit(input: unknown, depth: number): Json {
    if (++nodes > 20000 || depth > 32) throw new Error("payload_bounds");
    if (input === null || typeof input === "boolean") return input;
    if (typeof input === "string") {
      stringBytes += Buffer.byteLength(input);
      if (stringBytes > maxBytes) throw new Error("payload_bytes");
      return input;
    }
    if (typeof input === "number" && Number.isFinite(input)) return input;
    if (!input || typeof input !== "object") throw new Error("non_json");
    if (Array.isArray(input)) {
      if (input.length > 20000 || Reflect.ownKeys(input).length !== input.length + 1)
        throw new Error("invalid_array");
      return Array.from({ length: input.length }, (_, i) => {
        const descriptor = Object.getOwnPropertyDescriptor(input, String(i));
        if (!descriptor || !("value" in descriptor)) throw new Error("invalid_array");
        return visit(descriptor.value, depth + 1);
      });
    }
    const proto = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) throw new Error("non_plain_object");
    const output: { [key: string]: Json } = Object.create(null);
    for (const key of Reflect.ownKeys(input)) {
      if (typeof key !== "string" || ["__proto__", "prototype", "constructor"].includes(key))
        throw new Error("invalid_key");
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable)
        throw new Error("invalid_property");
      if (descriptor.value !== undefined) output[key] = visit(descriptor.value, depth + 1);
    }
    return output;
  }
  const result = visit(value, 0);
  if (Buffer.byteLength(JSON.stringify(result)) > maxBytes) throw new Error("payload_bytes");
  return result;
}

function validReceipt(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) &&
    value.replace(/-/g, "") !== "00000000000000000000000000000000";
}
function resultItem(value: unknown, operation: ProtectedMutationOperation, input: unknown): boolean {
  if (own(value, "ok") === true) {
    const data = own(value, "data");
    if (data === undefined) return false;
    if (operation === "create_view") return validReceipt(own(data, "id"));
    if (operation === "ensure_dashboard_widget" && own(input, "dry_run") !== true)
      return own(data, "verified") === true &&
        ["created", "existing"].includes(String(own(data, "action"))) &&
        validReceipt(own(own(data, "widget"), "id"));
    return true;
  }
  if (own(value, "ok") !== false) return false;
  const error = own(value, "error");
  return nonempty(own(error, "code")) && nonempty(own(error, "message")) &&
    own(error, "send_state") !== "sent_outcome_unknown";
}
function validResult(value: unknown, operation: ProtectedMutationOperation, payload: Json): value is Result {
  const items = own(payload, "items");
  if (!Array.isArray(items)) return resultItem(value, operation, payload) && own(value, "results") === undefined;
  const results = own(value, "results");
  const summary = own(value, "summary");
  if (!Array.isArray(results) || results.length !== items.length ||
      own(summary, "total") !== items.length || typeof own(value, "ok") !== "boolean") return false;
  if (!results.every((item, i) => own(item, "index") === i && resultItem(item, operation, items[i]))) return false;
  const succeeded = results.filter(item => own(item, "ok") === true).length;
  return own(summary, "succeeded") === succeeded && own(summary, "failed") === items.length - succeeded &&
    (own(value, "ok") === false || succeeded === items.length);
}

function unavailable(): OperationResult<never> {
  return { ok: false, error: {
    code: "protected_mutation_worker_unavailable",
    message: "The protected mutation service is not bound to this gateway.",
    fix: "Restore the independently authenticated service binding before attempting a mutation.",
    send_state: "not_sent", retryable: false,
  } };
}
function unknownOutcome(correlation_id: string, receipt_id?: string): OperationResult<never> {
  return { ok: false, error: {
    code: "protected_mutation_outcome_unknown",
    message: "The service's durable terminal outcome could not be verified.",
    fix: "Reconcile the worker-owned ledger and native provider outcome. Never blindly replay.",
    send_state: "sent_outcome_unknown", retryable: false,
    details: { correlation_id, ...(receipt_id ? { receipt_id } : {}) },
  } };
}

export function createProtectedMutationClient(transport?: ProtectedMutationTransport, timeoutMs = 20_000) {
  return async (operation: ProtectedMutationOperation, payload: unknown, idempotency_key: string): Promise<Result> => {
    if (!nonempty(idempotency_key) || idempotency_key.length > 256)
      return { ok: false, error: { code: "invalid_idempotency_key", message: "A stable non-secret key of at most 256 characters is required.", send_state: "not_sent" } };
    let sanitized: Json;
    try { sanitized = sanitizeProtectedMutationPayload(payload); }
    catch { return { ok: false, error: { code: "protected_mutation_invalid_payload", message: "Mutation payload is not bounded JSON.", send_state: "not_sent" } }; }
    if (!transport) return unavailable();
    const correlation_id = randomUUID();
    const request: ProtectedMutationRequest = { version: PROTECTED_MUTATION_VERSION, operation,
      payload: sanitized, idempotency_key, correlation_id };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const raw = await Promise.race([
        transport(request),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("service_timeout")), timeoutMs); }),
      ]);
      const response = sanitizeProtectedMutationPayload(raw, MAX_RESPONSE_BYTES);
      if (own(response, "version") !== PROTECTED_MUTATION_VERSION ||
          own(response, "operation") !== operation || own(response, "correlation_id") !== correlation_id ||
          own(response, "idempotency_key") !== idempotency_key)
        return unknownOutcome(correlation_id);
      const receipt = own(response, "receipt_id");
      // A pending provider acknowledgment cannot coexist with a settled or
      // refused outcome. Treat contradictory transport evidence as unknown.
      if (own(response, "pending_provider_id") !== undefined && own(response, "state") !== "hold")
        return unknownOutcome(correlation_id);
      if (own(response, "state") === "refused" && own(response, "result") === undefined) {
        const refusal = own(response, "refusal_code");
        const drift = ["filter", "sorts", "quick_filters", "configuration"].find(field => refusal === "dashboard_widget_conflict_" + field);
        return { ok: false, error: {
          code: drift ? "dashboard_widget_conflict" : ["not_dashboard", "dashboard_layout_unavailable", "dashboard_full", "invalid_dashboard_row", "dashboard_row_full", "dashboard_widget_conflict", "view_filter_schema_unavailable", "where_compile_error", "dashboard_widget_property_alias_ambiguous"].includes(String(refusal)) ? String(refusal) : "protected_mutation_worker_refused",
          message: drift ? "Existing Dashboard widget has different " + drift + "." : refusal === "dashboard_widget_property_alias_ambiguous" ? "The source schema has ambiguous property aliases; widget identity cannot be verified." : "The authenticated mutation service refused admission. Inspect the durable receipt before retrying.",
          send_state: "not_sent", retryable: false,
        } };
      }
      const result = own(response, "result");
      const fingerprint = own(response, "receipt_fingerprint");
      const typed = canonicalTypedGatewayWidgetRequest(operation, sanitized);
      const intent = fingerprint === undefined ? undefined : typed ?
        (own(response, "request_fingerprint") === typed.requestFingerprint ? matchResolvedTypedIntent(typed, own(response, "resolved_intent"), fingerprint) : undefined) :
        minimalGatewayWidgetIntent(operation, sanitized, fingerprint);
      const pendingId = own(response, "pending_provider_id");
      if ((operation === "create_view" || operation === "ensure_dashboard_widget") &&
          own(response, "state") === "hold" && result === undefined && receipt === undefined &&
          fingerprint !== undefined && !!intent && validReceipt(pendingId) &&
          (typed ? own(response, "caller_key_bound") === true :
            (fingerprint === idempotency_key || own(response, "caller_key_bound") === true))) {
        return { ok: false, error: {
          code: "dashboard_widget_verification_pending",
          message: "The worker recorded a provider acknowledgment; native Dashboard verification is still pending.",
          fix: "Reconcile the original worker receipt and native Dashboard membership. Do not replay CREATE.",
          send_state: "sent_outcome_unknown", retryable: false,
          details: { correlation_id, provider_id: pendingId, receipt_fingerprint: fingerprint },
        } };
      }
      const data = own(result, "data");
      const widget = operation === "ensure_dashboard_widget" ? own(data, "widget") : data;
      const receiptVerified = fingerprint === undefined ? !typed && validReceipt(receipt) :
        receipt === undefined && (typed ? own(response, "caller_key_bound") === true : (fingerprint === idempotency_key || own(response, "caller_key_bound") === true)) && !!intent && own(result, "ok") === true &&
        (operation !== "ensure_dashboard_widget" || (["created", "existing"].includes(String(own(data, "action"))) && own(data, "verified") === true)) &&
        validReceipt(own(widget, "id")) && own(widget, "name") === intent.name && own(widget, "type") === intent.type &&
        canonicalId(own(widget, "dashboard_view_id")) === intent.view_id && canonicalId(own(widget, "data_source_id")) === intent.data_source_id;
      if (own(response, "state") !== "settled" || !receiptVerified || !validResult(result, operation, sanitized))
        return unknownOutcome(correlation_id, validReceipt(receipt) ? receipt : undefined);
      return result;
    } catch {
      // A lost/malformed response after invoking the transport is uncertain,
      // even if the connection error resembles a pre-send failure. No retry.
      return unknownOutcome(correlation_id);
    } finally { if (timer !== undefined) clearTimeout(timer); }
  };
}

// Deliberately unbound until the manager integrates the independently
// authenticated service-owned IPC. There is no local SDK fallback, env URL,
// mutable global setter, or caller-selectable transport.
export const gatewayProtectedMutationClient = createProtectedMutationClient();

