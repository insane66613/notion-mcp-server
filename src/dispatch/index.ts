import { createHash } from "node:crypto";
import { z } from "zod";
import { getOperation } from "../operations/registry.js";
import type {
  BatchItemResult,
  BatchResult,
  OperationDef,
  OperationError,
  OperationResult,
} from "../operations/types.js";
import { begin, complete, release } from "./idempotency.js";
import {
  attachIdempotencyReceipt, beginIdempotentRequest, completeIdempotentRequest,
  ephemeralIndeterminateReceipt, isIdempotencyInfrastructureError, markDownstreamAttempt,
  recordItemOutcome, withProtectedMutationPhases,
} from "./protected-idempotency.js";
import { admissionError, requestBudgetExhausted, requestBudgetForecast, withCompensationBudget, withItem, withRequest } from "./protected-storm.js";
import { protectedRuntimeEnabled } from "./protected-runtime.js";
import { gatewayProtectedMutationClient, requiresProtectedMutationWorker, sanitizeProtectedMutationPayload,
  type ProtectedMutationOperation } from "../coordination/protected-mutation-client.js";
import { withBoundedAdmission, completeAdmissionWindow } from "./admission-deadline.js";
import { mapWithConcurrency } from "./concurrency.js";
import { withCallContext } from "../services/call-context.js";
import { withPinnedNotionCredential } from "../services/notion.js";
import { withContextBudget } from "./context-budget.js";
import { buildValidationError } from "../utils/learning-error.js";
import { partlyAppliedError, toErrorEnvelope } from "../utils/error.js";
import {
  isOperationAllowed,
  operationNotAllowedError,
  enabledOperationNames,
} from "../operations/access.js";

const DEFAULT_CONCURRENCY = 3;
const MAX_CONCURRENCY = 10;

type RawPayload = unknown;

type BatchPayload = {
  items: unknown[];
  atomic?: boolean;
  idempotency_key?: string;
  /** Explicit resume after a previous process has ended; never a blind replay. */
  resume_pending?: boolean;
  concurrency?: number;
};

function isBatchPayload(payload: RawPayload): payload is BatchPayload {
  return (
    typeof payload === "object" &&
    payload !== null &&
    Array.isArray((payload as BatchPayload).items)
  );
}

const BATCH_ENVELOPE_KEYS = new Set(["items", "atomic", "idempotency_key", "concurrency", "resume_pending"]);

/**
 * The keys a schema accepts at its top level, when it is a plain object
 * (possibly behind preprocess / optional wrappers). Undefined for anything
 * else — a loose object, a union — so no warning is ever produced for them.
 */
function acceptedKeys(schema: unknown): string[] | undefined {
  let current: unknown = schema;
  for (let depth = 0; depth < 12; depth++) {
    const def = (current as { _zod?: { def?: Record<string, unknown> } })?._zod?.def;
    if (!def) return undefined;
    switch (def.type) {
      case "object":
        if (def.catchall) return undefined;
        return Object.keys(def.shape as Record<string, unknown>);
      case "pipe": {
        // z.preprocess(fn, schema) keeps the object in `out`; schema.transform(fn) in `in`.
        const out = acceptedKeys(def.out);
        return out ?? acceptedKeys(def.in);
      }
      case "optional":
      case "nullable":
      case "default":
      case "prefault":
      case "nonoptional":
      case "readonly":
      case "catch":
        current = def.innerType;
        break;
      default:
        return undefined;
    }
  }
  return undefined;
}

/**
 * z.object strips keys it does not know, so a misspelt or misplaced field
 * silently does nothing. Rather than reject the call (an extra round-trip
 * when everything else was right), run it and say what was ignored.
 */
function unknownKeyWarning(def: OperationDef, payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
  const accepted = acceptedKeys(def.schema);
  if (!accepted) return undefined;
  const allowed = new Set(accepted);
  const unknown = Object.keys(payload).filter((k) => !allowed.has(k));
  if (unknown.length === 0) return undefined;
  const list = unknown.map((k) => `"${k}"`).join(", ");
  return `Ignored unknown field${unknown.length > 1 ? "s" : ""} ${list}. ${def.name} accepts: ${accepted.join(", ")}.`;
}

function withWarning<T extends { ok: boolean }>(result: T, warning: string | undefined): T {
  if (!warning || !result.ok) return result;
  const existing = (result as { warnings?: string[] }).warnings ?? [];
  return { ...result, warnings: [warning, ...existing] };
}

function unknownOperationError(name: string): OperationError {
  return {
    code: "unknown_operation",
    message: `Unknown operation: "${name}". Use notion_describe with a valid operation name, or check the notion://operations resource for the available list.`,
    fix: `Available operations: ${enabledOperationNames().join(", ")}`,
  };
}

// The protected runtime has an atomic on-disk idempotency ledger, but it
// only protects requests that supply an explicit stable key. A crash loses
// the Dashboard's process-local pending-ID map. Require a durable caller key
// before every Dashboard creation; dry-run inspection remains read-only.
// This does not coordinate independent Notion credentials or external writers.
// One authoritative incumbent protected ledger handles keyed composite
// mutations. A new widget/HTML-specific ledger is not introduced.
// Security checks and single-write routing must agree on the same own
// data property. An inherited key or getter cannot authorize a provider call.
function ownIdempotencyKey(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(payload, "idempotency_key");
  return descriptor && "value" in descriptor && typeof descriptor.value === "string" &&
    descriptor.value.trim().length > 0 ? descriptor.value : undefined;
}

const KEYED_VISUAL_MUTATIONS = new Set([
  "render_visual_component", "apply_dashboard_manifest", "reconcile_dashboard",
]);
async function routeProtectedMutation(def: OperationDef, raw: RawPayload): Promise<OperationResult | BatchResult> {
  let payload: RawPayload;
  try { payload = sanitizeProtectedMutationPayload(raw); }
  catch { return { ok: false, error: { code: "protected_mutation_invalid_payload",
    message: "Mutation payload is not bounded JSON.", send_state: "not_sent" } }; }
  const key = ownIdempotencyKey(payload);
  const keyRequired = { ok: false as const, error: {
    code: "dashboard_idempotency_key_required",
    message: "Protected Dashboard and visual publication require a stable idempotency_key before provider mutation.",
    fix: "Preserve one non-secret key of at most 256 characters for this exact request.",
    send_state: "not_sent" as const,
  } };
  const missingKey = !key || key.length > 256;
  // Explicit primitive denial on a valid manifest is meaningful even before
  // key admission. This is pure schema/access inspection; no provider call.
  if (missingKey && def.name !== "apply_dashboard_manifest") return keyRequired;
  const admission = admissionError(payload);
  if (admission) return { ok: false, error: admission };
  const batch = isBatchPayload(payload);
  const envelope = payload as Record<string, unknown>;
  if (batch && !def.batchable) return { ok: false, error: { code: "not_batchable",
    message: `Operation "${def.name}" does not support batch mode.` } };
  if (!batch && Object.prototype.hasOwnProperty.call(envelope, "resume_pending"))
    return { ok: false, error: { code: "single_resume_pending_unsupported",
      message: "resume_pending is only supported on explicit non-atomic batch envelopes." } };
  if (batch && ((envelope.atomic !== undefined && typeof envelope.atomic !== "boolean") ||
      (envelope.resume_pending !== undefined && (envelope.resume_pending !== true || envelope.atomic === true))))
    return { ok: false, error: { code: "resume_not_authorized",
      message: "Protected batch options are invalid or request unsafe resume." } };
  const rawItems = batch ? (payload as BatchPayload).items : [payload];
  const parsedItems: unknown[] = [];
  for (const item of rawItems) {
    const parsed = def.schema.safeParse(item);
    if (!parsed.success) return missingKey ? keyRequired : { ok: false, error: buildValidationError(def, parsed.error) };
    const params = parsed.data as Record<string, unknown>;
    const required: string[] = [];
    if ((def.name === "create_view" || def.name === "ensure_dashboard_widget") &&
        params.where !== undefined && params.filter !== undefined) return { ok: false, error: {
      code: "filter_conflict", message: "Pass where (typed DSL) or filter (raw JSON), not both.",
      fix: "Use exactly one of where or filter.", send_state: "not_sent",
    } };
    if (def.name === "create_view" && params.create_database) {
      if (batch && envelope.atomic === true) return { ok: false, error: {
        code: "atomic_linked_database_unsupported", message: "Atomic linked database creation is unsupported.",
      } };
      required.push("append_blocks");
    }
    if (def.name === "apply_dashboard_manifest" && params.dry_run !== true) {
      const manifest = params.manifest as Record<string, unknown>;
      if (manifest.banner_callout || (manifest.tabs as unknown[] | undefined)?.length ||
          (manifest.visuals as unknown[])?.length || (manifest.native_views as unknown[])?.length)
        required.push("append_blocks");
      if ((manifest.visuals as unknown[])?.length) required.push("upload_file");
      if ((manifest.native_views as unknown[])?.length) required.push("create_view");
    }
    if (def.name === "reconcile_dashboard" && params.dry_run !== true)
      required.push("upload_file", "append_blocks", "update_block");
    if (def.name === "render_visual_component" && params.attach_to_page_id)
      required.push("upload_file", "append_blocks");
    const denied = required.find(name => !isOperationAllowed(name));
    if (denied) return { ok: false, error: operationNotAllowedError(denied) };
    parsedItems.push(parsed.data);
  }
  if (!key || key.length > 256) return keyRequired;
  // The worker owns the complete batch including any compensation. Never
  // run gateway handlers, local idempotency admission or direct rollback.
  const sanitized = batch ? {
    items: parsedItems, atomic: envelope.atomic === true,
    ...(envelope.resume_pending === true ? { resume_pending: true } : {}),
    ...(envelope.concurrency !== undefined ? { concurrency: envelope.concurrency } : {}),
  } : parsedItems[0];
  const result = await gatewayProtectedMutationClient(def.name as ProtectedMutationOperation, sanitized, key);
  if (!batch) {
    const { idempotency_key: _key, ...params } = envelope;
    return withWarning(result, unknownKeyWarning(def, params));
  }
  return result;
}

export async function dispatch(
  operationName: string,
  payload: RawPayload
): Promise<OperationResult | BatchResult> {
  if (protectedRuntimeEnabled()) {
    return withRequest(operationName, () => dispatchWithinRequest(operationName, payload));
  }
  return dispatchWithinRequest(operationName, payload);
}

async function dispatchWithinRequest(
  operationName: string, payload: RawPayload
): Promise<OperationResult | BatchResult> {
  const def = getOperation(operationName);
  if (!def) {
    return { ok: false, error: unknownOperationError(operationName) };
  }

  if (!isOperationAllowed(operationName)) {
    return { ok: false, error: operationNotAllowedError(operationName) };
  }

  // Inspect candidate payloads before classification; inherited/accessor
  // properties must not turn an ostensibly read-only request into a write.
  if (operationName === "create_view" || operationName === "ensure_dashboard_widget" ||
      KEYED_VISUAL_MUTATIONS.has(operationName)) {
    try { payload = sanitizeProtectedMutationPayload(payload); }
    catch { return { ok: false, error: { code: "protected_mutation_invalid_payload",
      message: "Mutation payload is not bounded JSON.", send_state: "not_sent" } }; }
  }
  if (requiresProtectedMutationWorker(operationName, payload, protectedRuntimeEnabled())) {
    return routeProtectedMutation(def, payload);
  }

  if (protectedRuntimeEnabled()) {
    const admission = admissionError(payload);
    if (admission) return { ok: false, error: admission };
  }

  if (isBatchPayload(payload)) {
    // Scoped Markdown bounds one source and one selected result. Do not let
    // the generic batch envelope multiply that budget or mix it with full reads.
    // Keep ordinary get_page_markdown batching backward compatible.
    if (operationName === "get_page_markdown" && payload.items.some((item) =>
      typeof item === "object" && item !== null && "heading" in item && item.heading !== undefined
    )) {
      return {
        ok: false,
        error: {
          code: "not_batchable",
          message: "Heading-scoped get_page_markdown requires a single payload.",
          fix: "Call each scoped read separately without the items envelope.",
        },
      };
    }
    if (!def.batchable) {
      // batch_mixed_blocks looks batch-shaped but uses its own `operations[]`
      // envelope (mixed op kinds, no per-item rollback). Point callers at the
      // right shape instead of the generic not_batchable message.
      if (operationName === "batch_mixed_blocks") {
        return {
          ok: false,
          error: {
            code: "wrong_envelope",
            message:
              'batch_mixed_blocks uses its own envelope: { operations: [{ op: "append"|"update"|"delete", ... }] }. The universal { items: [...] } envelope does not apply here.',
            fix: 'Wrap your operations as { operations: [{ op: "append", block_id, markdown }, { op: "update", ... }, { op: "delete", ... }] }. Or use the items[] form on append_blocks / update_block / delete_block for single-kind batches.',
          },
        };
      }
      return {
        ok: false,
        error: {
          code: "not_batchable",
          message: `Operation "${operationName}" does not support batch mode.`,
          fix: "Call it with a single payload object instead of { items: [...] }.",
        },
      };
    }
    return runBatch(def, payload);
  }

  return runSingle(def, payload);
}

// Run the handler once. Each Notion request it sends is paced and retried on
// its own (PacedClient in services/notion.ts), so the handler is never run
// again. A write that fails after one of its requests changed something in
// Notion says so in its error, so the model does not repeat the whole call.
function runHandlerWithLimitAndRetry(
  def: OperationDef,
  params: unknown
): Promise<OperationResult> {
  return withCallContext(def.access, async (call) => {
    const partly = () => def.access === "write" && call.wrote;
    try {
      const result = await withContextBudget(def.name, params, () => def.handler(params));
      if (result.ok || !partly()) return result;
      return { ...result, error: partlyAppliedError(result.error) };
    } catch (error) {
      if (!partly()) throw error;
      return { ok: false, error: partlyAppliedError(toErrorEnvelope(error)) };
    }
  });
}

async function runSingle(
  def: OperationDef,
  payload: RawPayload
): Promise<OperationResult> {
  // A protected single write is not a resume envelope. Reject the flag
  // explicitly rather than passing it through Zod or silently dropping it
  // while converting the call into a one-item batch.
  if (protectedRuntimeEnabled() && def.access === "write" &&
      payload && typeof payload === "object" && !Array.isArray(payload) &&
      Object.prototype.hasOwnProperty.call(payload, "resume_pending")) {
    return { ok: false, error: {
      code: "single_resume_pending_unsupported",
      message: "resume_pending is only supported on explicit non-atomic batch envelopes.",
      fix: "Use { items: [original_item], idempotency_key: original_key, resume_pending: true } after the previous writer is definitively terminated; never replay an unknown write.",
    } };
  }
  if (protectedRuntimeEnabled() && def.access === "write" &&
      ownIdempotencyKey(payload) !== undefined) {
    if (!def.batchable && !KEYED_VISUAL_MUTATIONS.has(def.name)) return { ok: false, error: {
      code: "single_idempotency_unsupported",
      message: `Operation "${def.name}" does not support idempotent single-write mode.`,
      fix: "Do not retry automatically; reconcile the Notion state before making another write.",
    } };
    const idempotency_key = ownIdempotencyKey(payload)!;
    const { idempotency_key: _key, ...item } = payload as Record<string, unknown>;
    const batch = await runBatch(def, {
      items: [item], idempotency_key, concurrency: 1,
    });
    if (!("summary" in batch)) return batch;
    const first = batch.results[0];
    return {
      ok: first.ok,
      ...(first.ok ? { data: first.data } : { error: first.error }),
      ...(first.ok && first.warnings?.length ? { warnings: first.warnings } : {}),
      ...(batch.idempotency_receipt ? { idempotency_receipt: batch.idempotency_receipt } : {}),
    } as OperationResult;
  }

  const parsed = def.schema.safeParse(payload);
  if (!parsed.success) {
    return { ok: false, error: buildValidationError(def, parsed.error) };
  }
  try {
    const result = await runHandlerWithLimitAndRetry(def, parsed.data);
    return withWarning(result, unknownKeyWarning(def, payload));
  } catch (error) {
    return { ok: false, error: toErrorEnvelope(error) };
  }
}

async function runBatch(
  def: OperationDef,
  payload: BatchPayload
): Promise<BatchResult | OperationResult> {
  const atomic = payload.atomic === true;
  if (payload.resume_pending !== undefined && (payload.resume_pending !== true || atomic ||
      !protectedRuntimeEnabled() || !payload.idempotency_key)) {
    return { ok: false, error: { code: "resume_not_authorized",
      message: "resume_pending:true requires a non-atomic protected batch with its original idempotency_key.",
      fix: "Use the exact original non-atomic payload and key after previous writer termination; never resume atomic batches." } };
  }
  if (atomic && def.name === "create_page" && payload.items.some((item) =>
    !!item && typeof item === "object" && Object.prototype.hasOwnProperty.call(item, "allow_async")
    && (item as Record<string, unknown>).allow_async === true)) {
    return { ok: false, error: {
      code: "atomic_async_page_unsupported",
      message: "Atomic create_page batches cannot include an asynchronous create that has no immediate rollback identity.",
      fix: "Submit the asynchronous page create separately and verify the completed task before relying on the page.",
    } };
  }
  // Linked-database view creation also appends a page block, but the API
  // returns only a view/database identity, not the new block ID. Deleting the
  // view on rollback does not undo that page mutation. Fail before any item
  // executes rather than promising a partially atomic batch.
  if (atomic && def.name === "create_view" && payload.items.some((item) =>
    !!item && typeof item === "object" && !Array.isArray(item) &&
    (item as Record<string, unknown>).create_database != null)) {
    return { ok: false, error: {
      code: "atomic_linked_database_unsupported",
      message: "Atomic create_view batches cannot include create_database: the linked block has no verified rollback identity.",
      fix: "Create the linked database separately, verify its page block identity, then batch independent view operations.",
    } };
  }
  if (protectedRuntimeEnabled() && payload.idempotency_key !== undefined) {
    return def.name === "ensure_dashboard_widget"
      ? withBoundedAdmission(() => withPinnedNotionCredential(() => runProtectedBatch(def, payload, atomic)))
      : runProtectedBatch(def, payload, atomic);
  }

  const rawIdempotencyKey = payload.idempotency_key as unknown;
  // Clients that fill every optional field send null for "no key"; before
  // keys were validated, null meant exactly that.
  if (rawIdempotencyKey == null) return (await runItems(def, payload, atomic)).result;

  if (typeof rawIdempotencyKey !== "string" || rawIdempotencyKey.trim() === "") {
    return {
      ok: false,
      error: {
        code: "invalid_idempotency_key",
        message: "idempotency_key must be a non-empty string.",
        fix: "Use a stable non-empty string for retries of the same batch, or omit idempotency_key.",
      },
    };
  }

  const admission = begin(def.name, rawIdempotencyKey, payload.items, atomic);
  if (admission.action === "deduplicated") {
    return {
      ...(admission.result as BatchResult),
      idempotency_receipt: { decision: "deduplicated", replay_of: "original" },
    };
  }
  if (admission.action === "conflict") {
    return {
      ok: false,
      error: {
        code: "idempotency_conflict",
        message:
          "The idempotency key is already bound to a different operation, items payload, or atomic mode.",
        fix: "Retry the original request unchanged, or use a new idempotency key for a different mutation.",
      },
    };
  }
  if (admission.action === "pending") {
    return {
      ok: false,
      error: {
        code: "idempotency_in_progress",
        message: "A request with this idempotency key and payload is already in progress.",
        fix: "Wait for the in-flight request to finish, then retry the same request.",
      },
    };
  }

  // Until complete() runs, the key is pending and blocks every retry; release
  // it on any other way out so a throw or an all-invalid batch can be retried.
  let completed = false;
  try {
    const { result, ran } = await runItems(def, payload, atomic);
    // No item reached Notion (every one failed validation): there is no side
    // effect to protect, and caching the failure would make the corrected
    // retry need a new key.
    if (!ran) return result;
    const acceptedResult: BatchResult = {
      ...result,
      idempotency_receipt: { decision: "accepted" },
    };
    complete(admission.key, admission.fingerprint, acceptedResult);
    completed = true;
    return acceptedResult;
  } finally {
    if (!completed) release(admission.key, admission.fingerprint);
  }
}

type DurableContext = { key_hash: string; receipt_id: string; request_fingerprint: string };

async function runProtectedBatch(
  def: OperationDef, payload: BatchPayload, atomic: boolean,
): Promise<BatchResult | OperationResult> {
  const key = payload.idempotency_key;
  if (typeof key !== "string" || !key.trim() || key.length > 256) {
    return { ok: false, error: {
      code: "invalid_idempotency_key",
      message: "idempotency_key must be a non-empty string of at most 256 characters.",
      fix: "Provide a stable, non-secret key for this request.",
    } };
  }
  let context: DurableContext | undefined;
  let partialBatch: BatchResult | undefined;
  try {
    const admission = await beginIdempotentRequest(def.name, payload, key);
    completeAdmissionWindow();
    if (admission.action === "deduplicated") {
      return attachIdempotencyReceipt(admission.stored_result, admission.receipt);
    }
    if (admission.action !== "execute" && admission.action !== "accepted" &&
        admission.action !== "resume") {
      return attachIdempotencyReceipt({ ok: false, error: admission.error }, admission.receipt);
    }
    context = admission.context;
    const { result } = await withProtectedMutationPhases(context, () =>
      runItems(def, payload, atomic, context,
        admission.action === "resume" ? admission.resume_items : undefined)) as
        Awaited<ReturnType<typeof runItems>>;
    partialBatch = result;
    // An infrastructure failure during compensation means the durable ledger
    // cannot certify completion. Return the observed item outcomes, but keep
    // the key pending so that a retry is blocked until native reconciliation.
    if (result.fatal_error) {
      return attachIdempotencyReceipt({ ...result, ok: false,
        error: { code: "idempotency_indeterminate",
          message: "Rollback durability failed; consult rollback_outcomes and manual_resume before any further write.",
          fix: "Verify every unresolved target in Notion. Never replay this key automatically." } },
        ephemeralIndeterminateReceipt(def.name, payload, result.fatal_error.code, context));
    }
    const receipt = await completeIdempotentRequest(context, result);
    return attachIdempotencyReceipt(result, receipt);
  } catch (error) {
    const reason = error && typeof error === "object" && "code" in error
      ? String(error.code) : "idempotency_infrastructure_error";
    return attachIdempotencyReceipt({ ...(partialBatch ?? {}), ok: false, error: {
      code: "idempotency_indeterminate",
      message: "The durable idempotency outcome could not be verified. Automatic replay is blocked.",
      fix: "Reconcile authoritative Notion state, including any recorded rollback outcomes, before any further mutation.",
    } }, ephemeralIndeterminateReceipt(def.name, payload, reason, context ?? {}));
  }
}

/** Run a batch's items; `ran` says whether any of them reached its handler. */
async function runItems(
  def: OperationDef,
  payload: BatchPayload,
  atomic: boolean,
  durable?: DurableContext,
  resumed?: Record<string, BatchItemResult>,
): Promise<{ result: BatchResult; ran: boolean }> {
  // Atomic mode requires serial execution: with concurrency > 1, the `aborted`
  // flag is set only after the first failure resolves, but other workers have
  // already started in-flight requests, so later items execute when they
  // shouldn't. Force concurrency=1 to make the abort barrier reliable.
  const requested = payload.concurrency ?? DEFAULT_CONCURRENCY;
  // Protected writes stay serial, including unkeyed calls: once budget is exhausted,
  // no later mutation may start while the caller reconciles earlier outcomes.
  const concurrency = atomic || durable || (protectedRuntimeEnabled() && def.access === "write")
    ? 1 : Math.max(1, Math.min(requested, MAX_CONCURRENCY));
  const items = payload.items;
  const createdForRollback: { item: BatchItemResult }[] = [];

  let aborted = false;
  let ran = false;
  let budgetStopped = false;
  let forecastStopped = false;
  let reconcileStopped = false;
  const results = await mapWithConcurrency(items, concurrency, async (item, index) => {
    // A checkpoint from a DEAD owner is a certified no-replay boundary.
    // The ledger verified every digest and outcome before granting resume.
    if (resumed && Object.prototype.hasOwnProperty.call(resumed, index)) {
      return resumed[index];
    }
    if (budgetStopped || (protectedRuntimeEnabled() && requestBudgetExhausted())) {
      budgetStopped = true;
      return {
        index, ok: false as const,
        error: {
          code: reconcileStopped ? "not_started_reconciliation" :
            forecastStopped ? "not_started_forecast" : "not_started_budget",
          message: reconcileStopped ? "Item was not started because an earlier write has an uncertain outcome." :
            forecastStopped ? "Item was not started: the conservative forecast would exceed the remaining API/time budget." :
              "Item was not started because the request budget was exhausted.",
          fix: "Use the original key and resume_pending:true only when the prior result is durably settled and recoverable; otherwise reconcile and use a new key.",
        },
      };
    }
    if (aborted) {
      return {
        index,
        ok: false as const,
        error: {
          code: "aborted",
          message: "Skipped: a prior item failed in atomic batch.",
        },
      };
    }

    if (protectedRuntimeEnabled() && def.access === "write") {
      const forecast = requestBudgetForecast();
      if (forecast.stop) {
        budgetStopped = true;
        forecastStopped = true;
        return { index, ok: false as const,
          error: { code: "not_started_forecast",
            message: "A conservative cost forecast stopped the batch before this write.",
            fix: "Continue only verified untouched items; original key with resume_pending:true is allowed only after durable safety checks." } };
      }
    }

    const parsed = def.schema.safeParse(item);
    if (!parsed.success) {
      const failure: BatchItemResult = {
        index,
        ok: false,
        error: buildValidationError(def, parsed.error),
      };
      if (atomic) aborted = true;
      return failure;
    }

    ran = true;
    try {
      if (durable) await markDownstreamAttempt(durable, index, item);
      const result = protectedRuntimeEnabled()
        ? await withItem(index, () => runHandlerWithLimitAndRetry(def, parsed.data))
        : await runHandlerWithLimitAndRetry(def, parsed.data);
      if (result.ok) {
        const warning = unknownKeyWarning(def, item);
        const warnings = [...(warning ? [warning] : []), ...(result.warnings ?? [])];
        const success: BatchItemResult = {
          index,
          ok: true,
          data: result.data,
          ...(warnings.length ? { warnings } : {}),
        };
        if (durable) await recordItemOutcome(durable, index, success);
        if (atomic && def.rollback) createdForRollback.push({ item: success });
        return success;
      }
      const failure: BatchItemResult = {
        index,
        ok: false,
        error: result.error,
      };
      if (durable) await recordItemOutcome(durable, index, failure);
      if (result.error.partly_applied || result.error.send_state === "sent_outcome_unknown") {
        budgetStopped = true;
        reconcileStopped = true;
      }
      if (result.error.code === "request_budget_exceeded" ||
          (protectedRuntimeEnabled() && requestBudgetExhausted())) budgetStopped = true;
      if (atomic) aborted = true;
      return failure;
    } catch (error) {
      if (durable && isIdempotencyInfrastructureError(error)) throw error;
      const failure: BatchItemResult = {
        index,
        ok: false,
        error: toErrorEnvelope(error),
      };
      if (durable) await recordItemOutcome(durable, index, failure);
      if (failure.error.partly_applied || failure.error.send_state === "sent_outcome_unknown") {
        budgetStopped = true;
        reconcileStopped = true;
      }
      if (failure.error.code === "request_budget_exceeded" ||
          (protectedRuntimeEnabled() && requestBudgetExhausted())) budgetStopped = true;
      if (atomic) aborted = true;
      return failure;
    }
  });

  const succeeded = results.filter((r) => r.ok).length;
  const failed = results.length - succeeded;
  const notStarted = results.filter((r) => !r.ok &&
    (r.error.code === "not_started_budget" || r.error.code === "not_started_forecast" ||
     r.error.code === "not_started_reconciliation"))
    .map((r) => r.index);
  const preSend = results.filter((r) => !r.ok &&
    r.error.send_state === "not_sent" && !r.error.partly_applied).map((r) => r.index);
  const uncertain = results.filter((r) => !r.ok &&
    (r.error.partly_applied || r.error.send_state === "sent_outcome_unknown" ||
     (r.error.code === "request_budget_exceeded" && r.error.send_state !== "not_sent")))
    .map((r) => r.index);

  let rolledBack: number | undefined;
  let rollbackOutcomes: NonNullable<BatchResult["rollback_outcomes"]> | undefined;
  let fatalCompensation: BatchResult["fatal_error"] | undefined;
  let rollbackRequest: BatchResult["rollback_request"] | undefined;
  if (atomic && failed > 0 && def.rollback && createdForRollback.length > 0) {
    rolledBack = 0;
    // The original budget may already be exhausted. Compensation gets one
    // separate, shared, hard-bounded request allowance, never one per item.
    const compensation = await withCompensationBudget(async () => {
      const outcomes: NonNullable<BatchResult["rollback_outcomes"]> = [];
      let infrastructureStopped = false;
      for (const { item } of [...createdForRollback].reverse()) {
        if (!item.ok) continue;
        if (infrastructureStopped) {
          outcomes.push({ index: item.index, state: "not_started_infrastructure" });
          continue;
        }
        if (protectedRuntimeEnabled() && requestBudgetExhausted()) {
          outcomes.push({ index: item.index, state: "not_started_budget" });
          continue;
        }
        try {
          if (durable) await markDownstreamAttempt(durable);
          await withItem(item.index, () => def.rollback!(item.data));
          rolledBack = (rolledBack ?? 0) + 1;
          outcomes.push({ index: item.index, state: "rolled_back" });
        } catch (error) {
          if (durable && isIdempotencyInfrastructureError(error)) {
            // Do not discard prior rollback receipts by propagating through
            // the compensation callback. Still stop immediately, and never
            // call completeIdempotentRequest for this pending key.
            fatalCompensation = { code: "idempotency_infrastructure_error",
              message: "The durable rollback ledger failed; completed compensation cannot be certified.",
              fix: "Reconcile all forward successes not confirmed rolled back; do not retry this key." };
            outcomes.push({ index: item.index, state: "outcome_unknown",
              error: fatalCompensation });
            infrastructureStopped = true;
            continue;
          }
          const failure = toErrorEnvelope(error);
          const confirmedRejected = failure.send_state === "not_sent" ||
            (failure.send_state === "response_received" &&
             failure.http_status !== undefined &&
             (failure.http_status < 500 || failure.http_status === 529));
          outcomes.push({ index: item.index,
            state: confirmedRejected && !failure.partly_applied ? "failed" : "outcome_unknown",
            error: failure });
        }
      }
      return outcomes;
    });
    rollbackOutcomes = compensation.result;
    rollbackRequest = compensation.request;
  }

  // An uncertain or unfinished rollback leaves the prior forward-successful
  // mutation potentially applied. The main resumption manifest must include it.
  const reconcileIndices = [...new Set([
    ...uncertain,
    ...(rollbackOutcomes ?? []).filter((r) => r.state !== "rolled_back").map((r) => r.index),
  ])].sort((a, b) => a - b);
  const envelopeUnknown = Object.keys(payload).filter((k) => !BATCH_ENVELOPE_KEYS.has(k));
  const batchResult: BatchResult = {
    ok: failed === 0,
    summary: { total: results.length, succeeded, failed },
    results,
    ...(notStarted.length || reconcileIndices.length || preSend.length ? {
      manual_resume: {
        automatic_replay: false as const,
        not_started_indices: notStarted,
        // Item digests allow a caller to identify the exact original items without
        // returning their potentially sensitive payloads a second time.
        not_started_sha256: notStarted.map((index) => createHash("sha256")
          .update(JSON.stringify(items[index])).digest("hex")),
        reconcile_before_resume_indices: reconcileIndices,
        pre_send_failed_indices: preSend,
        instruction: "Never replay started/uncertain items. Crash recovery is allowed only after the old owner is fenced and every prior outcome was durably settled; otherwise reconcile and use a new key for confirmed absent effects.",
      },
    } : {}),
    ...(rolledBack !== undefined ? { rolled_back: rolledBack } : {}),
    ...(rollbackOutcomes ? { rollback_outcomes: rollbackOutcomes,
      rollback_request: rollbackRequest ?? null } : {}),
    ...(fatalCompensation ? { fatal_error: fatalCompensation } : {}),
    ...(envelopeUnknown.length
      ? {
          warnings: [
            `Ignored unknown batch field${envelopeUnknown.length > 1 ? "s" : ""} ${envelopeUnknown.map((k) => `"${k}"`).join(", ")}. A batch payload accepts: items, atomic, concurrency, idempotency_key.`,
          ],
        }
      : {}),
  };

  return { result: batchResult, ran };
}

export const BATCH_ENVELOPE_HELP = `Batch mode: { items: [...], atomic?: boolean, idempotency_key?: string, concurrency?: 1-10, resume_pending?: true }. A keyed non-atomic protected batch can continue only after an explicit same-key resume_pending:true, exact payload match, same immutable ledger scope and ownership fencing, and confirmed safe checkpoints for every previously started item. Never replay an uncertain write; legacy or cross-release checkpoints are not eligible. The adaptive forecast may stop early but cannot raise hard API/time/item limits. atomic:true forces serial execution and best-effort rollback, and is never crash-resumable.`;

export const _internal = { isBatchPayload, acceptedKeys, unknownKeyWarning };

// Re-export Zod for downstream operation files to share a single version
export { z };
