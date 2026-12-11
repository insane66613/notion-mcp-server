import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { CallerKeyBindings, DashboardWidgetReceipts, CompositeMutationReceipts, UnifiedMutationAdmission, type LedgerOptions, type FrozenLegacyFence } from "../src/coordination/dashboard-widget-receipts.js";
import { fingerprintWidgetIntent } from "../src/coordination/widget-identity.js";
import { createMutationHandler } from "../src/protected-mutation-service/service.js";
import { createCompositeVisualHandler, compositeRequestFingerprint } from "../src/protected-mutation-service/composite-visual.js";
import { createGatewayFrameHandler } from "./fixtures/pr39-legacy-gateway-wire.js";
import { createUnifiedGatewayFrameHandler, isUnifiedGatewayFrameHandler } from "../src/protected-mutation-service/gateway-wire.js";
import { runTrustedStdioWorker } from "../src/protected-mutation-service/trusted-stdio.js";
import { Readable, PassThrough } from "node:stream";
import { createProtectedMutationClient } from "../src/coordination/protected-mutation-client.js";
import { executeComposite, compositeDigest } from "../src/protected-mutation-service/composite-executor.js";
const uid=()=>randomUUID().replace(/-/g,"");
const workspaceId=uid(),principalId=uid(),dashboard=uid(),source=uid(),page=uid(),providerId=uid(),scope={workspaceId,principalId};
const intent={view_id:dashboard,data_source_id:source,name:"Unified widget",type:"table" as const};
const otherIntent={...intent,name:"Second widget"};
const fp=fingerprintWidgetIntent(intent),fp2=fingerprintWidgetIntent(otherIntent);
const peer={transport:"windows_named_pipe" as const,remote:false,sid:"S-1-5-80-100-200-300-400-500"};
const identity={object:"user",type:"bot",id:principalId,bot:{workspace_id:workspaceId}};
const visual={component_type:"kpi_card",props:{component_id:"one",title:"Metrics",cards:[{label:"Verified",value:14,status:"ok"}]},attach_to_page_id:page};
const visualFp=compositeRequestFingerprint("render_visual_component",visual);
const salt="fixture-salt-012345678901234567890123456789";
const legacyKey=createHmac("sha256",salt).update("historical-key").digest("hex");
function setup(state="completed",phaseStatus="response_verified",claim=false,omitClaims=false){
  const dir=realpathSync.native(mkdtempSync(path.join(tmpdir(),"unified-admission-"))),handles:Array<{close():void}>=[];
  const options=(name:string,mode:LedgerOptions["mode"]="open"):LedgerOptions=>({databasePath:path.join(dir,name),mode,verifyLocalPath:f=>path.dirname(f)===dir,verifyScope:s=>s.workspaceId===workspaceId&&s.principalId===principalId});
  const legacyPath=path.join(dir,"legacy.json");
  const legacy={version:1,hash_salt:salt,entries:{[legacyKey]:{key_hash:legacyKey,operation:"ensure_dashboard_widget",state,downstream_write_attempted:true,downstream_write_count:1,operation_result_ok:true,updated_at:"2026-12-10T00:00:00Z",attempts:[{receipt_id:uid()}],submitted_attempt_count:1,effect_identifiers:[uid()],phase_progress:{1:{status:phaseStatus}}}},...(!omitClaims?{target_claims:claim?{"claim":legacyKey}:{}}:{})};
  const raw=Buffer.from(JSON.stringify(legacy,null,2)+"\n");writeFileSync(legacyPath,raw);
  const proof:FrozenLegacyFence={databasePath:legacyPath,sha256:createHash("sha256").update(raw).digest("hex"),count:1,verifyLocalPath:options("legacy.json").verifyLocalPath,verifyComplete:()=>true};
  const openChildren=(mode:LedgerOptions["mode"])=>{const w=DashboardWidgetReceipts.open(options("widget.sqlite",mode)),k=CallerKeyBindings.open(options("key.sqlite",mode)),c=CompositeMutationReceipts.open(options("composite.sqlite",mode));if(w.kind!=="opened"||k.kind!=="opened"||c.kind!=="opened")throw Error("child open");handles.push(w.ledger,k.store,c.store);return {widgets:w.ledger,keys:k.store,composites:c.store,legacy:proof};};
  const stores=openChildren("initialize");
  const openGate=(mode:LedgerOptions["mode"],children=stores,host?:Parameters<typeof UnifiedMutationAdmission.open>[2])=>{const r=UnifiedMutationAdmission.open(options("gate.sqlite",mode),children,host);if(r.kind!=="opened")throw Error("gate open");handles.push(r.admission);return r.admission;};
  let gate:UnifiedMutationAdmission;
  try {gate=openGate("initialize");}
  catch(error){for(const h of handles.reverse())h.close();rmSync(dir,{recursive:true,force:true});throw error;}
  const widgetHandler=(admission:UnifiedMutationAdmission|undefined,create=vi.fn(async()=>providerId),verify=vi.fn(async()=>true),beforeCreate?:()=>Promise<string|{existingProviderId:string}|undefined>)=>createMutationHandler({policy:{gatewaySid:peer.sid,workspaceId,principalId,dashboardId:dashboard,dataSourceId:source,approvedIntentFingerprints:[fp.fingerprint.sha256,fp2.fingerprint.sha256]},provider:{identity:async()=>identity,createWidget:create,verifyWidget:verify,...(beforeCreate?{beforeCreate}:{})},ledger:stores.widgets,callerKeys:stores.keys,unifiedAdmission:admission,timeoutMs:1000});
  const compositeHandler=(admission:UnifiedMutationAdmission|undefined)=>createCompositeVisualHandler({policy:{gatewaySid:peer.sid,workspaceId,principalId,pageId:page,allowTrustedHtml:true,approvedRequestFingerprints:[visualFp],approvedPrimitives:["upload_file","append_blocks","update_block"]},store:stores.composites,credential:"fixture-not-live",unifiedAdmission:admission,timeoutMs:1000});
  const rows=()=>{const d=new DatabaseSync(options("gate.sqlite").databasePath,{readOnly:true});try{return d.prepare("SELECT state,operation,effect_id FROM unified_jobs ORDER BY rowid").all();}finally{d.close();}};
  return {dir,options,stores,gate,proof,openChildren,openGate,widgetHandler,compositeHandler,rows,dispose(){vi.unstubAllGlobals();for(const h of handles.reverse())h.close();rmSync(dir,{recursive:true,force:true});}};
}
const response=(x:unknown)=>new Response(JSON.stringify(x),{status:200,headers:{"content-type":"application/json"}});
function fakeComposite(uncertain=false){const writes:string[]=[],uploads=new Map<string,any>(),blocks=new Map<string,any>();vi.stubGlobal("fetch",vi.fn(async(input:string|URL,init?:RequestInit)=>{const route=new URL(input).pathname,method=init?.method;
  if(route==="/v1/users/me")return response(identity);if(route==="/v1/pages/"+page)return response({id:page});if(method==="GET"&&route===`/v1/blocks/${page}/children`)return response({results:[...blocks.values()],has_more:false});
  if(method==="POST"&&route==="/v1/file_uploads"){writes.push("create");const b=JSON.parse(String(init?.body)),id=uid(),u={id,status:"pending",filename:b.filename,content_type:b.content_type};uploads.set(id,u);return response(u);}
  const u=/^\/v1\/file_uploads\/([^/]+)(\/send)?$/.exec(route);if(u){const a=uploads.get(u[1]);if(u[2]){writes.push("send");a.status="uploaded";}return response(a);}
  if(method==="PATCH"&&route===`/v1/blocks/${page}/children`){writes.push("append");const id=uid(),block={id,type:"embed",parent:{page_id:page},embed:JSON.parse(String(init?.body)).children[0].embed};blocks.set(id,uncertain?{...block,embed:{...block.embed,file_upload:undefined,type:"file",file:{url:"https://example.invalid/signed"}}}:block);return response({results:[block]});}
  if(method==="GET"&&route.startsWith("/v1/blocks/"))return response(blocks.get(route.split("/").at(-1)!));throw Error("unexpected fixture route");}));return writes;}
const makeClient=(f:ReturnType<typeof setup>,create?:()=>Promise<unknown>,verify?:()=>Promise<boolean>)=>{const frame=createUnifiedGatewayFrameHandler(f.widgetHandler(f.gate,create as any,verify as any),f.compositeHandler(f.gate));return createProtectedMutationClient(r=>frame(peer,Buffer.from(JSON.stringify(r))),10000);};

describe("unified worker admission",()=>{
  it("refuses historical evidence without an explicit target-claims inventory",()=>{
    let opened:ReturnType<typeof setup>|undefined;
    try {expect(()=>{opened=setup("completed","response_verified",false,true);}).toThrow("gate open");}
    finally {opened?.dispose();}
  });
  it("commits a verified existing Dashboard widget without CREATE and releases unified admission",async()=>{
    const f=setup();const create=vi.fn(async()=>providerId);const verify=vi.fn(async()=>true);
    try {
      const widget=f.widgetHandler(f.gate,create,verify,async()=>({existingProviderId:providerId}));
      const frame=createUnifiedGatewayFrameHandler(widget,f.compositeHandler(f.gate));
      const client=createProtectedMutationClient(r=>frame(peer,Buffer.from(JSON.stringify(r))),10000);
      expect(await client("ensure_dashboard_widget",intent,"adopt-existing")).toMatchObject({ok:true,data:{action:"existing",verified:true}});
      expect(create).not.toHaveBeenCalled();
      expect(verify).toHaveBeenCalledTimes(1);
      expect(f.stores.widgets.inspect(scope,fp.key)).toMatchObject({kind:"observed",receipt:{state:"VERIFIED",providerId}});
      expect(f.rows()).toMatchObject([{state:"VERIFIED",operation:"ensure_dashboard_widget"}]);
      expect(f.gate.admit(scope,"next-action","render_visual_component",visualFp)).toBeDefined();
    } finally {f.dispose();}
  });
  it("serializes independent connections and retains the crash fence across reopen",()=>{const f=setup();try{const lease=f.gate.admit(scope,"one","create_view",fp.fingerprint.sha256)!;expect(lease).toBeDefined();const other=f.openGate("open",f.openChildren("open"));expect(other.admit(scope,"two","render_visual_component",visualFp)).toBeUndefined();f.gate.close();expect(other.admit(scope,"three","ensure_dashboard_widget",fp2.fingerprint.sha256)).toBeUndefined();expect(f.rows()).toEqual([{state:"ACTIVE",operation:"create_view",effect_id:null}]);}finally{f.dispose();}});
  it("refuses historical HMAC keys across operations, and blocks unresolved legacy entries and phases",()=>{const f=setup();try{expect(f.gate.admit(scope,"historical-key","render_visual_component",visualFp)).toBeUndefined();expect(f.rows()).toEqual([]);}finally{f.dispose();}for(const args of [["indeterminate","response_verified",false],["completed","started",false],["completed","response_verified",true]] as const){const g=setup(...args);try{expect(g.gate.admit(scope,"fresh","create_view",fp.fingerprint.sha256)).toBeUndefined();expect(g.rows()).toEqual([]);}finally{g.dispose();}}});
  it("blocks preexisting caller-key and composite-key reuse even without a unified row",async()=>{const f=setup();try{expect(f.stores.keys.bind(scope,"old-widget","create_view",fp.fingerprint.sha256)).toBe("bound");expect(f.gate.admit(scope,"old-widget","render_visual_component",visualFp)).toBeUndefined();expect(await executeComposite({store:f.stores.composites,scope,key:"old-composite",operation:"render_visual_component",fingerprint:visualFp,phases:[{kind:"upload_create",descriptor:compositeDigest("old"),send:async()=>uid(),verify:async()=>true}],timeoutMs:1000})).toMatchObject({kind:"verified"});expect(f.gate.admit(scope,"old-composite","create_view",fp.fingerprint.sha256)).toBeUndefined();}finally{f.dispose();}});
  it("blocks existing unresolved widget and composite receipts in either direction",()=>{const f=setup();try{expect(f.stores.widgets.admit(scope,fp.key,fp.fingerprint,uid())).toMatchObject({kind:"prepared"});expect(f.gate.admit(scope,"composite","render_visual_component",visualFp)).toBeUndefined();}finally{f.dispose();}const g=setup();try{expect(g.stores.composites.admit(scope,"old","render_visual_component",visualFp,[{kind:"upload_create",descriptor:compositeDigest("old")}])).toBeDefined();expect(g.gate.admit(scope,"widget","create_view",fp.fingerprint.sha256)).toBeUndefined();}finally{g.dispose();}});
  it("holds a verified widget key across operation types, then admits a distinct composite and verifies both child effects",async()=>{const f=setup(),writes=fakeComposite(),create=vi.fn(async()=>providerId);try{const client=makeClient(f,create);expect(await client("create_view",intent,"one")).toMatchObject({ok:true});expect(await client("render_visual_component",visual,"one")).toMatchObject({ok:false,error:{send_state:"not_sent"}});expect(writes).toEqual([]);expect(await client("render_visual_component",visual,"two")).toMatchObject({ok:true});expect(writes).toEqual(["create","send","append"]);expect(await client("create_view",otherIntent,"two")).toMatchObject({ok:false,error:{send_state:"not_sent"}});expect(create).toHaveBeenCalledTimes(1);expect(f.rows().map(r=>r.state)).toEqual(["VERIFIED","VERIFIED"]);}finally{f.dispose();}});
  it("fences composite sends while a widget is active and after its unknown outcome",async()=>{const f=setup(),writes=fakeComposite();try{let entered!:()=>void,finish!:(x:unknown)=>void;const started=new Promise<void>(r=>entered=r);const client=makeClient(f,()=>new Promise(r=>{finish=r;entered();}));const first=client("create_view",intent,"one");await started;expect(await client("render_visual_component",visual,"two")).toMatchObject({ok:false});finish(undefined);expect(await first).toMatchObject({ok:false});expect(await client("render_visual_component",visual,"three")).toMatchObject({ok:false});expect(writes).toEqual([]);expect(f.rows()[0]).toMatchObject({state:"ACTIVE"});}finally{f.dispose();}});
  it("refuses a changed historical snapshot and forged settlement without native child evidence",()=>{const f=setup();try{const lease=f.gate.admit(scope,"one","create_view",fp.fingerprint.sha256)!;expect(f.gate.settleWidget(lease,fp.key,fp.fingerprint,providerId)).toBe(false);expect(f.gate.active(lease)).toBe(true);writeFileSync(f.proof.databasePath,Buffer.concat([readFileSync(f.proof.databasePath),Buffer.from(" ")]));expect(f.gate.active(lease)).toBe(false);expect(f.rows()[0]).toMatchObject({state:"ACTIVE"});}finally{f.dispose();}});
  it("refuses missing/mixed production binding and replacement child database",()=>{const f=setup();try{expect(()=>createUnifiedGatewayFrameHandler(f.widgetHandler(undefined),f.compositeHandler(undefined))).toThrow();expect(()=>createGatewayFrameHandler(f.widgetHandler(f.gate),f.compositeHandler(undefined))).toThrow();const replacement=CallerKeyBindings.open(f.options("replacement.sqlite","initialize"));if(replacement.kind!=="opened")throw Error("replacement open");try{expect(UnifiedMutationAdmission.open(f.options("gate.sqlite"),{...f.stores,keys:replacement.store})).toMatchObject({kind:"refused"});}finally{replacement.store.close();}}finally{f.dispose();}});
});
it("actual child exit preserves unified admission without any subordinate send",()=>{
  const f=setup();try{
    const moduleUrl=pathToFileURL(path.resolve("src/coordination/dashboard-widget-receipts.ts")).href;
    const code=`import {DashboardWidgetReceipts,CallerKeyBindings,CompositeMutationReceipts,UnifiedMutationAdmission} from ${JSON.stringify(moduleUrl)};
    const scope=${JSON.stringify(scope)},dir=${JSON.stringify(f.dir)},proof=${JSON.stringify({databasePath:f.proof.databasePath,sha256:f.proof.sha256,count:f.proof.count})};
    const opts=name=>({databasePath:dir+${JSON.stringify(path.sep)}+name,verifyLocalPath:p=>p.startsWith(dir+${JSON.stringify(path.sep)}),verifyScope:s=>s.workspaceId===scope.workspaceId&&s.principalId===scope.principalId});
    const w=DashboardWidgetReceipts.open(opts("widget.sqlite")),k=CallerKeyBindings.open(opts("key.sqlite")),c=CompositeMutationReceipts.open(opts("composite.sqlite"));if(w.kind!=="opened"||k.kind!=="opened"||c.kind!=="opened")process.exit(11);
    const gate=UnifiedMutationAdmission.open(opts("gate.sqlite"),{widgets:w.ledger,keys:k.store,composites:c.store,legacy:{...proof,verifyLocalPath:opts("legacy.json").verifyLocalPath,verifyComplete:()=>true}});if(gate.kind!=="opened")process.exit(12);if(!gate.admission.admit(scope,"child-key","create_view","${fp.fingerprint.sha256}"))process.exit(13);process.exit(23);`;
    const child=spawnSync(process.execPath,["--input-type=module","-e",code],{encoding:"utf8",timeout:10000});expect(child.status,child.stderr).toBe(23);
    expect(f.gate.admit(scope,"other","render_visual_component",visualFp)).toBeUndefined();expect(f.rows()).toEqual([{state:"ACTIVE",operation:"create_view",effect_id:null}]);
    expect(f.stores.widgets.inspect(scope,fp.key)).toMatchObject({kind:"not_found"});
  }finally{f.dispose();}
});
it("a composite with acknowledged but unverifiable embed fences every subsequent widget send",async()=>{
  const f=setup(),writes=fakeComposite(true),create=vi.fn(async()=>providerId);try{const client=makeClient(f,create);
    expect(await client("render_visual_component",visual,"composite")).toMatchObject({ok:false,error:{send_state:"sent_outcome_unknown"}});
    expect(await client("create_view",intent,"fresh-widget")).toMatchObject({ok:false,error:{send_state:"not_sent"}});
    expect(writes).toEqual(["create","send","append"]);expect(create).not.toHaveBeenCalled();expect(f.rows()).toEqual([{state:"ACTIVE",operation:"render_visual_component",effect_id:null}]);
  }finally{f.dispose();}
});
describe("durable execution owner and recovery fencing",()=>{
  it("persists epoch and denies a stolen lease from a second process handle",()=>{
    const f=setup();try{
      const lease=f.gate.admit(scope,"owner","create_view",fp.fingerprint.sha256)!;expect(lease).toMatchObject({epoch:1});
      const second=f.openGate("open",f.openChildren("open"));
      expect(second.active(lease)).toBe(false);expect(second.settleWidget(lease,fp.key,fp.fingerprint,providerId)).toBe(false);
      expect(f.gate.active(lease)).toBe(true);
      const d=new DatabaseSync(f.options("gate.sqlite").databasePath,{readOnly:true});try{expect(d.prepare("SELECT owner,epoch,token,state FROM unified_jobs").get()).toMatchObject({owner:lease.owner,epoch:1,token:lease.token,state:"ACTIVE"});}finally{d.close();}
    }finally{f.dispose();}
  });
  it("cannot rotate ownership on elapsed time or without an independent old-worker exclusion witness",()=>{
    const f=setup();try{
      const lease=f.gate.admit(scope,"owner","render_visual_component",visualFp)!;
      const blocked=f.openGate("open",f.openChildren("open"));
      expect(blocked.quarantineAbandoned(scope,lease.keyDigest,lease.token)).toBeUndefined();
      const explicitDenial=f.openGate("open",f.openChildren("open"),{verifyOldExecutorExcluded:()=>false});
      expect(explicitDenial.quarantineAbandoned(scope,lease.keyDigest,lease.token)).toBeUndefined();
      expect(f.gate.active(lease)).toBe(true);expect(f.rows()).toEqual([{state:"ACTIVE",operation:"render_visual_component",effect_id:null}]);
    }finally{f.dispose();}
  });
  it("rotates the durable owner, epoch and token into a non-sending quarantine after verified exclusion",()=>{
    const f=setup();try{
      const prior=f.gate.admit(scope,"owner","render_visual_component",visualFp)!;
      const oldOwner=prior.owner;const proof=vi.fn((owner:string,epoch:number)=>owner===oldOwner&&epoch===1);
      const replacement=f.openGate("open",f.openChildren("open"),{verifyOldExecutorExcluded:proof});
      const next=replacement.quarantineAbandoned(scope,prior.keyDigest,prior.token)!;
      expect(next).toMatchObject({epoch:2,keyDigest:prior.keyDigest,operation:"render_visual_component"});
      expect(next.owner).not.toBe(prior.owner);expect(next.token).not.toBe(prior.token);
      expect(proof).toHaveBeenCalledWith(prior.owner,1);
      expect(f.gate.active(prior)).toBe(false);expect(replacement.active(prior)).toBe(false);expect(replacement.active(next)).toBe(false);
      expect(replacement.settleComposite(prior,uid())).toBe(false);expect(replacement.settleQuarantined(next,{kind:"composite",receiptId:uid()})).toBe(false);
      expect(f.gate.admit(scope,"new-key","create_view",fp.fingerprint.sha256)).toBeUndefined();
      expect(f.rows()).toEqual([{state:"QUARANTINED",operation:"render_visual_component",effect_id:null}]);
      expect(replacement.quarantineAbandoned(scope,prior.keyDigest,prior.token)).toBeUndefined();
    }finally{f.dispose();}
  });
});
describe("worker-owned pending Dashboard verification",()=>{
  it("reports the durable provider acknowledgment without claiming success or replaying CREATE",async()=>{
    const f=setup();try{
      const create=vi.fn(async()=>providerId);
      const verify=vi.fn(async()=>false);
      const frame=createUnifiedGatewayFrameHandler(f.widgetHandler(f.gate,create,verify),f.compositeHandler(f.gate));
      const client=createProtectedMutationClient(r=>frame(peer,Buffer.from(JSON.stringify(r))));
      const key="legacy-pending-widget";
      const result=await client("create_view",intent,key);
      expect(result).toMatchObject({ok:false,error:{code:"dashboard_widget_verification_pending",
        send_state:"sent_outcome_unknown",retryable:false,
        details:{provider_id:expect.any(String),receipt_fingerprint:fp.fingerprint.sha256}}});
      expect(f.stores.widgets.inspect(scope,fp.key)).toMatchObject({kind:"observed",receipt:{state:"PROVIDER_ACK",providerId}});
      expect(create).toHaveBeenCalledTimes(1);
      expect(await client("create_view",intent,key)).toMatchObject({ok:false,error:{send_state:"sent_outcome_unknown"}});
      expect(create).toHaveBeenCalledTimes(1);
    }finally{f.dispose();}
  });
});
describe("exact ACK recovery",()=>{
  it("reconciles the exact durable ACK on the original key after readback becomes available, without CREATE replay",async()=>{
    const f=setup();try{
      const create=vi.fn(async()=>providerId);
      const verify=vi.fn(async()=>false);
      const client=makeClient(f,create,verify);
      const key="exact-ack-recovery";
      expect(await client("ensure_dashboard_widget",intent,key)).toMatchObject({ok:false,error:{code:"dashboard_widget_verification_pending"}});
      verify.mockResolvedValue(true);
      expect(await client("ensure_dashboard_widget",otherIntent,key)).toMatchObject({ok:false});
      expect(await client("create_view",intent,key)).toMatchObject({ok:false});
      expect(await client("ensure_dashboard_widget",intent,"different-key")).toMatchObject({ok:false});
      expect(verify).toHaveBeenCalledTimes(1);
      expect(await client("ensure_dashboard_widget",intent,key)).toMatchObject({ok:true,data:{action:"existing",verified:true,widget:{id:expect.any(String)}}});
      expect(verify).toHaveBeenLastCalledWith(providerId,intent);
      expect(create).toHaveBeenCalledTimes(1);
      expect(f.stores.widgets.inspect(scope,fp.key)).toMatchObject({kind:"observed",receipt:{state:"VERIFIED",providerId}});
      expect(f.rows()).toEqual([{state:"VERIFIED",operation:"ensure_dashboard_widget",effect_id:providerId}]);
      expect(f.gate.admit(scope,"next-after-ack","render_visual_component",visualFp)).toBeDefined();
    }finally{f.dispose();}
  });
  it("recovers an acknowledged raw CREATE through readback only, including reopened stores",async()=>{
    const f=setup();try{
      const create=vi.fn(async()=>providerId),verify=vi.fn(async()=>false);
      const key="raw-exact-ack";
      expect(await makeClient(f,create,verify)("create_view",intent,key)).toMatchObject({ok:false,error:{code:"dashboard_widget_verification_pending"}});
      const children=f.openChildren("open"),gate=f.openGate("open",children);
      const widget=createMutationHandler({policy:{gatewaySid:peer.sid,workspaceId,principalId,dashboardId:dashboard,dataSourceId:source,approvedIntentFingerprints:[fp.fingerprint.sha256]},provider:{identity:async()=>identity,createWidget:create,verifyWidget:verify},ledger:children.widgets,callerKeys:children.keys,unifiedAdmission:gate,timeoutMs:1000});
      const composite=createCompositeVisualHandler({policy:{gatewaySid:peer.sid,workspaceId,principalId,pageId:page,allowTrustedHtml:true,approvedRequestFingerprints:[visualFp],approvedPrimitives:["upload_file","append_blocks","update_block"]},store:children.composites,credential:"fixture-not-live",unifiedAdmission:gate,timeoutMs:1000});
      const frame=createUnifiedGatewayFrameHandler(widget,composite),client=createProtectedMutationClient(r=>frame(peer,Buffer.from(JSON.stringify(r))));
      verify.mockResolvedValue(true);
      expect(await client("create_view",intent,key)).toMatchObject({ok:true,data:{id:expect.any(String)}});
      expect(verify).toHaveBeenLastCalledWith(providerId,intent);
      expect(create).toHaveBeenCalledTimes(1);
      expect(f.rows()).toEqual([{state:"VERIFIED",operation:"create_view",effect_id:providerId}]);
    }finally{f.dispose();}
  });
  it("never adopts a matching widget after a CREATE with no acknowledged effect ID",async()=>{
    const f=setup();try{
      const create=vi.fn(async()=>undefined),verify=vi.fn(async()=>true),client=makeClient(f,create,verify);
      const key="unknown-no-id";
      expect(await client("ensure_dashboard_widget",intent,key)).toMatchObject({ok:false});
      expect(await client("ensure_dashboard_widget",intent,key)).toMatchObject({ok:false});
      expect(create).toHaveBeenCalledTimes(1);
      expect(verify).not.toHaveBeenCalled();
      expect(f.stores.widgets.inspect(scope,fp.key)).toMatchObject({kind:"observed",receipt:{state:"AMBIGUOUS",providerId:null}});
      expect(f.rows()).toEqual([{state:"ACTIVE",operation:"ensure_dashboard_widget",effect_id:null}]);
    }finally{f.dispose();}
  });

});
describe("definitive pre-SEND no-write settlement",()=>{
  it("records refusal in both durable stores, releases capacity, and never reuses the refused caller key",async()=>{
    const f=setup();try{
      const create=vi.fn(async()=>providerId),verify=vi.fn(async()=>true);
      let full=true;
      const before=vi.fn(async()=>full?"dashboard_row_full":undefined);
      const frame=createUnifiedGatewayFrameHandler(f.widgetHandler(f.gate,create,verify,before),f.compositeHandler(f.gate));
      const client=createProtectedMutationClient(r=>frame(peer,Buffer.from(JSON.stringify(r))));
      expect(await client("create_view",intent,"refused-original")).toMatchObject({ok:false,error:{code:"dashboard_row_full",send_state:"not_sent"}});
      expect(create).not.toHaveBeenCalled();
      expect(f.rows()).toEqual([{state:"NO_WRITE",operation:"create_view",effect_id:null}]);
      expect(f.stores.widgets.inspect(scope,fp.key)).toMatchObject({kind:"observed",receipt:{state:"NO_WRITE",providerId:null}});
      full=false;
      expect(await client("create_view",intent,"refused-original")).toMatchObject({ok:false,error:{send_state:"not_sent"}});
      expect(create).not.toHaveBeenCalled();
      expect(await client("create_view",intent,"explicit-new-key")).toMatchObject({ok:true});
      expect(create).toHaveBeenCalledTimes(1);
      expect(f.rows().map(r=>r.state)).toEqual(["NO_WRITE","VERIFIED"]);
      expect(await client("create_view",intent,"refused-original")).toMatchObject({ok:false,error:{send_state:"not_sent"}});
      expect(create).toHaveBeenCalledTimes(1);
    }finally{f.dispose();}
  });
  it("opens a distinct operation after a proven pre-SEND refusal without creating a fake verified effect",async()=>{
    const f=setup(),writes=fakeComposite();try{
      const create=vi.fn(async()=>providerId);
      const frame=createUnifiedGatewayFrameHandler(f.widgetHandler(f.gate,create,vi.fn(async()=>true),async()=>"invalid_dashboard_row"),f.compositeHandler(f.gate));
      const client=createProtectedMutationClient(r=>frame(peer,Buffer.from(JSON.stringify(r))));
      expect(await client("ensure_dashboard_widget",intent,"row-refused")).toMatchObject({ok:false,error:{code:"invalid_dashboard_row"}});
      expect(await client("render_visual_component",visual,"after-refusal")).toMatchObject({ok:true});
      expect(writes).toEqual(["create","send","append"]);
      expect(create).not.toHaveBeenCalled();
      expect(f.rows().map(r=>r.state)).toEqual(["NO_WRITE","VERIFIED"]);
    }finally{f.dispose();}
  });
});

describe("strict production transport authority",()=>{
  it("rejects unissued handler objects and excludes source-only factory exports",async()=>{
    const f=setup();try{
      const legacy=createGatewayFrameHandler(f.widgetHandler(undefined));
      const trusted=createUnifiedGatewayFrameHandler(f.widgetHandler(f.gate),f.compositeHandler(f.gate));
      const module=await import("../src/protected-mutation-service/gateway-wire.js");
      expect(Object.hasOwn(module,"createGatewayFrameHandler")).toBe(false);
      expect(isUnifiedGatewayFrameHandler(legacy)).toBe(false);
      expect(isUnifiedGatewayFrameHandler(Object.assign(async()=>({}),{unifiedAdmission:f.gate}))).toBe(false);
      expect(isUnifiedGatewayFrameHandler(trusted)).toBe(true);
      const forged=Object.assign(async()=>({}),{unifiedAdmission:f.gate});
      expect(()=>createUnifiedGatewayFrameHandler(forged as any,f.compositeHandler(f.gate))).toThrow("unified authority required");
      expect(()=>createUnifiedGatewayFrameHandler(f.widgetHandler(f.gate),forged as any)).toThrow("unified authority required");
      await expect(runTrustedStdioWorker(Readable.from([]),new PassThrough(),legacy as unknown as typeof trusted)).rejects.toThrow("unified authority required");
      await expect(runTrustedStdioWorker(Readable.from([]),new PassThrough(),trusted)).resolves.toBeUndefined();
    }finally{f.dispose();}
  });
  it("refuses every malformed native bootstrap probe before protected mutation dispatch",async()=>{
    const f=setup();try{
      const trusted=createUnifiedGatewayFrameHandler(f.widgetHandler(f.gate),f.compositeHandler(f.gate));
      const sid=peer.sid;
      const pack=(frame:string)=>{
        const raw=Buffer.from(JSON.stringify({version:1,gateway_sid:sid,frame_b64:Buffer.from(frame).toString("base64")}));
        const header=Buffer.alloc(4);header.writeUInt32LE(raw.length,0);
        return Buffer.concat([header,raw]);
      };
      const bad=[
        '{"version":1,"operation":"native_bootstrap_probe"}',
        '{"version":1,"operation":"native_bootstrap_probe","challenge":"'+ "A".repeat(64)+'"}',
        '{"version":1,"operation":"native_bootstrap_probe","challenge":"'+ "a".repeat(63)+'"}',
        '{"version":1,"operation":"native_bootstrap_probe","challenge":"'+ "a".repeat(64)+'","extra":true}',
        '{"operation":"native_bootstrap_probe","version":1,"challenge":"'+ "a".repeat(64)+'"}',
        '{"version":1,"operation":"native_bootstrap_probe",}',
        String.raw`{"version":1,"operation":"native_bootstrap_\u0070robe","challenge":"${"a".repeat(64)}"}`,
        String.raw`{"version":1,"operation":"native_bootstrap_\u0070robe","challenge":`,
      ];
      for(const invalid of bad){
        await expect(runTrustedStdioWorker(Readable.from([pack(invalid)]),new PassThrough(),trusted))
          .rejects.toThrow();
      }
      const challenge="b".repeat(64), output=new PassThrough(),proof=vi.fn(async()=>({
        gatewaySid:sid,sourceSha:"1".repeat(40),ledgerSha256:"2".repeat(64),
        credentialReceiptSha256:"3".repeat(64),startupEpoch:"4".repeat(32),
        exclusiveNativeWorker:true as const,
      }));
      const valid='{"version":1,"operation":"native_bootstrap_probe","challenge":"'+challenge+'"}';
      await runTrustedStdioWorker(Readable.from([pack(valid)]),output,trusted,proof);
      const encoded=output.read() as Buffer,body=JSON.parse(encoded.subarray(4).toString());
      expect(encoded.readUInt32LE(0)).toBe(encoded.length-4);
      expect(body).toMatchObject({kind:"native_bootstrap_verified",challenge,worker_epoch:"4".repeat(32)});
      expect(proof).toHaveBeenCalledTimes(1);
    }finally{f.dispose();}
  });
  it("settles a quarantined owner only after an independently VERIFIED exact child widget",()=>{
    const f=setup();try{
      const old=f.gate.admit(scope,"recover-widget","create_view",fp.fingerprint.sha256)!;
      const admitted=f.stores.widgets.admit(scope,fp.key,fp.fingerprint,uid());
      expect(admitted).toMatchObject({kind:"prepared"});
      if(admitted.kind!=="prepared")throw Error("widget receipt not prepared");
      expect(f.stores.widgets.markCallStarted(scope,fp.key,fp.fingerprint,admitted.lease)).toMatchObject({kind:"call_allowed"});
      expect(f.stores.widgets.recordProviderSuccess(scope,fp.key,fp.fingerprint,admitted.lease,providerId)).toMatchObject({kind:"updated",receipt:{state:"PROVIDER_ACK"}});
      expect(f.stores.widgets.markVerified(scope,fp.key,fp.fingerprint,admitted.lease)).toMatchObject({kind:"updated",receipt:{state:"VERIFIED"}});
      const recovered=f.openGate("open",f.openChildren("open"),{verifyOldExecutorExcluded:()=>true});
      const next=recovered.quarantineAbandoned(scope,old.keyDigest,old.token)!;
      expect(next.epoch).toBe(2);
      expect(f.gate.settleWidget(old,fp.key,fp.fingerprint,providerId)).toBe(false);
      expect(recovered.settleQuarantined(next,{kind:"widget",key:fp.key,fingerprint:fp.fingerprint,providerId:uid()})).toBe(false);
      expect(recovered.settleQuarantined(next,{kind:"widget",key:fp.key,fingerprint:fp.fingerprint,providerId})).toBe(true);
      expect(recovered.settleQuarantined(next,{kind:"widget",key:fp.key,fingerprint:fp.fingerprint,providerId})).toBe(false);
      expect(f.rows()).toEqual([{state:"VERIFIED",operation:"create_view",effect_id:providerId}]);
      expect(f.gate.active(old)).toBe(false);
    }finally{f.dispose();}
  });
});
describe("parent-fenced composite child execution",()=>{
  it("denies stale composite child phase after parent owner rotation, including reopened stores",()=>{
    const f=setup();try{
      f.stores.composites.bindUnifiedAdmission(f.gate);
      const parent=f.gate.admit(scope,"composite-parent","render_visual_component",visualFp)!;
      expect(parent).toMatchObject({epoch:1});
      const plan=[{kind:"upload_create",descriptor:compositeDigest("first")},{kind:"upload_send",descriptor:compositeDigest("second")}];
      const child=f.stores.composites.admit(scope,"composite-parent","render_visual_component",visualFp,plan,parent)!;
      expect(child).toMatchObject({parent:{owner:parent.owner,epoch:1,token:parent.token}});
      expect(f.stores.composites.start(child,0)).toBe(true);
      const childStores=f.openChildren("open");
      const recovered=f.openGate("open",childStores,{verifyOldExecutorExcluded:(owner,epoch)=>owner===parent.owner&&epoch===1});
      childStores.composites.bindUnifiedAdmission(recovered);
      const rotated=recovered.quarantineAbandoned(scope,parent.keyDigest,parent.token)!;
      expect(rotated).toMatchObject({epoch:2});
      expect(f.gate.active(parent)).toBe(false);
      expect(f.stores.composites.start(child,1)).toBe(false);
      expect(f.stores.composites.acknowledge(child,0,{phase:"upload_create",id:uid()})).toBe(false);
      expect(f.stores.composites.ambiguous(child,0)).toBe(false);
      expect(f.stores.composites.verify(child,0)).toBe(false);
      expect(childStores.composites.start(child,1)).toBe(false);
      expect(childStores.composites.acknowledge(child,0,{phase:"upload_create",id:uid()})).toBe(false);
      expect(childStores.composites.ambiguous(child,0)).toBe(false);
      expect(childStores.composites.verify(child,0)).toBe(false);
      expect(childStores.composites.admit(scope,"forged","render_visual_component",visualFp,plan,parent)).toBeUndefined();
      const db=new DatabaseSync(f.options("composite.sqlite").databasePath,{readOnly:true});
      try{expect(db.prepare("SELECT phase_index,state,effects,plan FROM composite_jobs").get()).toMatchObject({phase_index:0,state:"CALL_STARTED",effects:"[]"});
        const persisted=db.prepare("SELECT plan FROM composite_jobs").get()!.plan as string;
        expect(JSON.parse(persisted).parent).toMatchObject({owner:parent.owner,epoch:1,token:parent.token,operation:parent.operation,fingerprint:visualFp});
      }finally{db.close();}
      expect(recovered.settleQuarantined(rotated,{kind:"composite",receiptId:child.receiptId})).toBe(false);
    }finally{f.dispose();}
  });
  it("rejects a direct composite store admission that omits parent authority once unified gate is bound",()=>{
    const f=setup();try{
      f.stores.composites.bindUnifiedAdmission(f.gate);
      const plan=[{kind:"upload_create",descriptor:compositeDigest("only")}];
      expect(f.stores.composites.admit(scope,"unbound","render_visual_component",visualFp,plan)).toBeUndefined();
      const parent=f.gate.admit(scope,"parent","render_visual_component",visualFp)!;
      const child=f.stores.composites.admit(scope,"parent","render_visual_component",visualFp,plan,parent)!;
      expect(child).toBeDefined();
      expect(f.stores.composites.start({...child,parent:undefined},0)).toBe(false);
      expect(f.stores.composites.start({...child,parent:{...parent,epoch:99}},0)).toBe(false);
      expect(f.stores.composites.start(child,0)).toBe(true);
    }finally{f.dispose();}
  });
});
describe("atomic parent-child mutation serialization",()=>{
  it("serializes the parent generation lock across a competing recovery attempt",()=>{
    const f=setup();try{
      f.stores.composites.bindUnifiedAdmission(f.gate);
      const parent=f.gate.admit(scope,"atomic-child","render_visual_component",visualFp)!;
      const recoveredStores=f.openChildren("open");
      const other=f.openGate("open",recoveredStores,{verifyOldExecutorExcluded:()=>true});
      recoveredStores.composites.bindUnifiedAdmission(other);
      const before=Date.now();
      const plan=[{kind:"upload_create",descriptor:compositeDigest("atomic-phase")}];
      const child=f.gate.withActiveLease(parent,()=>{
        // This callback executes while the parent DB holds BEGIN IMMEDIATE.
        // The competing owner must not rotate even with a permissive fake
        // native-exclusion witness, because it cannot obtain the DB lock.
        expect(other.quarantineAbandoned(scope,parent.keyDigest,parent.token)).toBeUndefined();
        return true;
      });
      expect(child).toBe(true);
      expect(Date.now()-before).toBeGreaterThanOrEqual(250);
      const admitted=f.stores.composites.admit(scope,"atomic-child","render_visual_component",visualFp,plan,parent)!;
      expect(admitted).toBeDefined();
      expect(f.stores.composites.start(admitted,0)).toBe(true);
      expect(f.gate.active(parent)).toBe(true);
      const d=new DatabaseSync(f.options("gate.sqlite").databasePath,{readOnly:true});try{
        expect(d.prepare("SELECT state,owner,epoch,token FROM unified_jobs").get()).toMatchObject({state:"ACTIVE",owner:parent.owner,epoch:1,token:parent.token});
      }finally{d.close();}
    }finally{f.dispose();}
  },15000);
  it("rejects an asynchronous callback escaping the parent authority transaction",async()=>{
    const f=setup();try{
      const parent=f.gate.admit(scope,"sync-only","render_visual_component",visualFp)!;
      expect(f.gate.withActiveLease(parent,()=>Promise.resolve("escaped"))).toBeUndefined();
      expect(f.gate.active(parent)).toBe(false);
      expect(f.rows()).toEqual([{state:"ACTIVE",operation:"render_visual_component",effect_id:null}]);
    }finally{f.dispose();}
  });
});