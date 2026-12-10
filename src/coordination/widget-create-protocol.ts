import { DashboardWidgetReceipts, type ReceiptState } from "./dashboard-widget-receipts.js";
import { fingerprintWidgetIntent, parseWidgetReceiptScope } from "./widget-identity.js";

// Trusted integration only: supply the raw identity of the same authenticated
// client used by CREATE and verify, and an already-opened protected shared ledger.
// This module does not initialize storage, attest a client, or recover old leases.
// The provider adapter must disable all automatic CREATE retries.
type Awaitable<T> = T | PromiseLike<T>;
type Ambiguity = "create_threw" | "create_timeout" | "invalid_provider_id";
// Only a trusted provider adapter may construct this bounded response marker.
export class DefinitiveWidgetRejection {
  constructor(readonly code: "validation_error" | "unauthorized" | "restricted_resource" | "object_not_found" | "rate_limited" | "service_overload") {}
}
type HoldReason = "acknowledged_drift" | "provider_rejected" | "invalid_input" | "identity_unavailable" | "ledger_unavailable" | "admission_refused" |
  "existing_receipt" | "fingerprint_conflict" | "call_not_allowed" |
  "provider_outcome_unknown" | "json_checkpoint_not_confirmed" | "ambiguity_not_confirmed" |
  "ack_not_confirmed" | "verification_not_confirmed" | "preflight_refused";

export type WidgetCreateResult =
  | { kind: "hold"; reason: HoldReason; state?: ReceiptState; providerId?: string;
      observedProviderId?: string; evidence?: Ambiguity; preflightCode?: string }
  | { kind: "verification_pending"; state: "PROVIDER_ACK"; providerId: string }
  | { kind: "verified"; state: "VERIFIED"; providerId: string; reused?: true };

export type WidgetCreateOptions<T> = {
  ledger: DashboardWidgetReceipts | undefined;
  authenticatedIdentity: unknown;
  owner: string;
  // Already resolved and compiled, NOT raw tool arguments.
  intent: T;
  timeoutMs: number;
  // Return only the provider view ID, never a provider response/error object.
  create: (intent: Readonly<T>) => Awaitable<unknown>;
  // Trusted READ-ONLY check after durable admission, BEFORE the call permit.
  // A late or failed read cannot initiate CREATE; PREPARED remains fenced.
  beforeCreate?: (intent: Readonly<T>) => Awaitable<string | { existingProviderId: string } | undefined>;
  reconcileVerified?: boolean;
  onProviderAck?: (providerId: string, intent: Readonly<T>) => Awaitable<void>;
  verify: (providerId: string, intent: Readonly<T>) => Awaitable<boolean>;
};

function freeze<T>(value: T): Readonly<T> {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}
function providerUuid(value: unknown): string | undefined {
  if (typeof value !== "string" ||
      !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value)) return;
  const id = value.replace(/-/g, "").toLowerCase();
  return /^0{32}$/.test(id) ? undefined : id;
}
type Outcome<T> = { kind: "returned"; value: T } | { kind: "threw" | "timeout" };
async function bounded<T>(callback: () => Awaitable<T>, ms: number): Promise<Outcome<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      new Promise<Outcome<T>>(resolve => {
        timer = setTimeout(() => resolve({ kind: "timeout" }), ms);
      }),
      Promise.resolve().then(callback).then<Outcome<T>, Outcome<T>>(
        value => ({ kind: "returned", value }), () => ({ kind: "threw" }))
    ]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

export async function executeWidgetCreate<T>(options: WidgetCreateOptions<T>): Promise<WidgetCreateResult> {
  // Capture the trusted callbacks and immutable intent before admission. Never
  // consult mutable caller data after an async provider call has begun.
  let ledger: DashboardWidgetReceipts, scope: ReturnType<typeof parseWidgetReceiptScope>,
    identity: ReturnType<typeof fingerprintWidgetIntent>, intent: Readonly<T>,
    owner: string, timeoutMs: number, create: WidgetCreateOptions<T>["create"],
    onProviderAck: WidgetCreateOptions<T>["onProviderAck"],
    beforeCreate: WidgetCreateOptions<T>["beforeCreate"],
    reconcileVerified: boolean | undefined,
    verify: WidgetCreateOptions<T>["verify"];
  try {
    const input = options.ledger;
    if (!(input instanceof DashboardWidgetReceipts))
      return { kind: "hold", reason: "ledger_unavailable" };
    ledger = input;
    ({ owner, timeoutMs, create, onProviderAck, verify, beforeCreate, reconcileVerified } = options);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647 ||
        typeof create !== "function" || typeof verify !== "function" ||
        (onProviderAck !== undefined && typeof onProviderAck !== "function") || (beforeCreate !== undefined && typeof beforeCreate !== "function"))
      return { kind: "hold", reason: "invalid_input" };
    scope = parseWidgetReceiptScope(options.authenticatedIdentity);
    const original = options.intent;
    const before = fingerprintWidgetIntent(original);
    intent = freeze(structuredClone(original));
    identity = fingerprintWidgetIntent(intent);
    if (before.fingerprint.sha256 !== identity.fingerprint.sha256)
      return { kind: "hold", reason: "invalid_input" };
  } catch { return { kind: "hold", reason: "invalid_input" }; }

  const { key, fingerprint } = identity;
  let admission;
  try { admission = ledger.admit(scope, key, fingerprint, owner); }
  catch { return { kind: "hold", reason: "admission_refused" }; }
  if (admission.kind === "conflict")
    return { kind: "hold", reason: "fingerprint_conflict", state: "CONFLICT" };
  if (admission.kind === "hold" || admission.kind === "verified") {
    const { state, providerId } = admission.receipt;
    if (admission.kind === "verified" && state === "VERIFIED" && providerId && reconcileVerified === true) {
      const readback = await bounded(() => verify(providerId, intent), timeoutMs);
      if (readback.kind === "returned" && readback.value === true)
        return { kind: "verified", state: "VERIFIED", providerId, reused: true };
      return { kind: "hold", reason: "verification_not_confirmed", state, providerId };
    }
    if (state === "PROVIDER_ACK" && providerId)
      return { kind: "verification_pending", state, providerId };
    return { kind: "hold", reason: "existing_receipt", state, ...(providerId ? { providerId } : {}) };
  }
  if (admission.kind !== "prepared")
    return { kind: "hold", reason: "admission_refused" };

  const { lease } = admission;
  if (beforeCreate) {
    const checked = await bounded(() => beforeCreate!(intent), timeoutMs);
    if (checked.kind !== "returned")
      return { kind: "hold", reason: "preflight_refused", state: "PREPARED", preflightCode: "dashboard_layout_unavailable" };
    const outcome = checked.value;
    if (outcome && typeof outcome === "object" && "existingProviderId" in outcome) {
      const id = providerUuid(outcome.existingProviderId);
      if (!id) return { kind: "hold", reason: "preflight_refused", state: "PREPARED", preflightCode: "dashboard_widget_conflict" };
      // A native readback match is evidence, not a provider CREATE. Verify the
      // saved object a second time before the PREPARED receipt can settle.
      const observed = await bounded(() => verify(id, intent), timeoutMs);
      if (observed.kind !== "returned" || observed.value !== true)
        return { kind: "hold", reason: "preflight_refused", state: "PREPARED", preflightCode: "dashboard_widget_conflict" };
      const completed = ledger.confirmExisting(scope, key, fingerprint, lease, id);
      return completed.kind === "updated" && completed.receipt.state === "VERIFIED" && completed.receipt.providerId === id
        ? { kind: "verified", state: "VERIFIED", providerId: id, reused: true }
        : { kind: "hold", reason: "admission_refused", state: "PREPARED" };
    }
    if (outcome !== undefined) {
      const code = typeof outcome === "string" && /^[a-z_]{1,80}$/.test(outcome) ? outcome : "dashboard_layout_unavailable";
      return { kind: "hold", reason: "preflight_refused", state: "PREPARED", preflightCode: code };
    }
  }
  try {
    if (ledger.markCallStarted(scope, key, fingerprint, lease).kind !== "call_allowed")
      return { kind: "hold", reason: "call_not_allowed" };
  } catch { return { kind: "hold", reason: "call_not_allowed" }; }

  // The only CREATE invocation. A timeout does not cancel or disprove the
  // provider write; late success/rejection cannot trigger another attempt.
  const outcome = await bounded(() => create(intent), timeoutMs);
  if (outcome.kind === "returned" && outcome.value instanceof DefinitiveWidgetRejection) {
    const done = ledger.markDefinitiveNoWrite(scope,key,fingerprint,lease);
    if(done.kind === "updated" && done.receipt.state === "NO_WRITE")
      return {kind:"hold",reason:"provider_rejected",state:"NO_WRITE",preflightCode:outcome.value.code};
    return {kind:"hold",reason:"ambiguity_not_confirmed"};
  }
  const id = outcome.kind === "returned" ? providerUuid(outcome.value) : undefined;
  if (!id) {
    const evidence: Ambiguity = outcome.kind === "timeout" ? "create_timeout" :
      outcome.kind === "threw" ? "create_threw" : "invalid_provider_id";
    // Ledger v1 stores the durable state, not diagnostic reason text.
    try {
      const result = ledger.markAmbiguous(scope, key, fingerprint, lease);
      if (result.kind === "updated" && result.receipt.state === "AMBIGUOUS")
        return { kind: "hold", reason: "provider_outcome_unknown", state: "AMBIGUOUS", evidence };
    } catch { /* no raw errors or unconfirmed transition claims */ }
    return { kind: "hold", reason: "ambiguity_not_confirmed", evidence };
  }

  // Persist the provider ID before any verification or readback.
  let storedId: string;
  try {
    const ack = ledger.recordProviderSuccess(scope, key, fingerprint, lease, id);
    if (ack.kind !== "updated" || ack.receipt.state !== "PROVIDER_ACK" || ack.receipt.providerId !== id)
      return { kind: "hold", reason: "ack_not_confirmed", observedProviderId: id };
    storedId = ack.receipt.providerId;
  } catch { return { kind: "hold", reason: "ack_not_confirmed", observedProviderId: id }; }

  // The exact provider UUID is already durably stored in SQLite PROVIDER_ACK.
  // A JSON checkpoint failure cannot now be mislabeled as an unknown provider
  // CREATE: return the UUID in a non-replayable reconciliation HOLD instead.
  if (onProviderAck) {
    const checkpoint = await bounded(() => onProviderAck!(storedId, intent), timeoutMs);
    if (checkpoint.kind !== "returned")
      return { kind: "hold", reason: "json_checkpoint_not_confirmed",
        state: "PROVIDER_ACK", providerId: storedId };
  }

  // The trusted callback verifies exact parent membership, source, type, name
  // and configuration against the immutable intent. Read lag is not absence.
  const checked = await bounded(() => verify(storedId, intent), timeoutMs);
  if (checked.kind !== "returned" || checked.value !== true)
    return { kind: "verification_pending", state: "PROVIDER_ACK", providerId: storedId };
  try {
    const done = ledger.markVerified(scope, key, fingerprint, lease);
    if (done.kind === "updated" && done.receipt.state === "VERIFIED" && done.receipt.providerId === storedId)
      return { kind: "verified", state: "VERIFIED", providerId: storedId };
  } catch { /* ACK is known, verification persistence is not */ }
  return { kind: "hold", reason: "verification_not_confirmed", providerId: storedId };
}
