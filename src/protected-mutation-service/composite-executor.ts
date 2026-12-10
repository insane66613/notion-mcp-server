import { createHash } from "node:crypto";
import { CompositeMutationReceipts, type CompositeEffect, type CompositeOperation, type ReceiptScope, type UnifiedLease } from "../coordination/dashboard-widget-receipts.js";
import { stableStringify } from "../utils/stable-json.js";
import { canonicalId } from "./protocol.js";

export type CompositePhase = Readonly<{
  kind: string; descriptor: string;
  // Trusted worker-owned callbacks, never IPC-supplied functions.
  beforeSend?: (prior: readonly CompositeEffect[]) => Promise<boolean>;
  send: (prior: readonly CompositeEffect[]) => Promise<unknown>;
  verify: (id: string, prior: readonly CompositeEffect[]) => Promise<boolean>;
}>;
export type CompositeExecution = { kind: "verified"; receiptId: string; effects: readonly CompositeEffect[] } |
  { kind: "hold"; stage: "admission" | "preflight" | "start" | "send" | "ack" | "verify"; receiptId?: string; effects: readonly CompositeEffect[] };
export function compositeDigest(value: unknown): string {
  return createHash("sha256").update("notionawkoy:composite:v1\0").update(stableStringify(value)).digest("hex");
}
async function bounded<T>(callback: () => Promise<T>, ms: number): Promise<{ ok: true; value: T } | { ok: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return { ok: true, value: await Promise.race([Promise.resolve().then(callback), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error("phase deadline")), ms); })]) }; }
  catch { return { ok: false }; } finally { if (timer !== undefined) clearTimeout(timer); }
}
export async function executeComposite(deps: { store: CompositeMutationReceipts; scope: ReceiptScope; key: string; operation: CompositeOperation; fingerprint: string; phases: readonly CompositePhase[]; timeoutMs: number; active?: () => boolean; parent?: UnifiedLease }): Promise<CompositeExecution> {
  const effects: CompositeEffect[] = [];
  const snapshot = () => Object.freeze(effects.map(e => Object.freeze({ ...e })));
  const hold = (stage: Extract<CompositeExecution,{kind:"hold"}>["stage"], receiptId?: string): CompositeExecution => ({ kind: "hold", stage, ...(receiptId ? { receiptId } : {}), effects: snapshot() });
  const { store, key, operation, fingerprint, timeoutMs } = deps;
  if (!(store instanceof CompositeMutationReceipts) || !Number.isSafeInteger(timeoutMs) || timeoutMs<1 || timeoutMs>60000 || !Array.isArray(deps.phases) || deps.phases.length<1 || deps.phases.length>64) return hold("admission");
  const phases = deps.phases.map(p => Object.freeze({ kind:p.kind, descriptor:p.descriptor, beforeSend:p.beforeSend, send:p.send, verify:p.verify }));
  if(phases.some(p=>!(/^[a-z_]{1,64}$/).test(p.kind)||!(/^[a-f0-9]{64}$/).test(p.descriptor)||typeof p.send!=="function"||typeof p.verify!=="function"||(p.beforeSend!==undefined&&typeof p.beforeSend!=="function")))return hold("admission");
  const plan=phases.map(p=>({kind:p.kind,descriptor:p.descriptor}));
  const lease=store.admit(deps.scope,key,operation,fingerprint,plan,deps.parent);
  if(!lease)return hold("admission");
  for(const [index,phase] of phases.entries()) {
    const prior=snapshot();
    if(phase.beforeSend){
      const checked=await bounded(()=>phase.beforeSend!(prior),timeoutMs);
      if(!checked.ok||checked.value!==true)return hold("preflight",lease.receiptId);
    }
    if((deps.active&&!deps.active())||!store.start(lease,index))return hold("start",lease.receiptId);
    const response=await bounded(()=>{if(deps.active&&!deps.active())throw Error("unified send permit absent");return phase.send(prior);},timeoutMs);
    const id=response.ok?canonicalId(response.value):undefined;
    if(!id){store.ambiguous(lease,index);return hold("send",lease.receiptId);}
    const effect=Object.freeze({phase:phase.kind,id});
    // Retain observed ID even if ACK persistence fails, but never advance.
    effects.push(effect);
    if(!store.acknowledge(lease,index,effect))return hold("ack",lease.receiptId);
    const verified=await bounded(()=>phase.verify(id,prior),timeoutMs);
    if(!verified.ok||verified.value!==true||!store.verify(lease,index))return hold("verify",lease.receiptId);
  }
  return {kind:"verified",receiptId:lease.receiptId,effects:snapshot()};
}