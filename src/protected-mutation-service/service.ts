import { randomUUID } from "node:crypto";
import { CallerKeyBindings, DashboardWidgetReceipts, validCallerMutationKey, type CallerKeyOperation } from "../coordination/dashboard-widget-receipts.js";
import { executeWidgetCreate, type WidgetCreateResult } from "../coordination/widget-create-protocol.js";
import { parseWidgetReceiptScope } from "../coordination/widget-identity.js";
import { canonicalId, parseMutationFrame, type WidgetIntent } from "./protocol.js";

// These are trusted host-side dependencies, NOT serialized IPC fields.
// No listener/SCM entrypoint is provided until Windows and provider custody
// are independently established. The in-process interface is not a sandbox.
export type AuthenticatedPipePeer = Readonly<{
  transport: "windows_named_pipe"; remote: boolean; sid: string;
}>;
export type ServiceProvider = Readonly<{
  identity: () => Promise<unknown>;
  createWidget: (intent: WidgetIntent) => Promise<unknown>;
  verifyWidget: (id: string, intent: WidgetIntent) => Promise<boolean>;
}>;
export type ServicePolicy = Readonly<{
  gatewaySid: string; workspaceId: string; principalId: string;
  dashboardId: string; dataSourceId: string;
  approvedIntentFingerprints: readonly string[];
}>;
type Denial = "invalid_frame" | "unauthorized_peer" | "policy_denied" |
  "identity_unavailable" | "identity_mismatch" | "service_unavailable" | "caller_key_refused";
export type MutationResponse = Readonly<{
  correlation_id?: string;
  caller_key_bound?: true;
  result: WidgetCreateResult | { kind: "hold"; reason: Denial };
}>;
const sid = /^S-1-5-80-(?:[0-9]{1,10}-){4}[0-9]{1,10}$/;
const hash = /^[a-f0-9]{64}$/;
export function createMutationHandler(deps: Readonly<{
  policy: ServicePolicy; provider: ServiceProvider;
  ledger: DashboardWidgetReceipts; timeoutMs?: number;
  callerKeys?: CallerKeyBindings;
}>) {
  const { policy, provider, ledger, callerKeys } = deps;
  const gatewaySid = policy.gatewaySid;
  const workspaceId = canonicalId(policy.workspaceId);
  const principalId = canonicalId(policy.principalId);
  const dashboardId = canonicalId(policy.dashboardId);
  const dataSourceId = canonicalId(policy.dataSourceId);
  const approved = new Set(policy.approvedIntentFingerprints);
  const timeoutMs = deps.timeoutMs ?? 20_000;
  if (!sid.test(gatewaySid) || !workspaceId || !principalId || !dashboardId ||
      !dataSourceId || !approved.size || approved.size > 256 ||
      [...approved].some(value => !hash.test(value)) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000)
    throw Error("invalid protected mutation policy");
  // Capture methods and policy once; no caller callbacks, credentials,
  // provider identity assertions or provider acknowledgments are accepted.
  const identity = provider.identity.bind(provider);
  const create = provider.createWidget.bind(provider);
  const verify = provider.verifyWidget.bind(provider);
  return async (peer: AuthenticatedPipePeer | undefined, frame: Uint8Array,
    caller?: Readonly<{ key: string; operation: CallerKeyOperation }>): Promise<MutationResponse> => {
    if (!peer || peer.transport !== "windows_named_pipe" || peer.remote !== false || peer.sid !== gatewaySid)
      return { result: { kind: "hold", reason: "unauthorized_peer" } };
    const request = parseMutationFrame(frame);
    if (!request) return { result: { kind: "hold", reason: "invalid_frame" } };
    const { correlation_id, payload, idempotency_key } = request;
    const deny = (reason: Denial): MutationResponse => ({ correlation_id, result: { kind: "hold", reason } });
    if (payload.view_id !== dashboardId || payload.data_source_id !== dataSourceId ||
        !approved.has(idempotency_key)) return deny("policy_denied");
    if (!(ledger instanceof DashboardWidgetReceipts)) return deny("service_unavailable");
    if (callerKeys !== undefined && (!(callerKeys instanceof CallerKeyBindings) || !caller)) return deny("caller_key_refused");
    if (caller && (!validCallerMutationKey(caller.key) || (caller.operation !== "create_view" && caller.operation !== "ensure_dashboard_widget") ||
        (callerKeys === undefined && caller.key !== idempotency_key))) return deny("caller_key_refused");
    let authenticatedIdentity: unknown;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      authenticatedIdentity = structuredClone(await Promise.race([
        Promise.resolve().then(identity),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error("identity deadline")), timeoutMs);
        }),
      ]));
    } catch { return deny("identity_unavailable"); }
    finally { if (timer !== undefined) clearTimeout(timer); }
    try {
      const scope = parseWidgetReceiptScope(authenticatedIdentity);
      if (scope.workspaceId !== workspaceId || scope.principalId !== principalId)
        return deny("identity_mismatch");
      if (callerKeys && caller && callerKeys.bind(scope, caller.key, caller.operation, idempotency_key) !== "bound")
        return deny("caller_key_refused");
    } catch { return deny("identity_mismatch"); }
    try {
      const result = await executeWidgetCreate({ ledger, authenticatedIdentity,
        intent: payload, owner: randomUUID(), timeoutMs, create, verify });
      return { correlation_id, result, ...(callerKeys && caller ? { caller_key_bound: true as const } : {}) };
    } catch { return deny("service_unavailable"); }
  };
}
