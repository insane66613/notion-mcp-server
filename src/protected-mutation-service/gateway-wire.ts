import type { ProtectedMutationReply, ProtectedMutationOperation } from "../coordination/protected-mutation-client.js";
import { canonicalId, MAX_MUTATION_FRAME_BYTES, canonicalGatewayWidgetIntent, canonicalTypedGatewayWidgetRequest, matchResolvedTypedIntent, MUTATION_OPERATION, TYPED_MUTATION_OPERATION } from "./protocol.js";
import { isIssuedMutationHandler, type AuthenticatedPipePeer, type createMutationHandler } from "./service.js";
import { fingerprintWidgetIntent } from "../coordination/widget-identity.js";
import { isIssuedCompositeHandler, type createCompositeVisualHandler } from "./composite-visual.js";
import { UnifiedMutationAdmission } from "../coordination/dashboard-widget-receipts.js";

const operations: readonly ProtectedMutationOperation[] = ["create_view", "ensure_dashboard_widget", "apply_dashboard_manifest", "reconcile_dashboard", "render_visual_component"];
const uuid = (id: string) => `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;

// Service-side frame adapter only. The native host must authenticate both
// endpoints and pass peer metadata obtained from the actual Windows token.
// This module never chooses a transport, creates a listener or reads secrets.
function createGatewayFrameHandler(handler: ReturnType<typeof createMutationHandler>, composite?: ReturnType<typeof createCompositeVisualHandler>) {
  if(composite&&handler.unifiedAdmission!==composite.unifiedAdmission)throw Error("mixed unified admission authority");
  return async (peer: AuthenticatedPipePeer | undefined, frame: Uint8Array): Promise<ProtectedMutationReply | undefined> => {
    let raw: Record<string, unknown>;
    try {
      if (!(frame instanceof Uint8Array) || !frame.length || frame.length > MAX_MUTATION_FRAME_BYTES) return;
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(frame);
      const value: unknown = JSON.parse(text);
      if (!value || typeof value !== "object" || Array.isArray(value) || JSON.stringify(value) !== text) return;
      raw = value as Record<string, unknown>;
      const keys = ["version", "operation", "payload", "idempotency_key", "correlation_id"];
      if (Object.keys(raw).length !== keys.length || keys.some(k => !Object.hasOwn(raw, k))) return;
    } catch { return; }
    const operation = raw.operation as ProtectedMutationOperation;
    const key = raw.idempotency_key;
    const correlation = canonicalId(raw.correlation_id);
    if (raw.version !== 1 || !operations.includes(operation) || typeof key !== "string" || !key.trim() || key.length > 256 || !correlation || typeof raw.correlation_id !== "string") return;
    const envelope = { version: 1 as const, operation, idempotency_key: key, correlation_id: raw.correlation_id };
    if (operation === "apply_dashboard_manifest" || operation === "reconcile_dashboard" || operation === "render_visual_component") {
      if (!composite) return { ...envelope, state: "refused" };
      try { return await composite(peer, operation, raw.payload, key, raw.correlation_id); }
      catch { return { ...envelope, state: "hold" }; }
    }
    const resolvedInput = canonicalGatewayWidgetIntent(operation, raw.payload);
    const typed = resolvedInput ? undefined : canonicalTypedGatewayWidgetRequest(operation, raw.payload);
    if ((!resolvedInput && !typed) || (operation !== "create_view" && operation !== "ensure_dashboard_widget")) return { ...envelope, state: "refused" };
    let intent = resolvedInput;
    let fingerprint = resolvedInput ? fingerprintWidgetIntent(resolvedInput).fingerprint.sha256 : undefined;
    const workerFrame = Buffer.from(JSON.stringify({ version: 1, operation: typed ? TYPED_MUTATION_OPERATION : MUTATION_OPERATION,
      payload: typed ? { ...typed.base, where: typed.where } : intent, idempotency_key: typed ? typed.requestFingerprint : fingerprint, correlation_id: correlation }));
    try {
      const answer = await handler(peer, workerFrame, { operation, key });
      if (answer.correlation_id === correlation && answer.result.kind === "hold" && (answer.result.reason === "policy_denied" || answer.result.reason === "caller_key_refused" || answer.result.reason === "typed_resolution_refused" || answer.result.reason === "unified_admission_refused" || answer.result.reason === "widget_conflict_refused")) {
        const code = answer.result.reason === "typed_resolution_refused" || answer.result.reason === "widget_conflict_refused" ? answer.result.refusalCode : undefined;
        return { ...envelope, state: "refused", ...(typeof code==="string"&&/^[a-z_]{1,80}$/.test(code)?{refusal_code:code}:{}) };
      }
      if (typed) {
        if (answer.request_fingerprint !== typed.requestFingerprint || !answer.resolved_intent) return { ...envelope, state: "hold" };
        fingerprint = fingerprintWidgetIntent(answer.resolved_intent).fingerprint.sha256;
        intent = matchResolvedTypedIntent(typed, answer.resolved_intent, fingerprint);
      }
      if (!intent || !fingerprint) return { ...envelope, state: "hold" };
      if (key !== fingerprint && answer.caller_key_bound !== true) return { ...envelope, state: "hold" };
      if (answer.correlation_id === correlation && answer.result.kind === "hold" && answer.result.reason === "provider_rejected" && answer.result.state === "NO_WRITE")
        return { ...envelope, state:"refused", refusal_code:"provider_rejected_"+answer.result.preflightCode };
      if (answer.correlation_id === correlation && answer.result.kind === "hold" && answer.result.reason === "preflight_refused" && (answer.result.state === "PREPARED" || answer.result.state === "NO_WRITE"))
        return { ...envelope, state: "refused", refusal_code: answer.result.preflightCode };
      if (answer.correlation_id === correlation && answer.result.kind === "hold" && answer.result.reason==="acknowledged_drift" && answer.result.state==="PROVIDER_ACK"){
        const pendingId=canonicalId(answer.result.providerId);
        if(!pendingId)return {...envelope,state:"hold"};
        return {...envelope,state:"hold",hold_code:"dashboard_widget_conflict",receipt_fingerprint:fingerprint,pending_provider_id:uuid(pendingId),
          ...(answer.caller_key_bound?{caller_key_bound:true as const}:{}),...(typed?{resolved_intent:intent,request_fingerprint:typed.requestFingerprint}:{})};
      }
      if (answer.correlation_id === correlation && answer.result.kind === "hold" &&
          (answer.result.reason==="ack_not_confirmed"||answer.result.reason==="verification_not_confirmed"||answer.result.reason==="json_checkpoint_not_confirmed")) {
        const pendingId=canonicalId(answer.result.providerId);
        return {...envelope,state:"hold",receipt_fingerprint:fingerprint,
          hold_code:answer.result.reason==="json_checkpoint_not_confirmed"?"dashboard_widget_checkpoint_pending":"dashboard_widget_coordination_hold",
          ...(pendingId?{pending_provider_id:uuid(pendingId)}:{}),
          ...(answer.caller_key_bound?{caller_key_bound:true as const}:{}),
          ...(typed?{resolved_intent:intent,request_fingerprint:typed.requestFingerprint}:{})};
      }
      if (answer.correlation_id === correlation && answer.result.kind === "verification_pending" && answer.result.state === "PROVIDER_ACK") {
        const pendingId = canonicalId(answer.result.providerId);
        if (!pendingId) return { ...envelope, state: "hold" };
        return { ...envelope, state: "hold", receipt_fingerprint: fingerprint, pending_provider_id: uuid(pendingId),
          ...(answer.caller_key_bound ? { caller_key_bound: true as const } : {}),
          ...(typed ? { resolved_intent: intent, request_fingerprint: typed.requestFingerprint } : {}) };
      }
      if (answer.correlation_id !== correlation || answer.result.kind !== "verified" || answer.result.state !== "VERIFIED") return { ...envelope, state: "hold" };
      const providerId = canonicalId(answer.result.providerId);
      if (!providerId) return { ...envelope, state: "hold" };
      const widget = { id: uuid(providerId), name: intent.name, type: intent.type, dashboard_view_id: intent.view_id, data_source_id: intent.data_source_id };
      // The ledger is keyed by the approved intent fingerprint, not by a
      // synthetic receipt UUID. Arbitrary caller keys require durable binding.
      return { ...envelope, state: "settled", receipt_fingerprint: fingerprint, ...(answer.caller_key_bound ? { caller_key_bound: true as const } : {}), ...(typed ? { resolved_intent: intent, request_fingerprint: typed.requestFingerprint } : {}), result: { ok: true,
        data: operation === "ensure_dashboard_widget" ? { action: answer.result.reused ? "existing" : "created", verified: true, widget } : widget } };
    } catch { return { ...envelope, state: "hold" }; }
  };
}
const unifiedFrameHandlers = new WeakSet<Function>();
// Production bootstrap must use this constructor, not the source-only fixture
// adapter above. A missing, mixed or unbound gate cannot produce a listener.
export function createUnifiedGatewayFrameHandler(handler:ReturnType<typeof createMutationHandler>,composite:ReturnType<typeof createCompositeVisualHandler>){
  if(!isIssuedMutationHandler(handler)||!isIssuedCompositeHandler(composite)||!(handler.unifiedAdmission instanceof UnifiedMutationAdmission)||handler.unifiedAdmission!==composite.unifiedAdmission)throw Error("unified authority required");
  const frame=createGatewayFrameHandler(handler,composite);
  unifiedFrameHandlers.add(frame);
  return frame;
}
// Runtime attestation of the exact strict constructor, not a TypeScript-only
// structural type, mutable flag, caller-supplied symbol or environment switch.
export function isUnifiedGatewayFrameHandler(value:unknown):value is ReturnType<typeof createUnifiedGatewayFrameHandler>{
  return typeof value==="function"&&unifiedFrameHandlers.has(value);
}