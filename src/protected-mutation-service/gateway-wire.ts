import type { ProtectedMutationReply, ProtectedMutationOperation } from "../coordination/protected-mutation-client.js";
import { canonicalId, MAX_MUTATION_FRAME_BYTES, minimalGatewayWidgetIntent, MUTATION_OPERATION } from "./protocol.js";
import type { AuthenticatedPipePeer, createMutationHandler } from "./service.js";

const operations: readonly ProtectedMutationOperation[] = ["create_view", "ensure_dashboard_widget", "apply_dashboard_manifest", "reconcile_dashboard", "render_visual_component"];
const uuid = (id: string) => `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;

// Service-side frame adapter only. The native host must authenticate both
// endpoints and pass peer metadata obtained from the actual Windows token.
// This module never chooses a transport, creates a listener or reads secrets.
export function createGatewayFrameHandler(handler: ReturnType<typeof createMutationHandler>) {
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
    const intent = minimalGatewayWidgetIntent(operation, raw.payload, key);
    if (!intent) return { ...envelope, state: "refused" };
    const workerFrame = Buffer.from(JSON.stringify({ version: 1, operation: MUTATION_OPERATION, payload: intent, idempotency_key: key, correlation_id: correlation }));
    try {
      const answer = await handler(peer, workerFrame);
      if (answer.correlation_id !== correlation || answer.result.kind !== "verified" || answer.result.state !== "VERIFIED") return { ...envelope, state: "hold" };
      const providerId = canonicalId(answer.result.providerId);
      if (!providerId) return { ...envelope, state: "hold" };
      const widget = { id: uuid(providerId), name: intent.name, type: intent.type, dashboard_view_id: intent.view_id, data_source_id: intent.data_source_id };
      // The ledger is keyed by the approved intent fingerprint, not by a
      // synthetic receipt UUID. The original caller key is exactly that hash.
      return { ...envelope, state: "settled", receipt_fingerprint: key, result: { ok: true,
        data: operation === "ensure_dashboard_widget" ? { action: "created", verified: true, widget } : widget } };
    } catch { return { ...envelope, state: "hold" }; }
  };
}