import { randomUUID } from "node:crypto";
import { CallerKeyBindings, DashboardWidgetReceipts, UnifiedMutationAdmission, validCallerMutationKey, type CallerKeyOperation, type UnifiedLease } from "../coordination/dashboard-widget-receipts.js";
import { executeWidgetCreate, type WidgetCreateResult } from "../coordination/widget-create-protocol.js";
import { parseWidgetReceiptScope, fingerprintWidgetIntent } from "../coordination/widget-identity.js";
import { canonicalId, parseMutationFrame, parseTypedMutationFrame, matchResolvedTypedIntent, WidgetWhereResolutionError, type WidgetWhereRefusalCode, type WidgetIntent } from "./protocol.js";

// These are trusted host-side dependencies, NOT serialized IPC fields.
// No listener/SCM entrypoint is provided until Windows and provider custody
// are independently established. The in-process interface is not a sandbox.
export type AuthenticatedPipePeer = Readonly<{
  transport: "windows_named_pipe"; remote: boolean; sid: string;
}>;
export type ServiceProvider = Readonly<{
  identity: () => Promise<unknown>;
  createWidget: (intent: WidgetIntent) => Promise<unknown>;
  beforeCreate?: (intent: WidgetIntent) => Promise<string | { existingProviderId: string } | undefined>;
  preflightTyped?: (intent:WidgetIntent)=>Promise<string|undefined>;
  reconcileVerified?: true;
  resolveWhere?: (intent: WidgetIntent, where: Readonly<Record<string, unknown>>) => Promise<unknown>;
  verifyWidget: (id: string, intent: WidgetIntent) => Promise<boolean>;
  verifyWidgetDetail?: (id:string,intent:WidgetIntent)=>Promise<boolean|string>;
}>;
export type ServicePolicy = Readonly<{
  gatewaySid: string; workspaceId: string; principalId: string;
  dashboardId: string; dataSourceId: string;
  approvedIntentFingerprints: readonly string[];
}>;
type Denial = "invalid_frame" | "unauthorized_peer" | "policy_denied" |
  "identity_unavailable" | "identity_mismatch" | "service_unavailable" | "caller_key_refused" | "typed_resolution_refused" | "unified_admission_refused" | "widget_conflict_refused";
export type MutationResponse = Readonly<{
  correlation_id?: string;
  caller_key_bound?: true;
  resolved_intent?: WidgetIntent;
  request_fingerprint?: string;
  result: WidgetCreateResult | { kind: "hold"; reason: Denial; refusalCode?: string };
}>;
const sid = /^S-1-5-80-(?:[0-9]{1,10}-){4}[0-9]{1,10}$/;
const hash = /^[a-f0-9]{64}$/;
const issuedMutationHandlers = new WeakSet<Function>();
export function isIssuedMutationHandler(value:unknown):value is ReturnType<typeof createMutationHandler>{return typeof value==="function"&&issuedMutationHandlers.has(value);}
export function createMutationHandler(deps: Readonly<{
  policy: ServicePolicy; provider: ServiceProvider;
  ledger: DashboardWidgetReceipts; timeoutMs?: number;
  callerKeys?: CallerKeyBindings;
  unifiedAdmission?: UnifiedMutationAdmission;
}>) {
  const { policy, provider, ledger, callerKeys, unifiedAdmission } = deps;
  if(unifiedAdmission!==undefined&&(!(unifiedAdmission instanceof UnifiedMutationAdmission)||!unifiedAdmission.matchesWidgetStores(ledger,callerKeys)))throw Error("unified widget binding mismatch");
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
  const beforeCreate = provider.beforeCreate?.bind(provider);
  const preflightTyped=provider.preflightTyped?.bind(provider);
  const reconcileVerified = provider.reconcileVerified === true;
  const resolveWhere = provider.resolveWhere?.bind(provider);
  const verify = provider.verifyWidget.bind(provider);
  const verifyDetail=provider.verifyWidgetDetail?.bind(provider)??verify;
  const handler = async (peer: AuthenticatedPipePeer | undefined, frame: Uint8Array,
    caller?: Readonly<{ key: string; operation: CallerKeyOperation }>): Promise<MutationResponse> => {
    if (!peer || peer.transport !== "windows_named_pipe" || peer.remote !== false || peer.sid !== gatewaySid)
      return { result: { kind: "hold", reason: "unauthorized_peer" } };
    const request = parseMutationFrame(frame), typed = request ? undefined : parseTypedMutationFrame(frame, caller?.operation);
    if (!request && !typed) return { result: { kind: "hold", reason: "invalid_frame" } };
    const correlation_id = request?.correlation_id ?? typed!.correlation_id;
    let payload = request?.payload ?? typed!.request.base;
    let idempotency_key = request?.idempotency_key;
    const deny = (reason: Denial, refusalCode?: string): MutationResponse => ({ correlation_id, result: { kind: "hold", reason, ...(refusalCode ? { refusalCode } : {}) } });
    if (payload.view_id !== dashboardId || payload.data_source_id !== dataSourceId ||
        (idempotency_key !== undefined && !approved.has(idempotency_key))) return deny("policy_denied");
    if (!(ledger instanceof DashboardWidgetReceipts)) return deny("service_unavailable");
    if (callerKeys !== undefined && (!(callerKeys instanceof CallerKeyBindings) || !caller)) return deny("caller_key_refused");
    if (typed && (!callerKeys || !caller || !resolveWhere)) return deny("typed_resolution_refused");
    if (caller && (!validCallerMutationKey(caller.key) || (caller.operation !== "create_view" && caller.operation !== "ensure_dashboard_widget") ||
        (callerKeys === undefined && caller.key !== idempotency_key))) return deny("caller_key_refused");
    let authenticatedIdentity: unknown;
    let unifiedLease: UnifiedLease | undefined;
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
      // Resolve typed requests only after authenticated identity/target checks.
      if (typed && resolveWhere) {
        if(unifiedAdmission&&caller&&!unifiedAdmission.canResolveWidget(scope,caller.key,caller.operation))return deny("unified_admission_refused");
        if(preflightTyped&&(!unifiedAdmission||!caller||!unifiedAdmission.seenCallerOperation(scope,caller.key,caller.operation))){
          let checkTimer:ReturnType<typeof setTimeout>|undefined;
          try{
            const code=await Promise.race([Promise.resolve().then(()=>preflightTyped(payload)),new Promise<string>(resolve=>{checkTimer=setTimeout(()=>resolve("dashboard_layout_unavailable"),timeoutMs);})]);
            if(code)return deny("widget_conflict_refused",code);
          }catch{return deny("widget_conflict_refused","dashboard_layout_unavailable");}
          finally{if(checkTimer!==undefined)clearTimeout(checkTimer);}
        }
        let resolutionTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          const candidate = await Promise.race([
            Promise.resolve().then(() => resolveWhere(typed.request.base, typed.request.where)),
            new Promise<never>((_, reject) => { resolutionTimer = setTimeout(() => reject(Error("schema deadline")), timeoutMs); }),
          ]);
          const fp = fingerprintWidgetIntent(candidate).fingerprint.sha256;
          const resolved = matchResolvedTypedIntent(typed.request, candidate, fp);
          if (!resolved || !approved.has(fp)) return deny("typed_resolution_refused");
          payload = resolved; idempotency_key = fp;
        } catch (err) { return deny("typed_resolution_refused", err instanceof WidgetWhereResolutionError ? err.code : undefined); }
        finally { if (resolutionTimer !== undefined) clearTimeout(resolutionTimer); }
      }
      if (!idempotency_key || !approved.has(idempotency_key)) return deny("policy_denied");
      if(unifiedAdmission&&caller){
        const {key,fingerprint}=fingerprintWidgetIntent(payload);
        const previous=ledger.inspect(scope,key);
        if(previous.kind==="observed"&&previous.receipt.state==="VERIFIED"){
          const changed=previous.receipt.fingerprint.sha256!==fingerprint.sha256;
          const original=unifiedAdmission.seenCallerOperation(scope,caller.key,caller.operation);
          if(changed||(!original&&beforeCreate)){
            let code:string|undefined=changed?"dashboard_widget_conflict":undefined,conflictTimer:ReturnType<typeof setTimeout>|undefined;
            try{
              if(beforeCreate){
                const result=await Promise.race([Promise.resolve().then(()=>beforeCreate(payload)),new Promise<string>(resolve=>{conflictTimer=setTimeout(()=>resolve("dashboard_layout_unavailable"),timeoutMs);})]);
                if(typeof result==="string")code=result;
                else if(!result||result.existingProviderId!==previous.receipt.providerId||changed||caller.operation==="create_view")code="dashboard_widget_conflict";
              }
            }catch{code="dashboard_layout_unavailable";}finally{if(conflictTimer!==undefined)clearTimeout(conflictTimer);}
            if(code)return deny("widget_conflict_refused",code);
          }
        }
      }
      if(unifiedAdmission){
        if(!caller)return deny("unified_admission_refused");
        unifiedLease=unifiedAdmission.admit(scope,caller.key,caller.operation,idempotency_key);
        if(!unifiedLease){
          if(!unifiedAdmission.seenExactSubmission(scope,caller.key,caller.operation,idempotency_key)){
            // Read-only capacity diagnostics do not grant mutation admission.
            if(caller.operation==="create_view"&&!typed&&preflightTyped){
              let timer:ReturnType<typeof setTimeout>|undefined;
              try{
                const code=await Promise.race([Promise.resolve().then(()=>preflightTyped(payload)),new Promise<undefined>(resolve=>{timer=setTimeout(()=>resolve(undefined),timeoutMs);})]);
                if(code==="dashboard_full"||code==="dashboard_row_full"||code==="invalid_dashboard_row")return deny("widget_conflict_refused",code);
              }catch{}finally{if(timer!==undefined)clearTimeout(timer);}
            }
            return deny("unified_admission_refused");
          }
          const {key,fingerprint}=fingerprintWidgetIntent(payload);
          if(unifiedAdmission.reconcileWidgetNoWrite(scope,caller.key,caller.operation,key,fingerprint))return deny("unified_admission_refused");
          const ack=unifiedAdmission.acknowledgedWidget(scope,caller.key,caller.operation,key,fingerprint);
          if(!ack)return deny("service_unavailable");
          if(!unifiedAdmission.acknowledgeRecoveredWidget(scope,caller.key,caller.operation,key,fingerprint,ack.providerId))
            return {correlation_id,result:{kind:"hold",reason:"json_checkpoint_not_confirmed",state:"PROVIDER_ACK",providerId:ack.providerId},caller_key_bound:true,...(typed?{resolved_intent:payload,request_fingerprint:typed.request.requestFingerprint}:{})};
          // No SEND path is reachable during reconciliation. A late read
          // cannot settle a timed-out request or create another provider view.
          let readTimer:ReturnType<typeof setTimeout>|undefined,observed:boolean|string=false;
          try{
            observed=await Promise.race([Promise.resolve().then(()=>verifyDetail(ack.providerId,payload)),new Promise<boolean>(resolve=>{readTimer=setTimeout(()=>resolve(false),timeoutMs);})]);
          }catch{}finally{if(readTimer!==undefined)clearTimeout(readTimer);}
          const result:WidgetCreateResult=observed===true&&unifiedAdmission.settleAcknowledgedWidget(scope,caller.key,caller.operation,key,fingerprint,ack.providerId)
            ? {kind:"verified",state:"VERIFIED",providerId:ack.providerId,reused:true}
            : typeof observed==="string"&&observed.startsWith("dashboard_widget_conflict")
              ? {kind:"hold",reason:"acknowledged_drift",state:"PROVIDER_ACK",providerId:ack.providerId,preflightCode:observed}
              : {kind:"verification_pending",state:"PROVIDER_ACK",providerId:ack.providerId};
          return {correlation_id,result,caller_key_bound:true,...(typed?{resolved_intent:payload,request_fingerprint:typed.request.requestFingerprint}:{})};
        }
      }
      if (callerKeys && caller && callerKeys.bind(scope, caller.key, caller.operation, idempotency_key) !== "bound") return deny("caller_key_refused");
    } catch { return deny("identity_mismatch"); }
    try {
      const checkNative = beforeCreate ? async (intent: WidgetIntent) => {
        const observed = await beforeCreate(intent);
        // create_view is always CREATE semantics. Only ensure_dashboard_widget
        // may adopt a separately verified existing Dashboard membership.
        return caller?.operation === "ensure_dashboard_widget" || !observed || typeof observed === "string"
          ? observed : "dashboard_widget_conflict";
      } : undefined;
      const guardedCheck = typed && resolveWhere ? async (intent: WidgetIntent) => {
        try {
          const resolved = await resolveWhere(typed.request.base, typed.request.where);
          if (!matchResolvedTypedIntent(typed.request, resolved, idempotency_key)) return "view_filter_schema_unavailable";
        } catch { return "view_filter_schema_unavailable"; }
        return checkNative?.(intent);
      } : checkNative;
      const guardedCreate = unifiedAdmission ? async (intent: WidgetIntent) => {
        if(!unifiedLease||!unifiedAdmission.active(unifiedLease))throw Error("unified send permit absent");
        return create(intent);
      } : create;
      const result = await executeWidgetCreate({ ledger, authenticatedIdentity,
        intent: payload, owner: unifiedLease?.owner ?? randomUUID(), timeoutMs, create: guardedCreate, verify, beforeCreate: guardedCheck, reconcileVerified: reconcileVerified && caller?.operation === "ensure_dashboard_widget",
        onProviderAck: unifiedAdmission ? async (providerId) => {
          const {key,fingerprint}=fingerprintWidgetIntent(payload);
          if(!caller||!unifiedLease||!unifiedAdmission.acknowledgeWidget(unifiedLease,key,fingerprint,caller.key,providerId))throw Error("parent acknowledgment not confirmed");
        } : undefined });
      if(unifiedAdmission&&result.kind==="hold"&&((result.reason==="preflight_refused"&&result.state==="PREPARED")||(result.reason==="provider_rejected"&&result.state==="NO_WRITE"))){
        const resolved=fingerprintWidgetIntent(payload);
        if(!caller||!unifiedLease||!unifiedAdmission.settleWidgetNoWrite(unifiedLease,resolved.key,resolved.fingerprint,caller.key))return deny("service_unavailable");
        return {correlation_id,result:{...result,state:"NO_WRITE"},caller_key_bound:true,...(typed?{resolved_intent:payload,request_fingerprint:typed.request.requestFingerprint}:{})};
      }
      if(unifiedAdmission&&result.kind==="verified"){
        const resolved=fingerprintWidgetIntent(payload);
        if(!unifiedLease||!unifiedAdmission.settleWidget(unifiedLease,resolved.key,resolved.fingerprint,result.providerId,result.reused===true))
          return {correlation_id,result:{kind:"verification_pending",state:"PROVIDER_ACK",providerId:result.providerId},caller_key_bound:true,...(typed?{resolved_intent:payload,request_fingerprint:typed.request.requestFingerprint}:{})};
      }
      return { correlation_id, result, ...(callerKeys && caller ? { caller_key_bound: true as const } : {}), ...(typed ? { resolved_intent: payload, request_fingerprint: typed.request.requestFingerprint } : {}) };
    } catch { return deny("service_unavailable"); }
  };
  // Serialize competing widget requests within this authenticated worker.
  // The durable admission gate remains authoritative across workers and
  // other operation families. Expired queue entries never enter the handler.
  let tail:Promise<void>=Promise.resolve();
  const queuedHandler=async(peer:AuthenticatedPipePeer|undefined,frame:Uint8Array,caller?:Readonly<{key:string;operation:CallerKeyOperation}>):Promise<MutationResponse>=>{
    if(!unifiedAdmission||!peer||peer.transport!=="windows_named_pipe"||peer.remote!==false||peer.sid!==gatewaySid)
      return handler(peer,frame,caller);
    const parsed=parseMutationFrame(frame)??parseTypedMutationFrame(frame,caller?.operation);
    if(!parsed)return handler(peer,frame,caller);
    const previous=tail;
    let release!:()=>void;
    const slot=new Promise<void>(resolve=>{release=resolve;});
    tail=previous.then(()=>slot);
    let timer:ReturnType<typeof setTimeout>|undefined;
    const waitMs=Math.min(timeoutMs,5000),deadline=performance.now()+waitMs;
    try{
      const ready=await Promise.race([previous.then(()=>true),new Promise<boolean>(resolve=>{timer=setTimeout(()=>resolve(false),waitMs);})]);
      if(!ready||performance.now()>deadline)return {correlation_id:parsed.correlation_id,result:{kind:"hold",reason:"unified_admission_refused"}};
      return await handler(peer,frame,caller);
    }finally{if(timer!==undefined)clearTimeout(timer);release();}
  };
  const issued=Object.freeze(Object.assign(queuedHandler,{unifiedAdmission}));
  issuedMutationHandlers.add(issued);
  return issued;
}
