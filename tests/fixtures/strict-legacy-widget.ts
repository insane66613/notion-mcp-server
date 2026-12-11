// Test-only compatibility bridge: real worker, SDK HTTP transport, and
// disposable durable stores. Separate fake credentials route to independent
// HTTP fixtures; a replacement worker reopens the exact same store files.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { CallerKeyBindings, CompositeMutationReceipts, DashboardWidgetReceipts, UnifiedMutationAdmission, type LedgerOptions } from "../../src/coordination/dashboard-widget-receipts.js";
import { fingerprintWidgetIntent } from "../../src/coordination/widget-identity.js";
import { createProtectedMutationClient } from "../../src/coordination/protected-mutation-client.js";
import { createMutationHandler } from "../../src/protected-mutation-service/service.js";
import { createServiceOwnedNotionProvider } from "../../src/protected-mutation-service/notion-provider.js";
import { createCompositeVisualHandler } from "../../src/protected-mutation-service/composite-visual.js";
import { createUnifiedGatewayFrameHandler } from "../../src/protected-mutation-service/gateway-wire.js";
import { canonicalId, type WidgetIntent } from "../../src/protected-mutation-service/protocol.js";

type MockApi={views:{retrieve:(p:{view_id:string})=>unknown;create:(p:unknown)=>unknown};dataSources:{retrieve:(p:{data_source_id:string})=>unknown}};
const uid=()=>randomUUID().replace(/-/g,"");
const transports=new Map<string,(route:string,method:string|undefined,init:RequestInit|undefined)=>Promise<Response>>();
function register(token:string,handler:(route:string,method:string|undefined,init:RequestInit|undefined)=>Promise<Response>){
  if(!transports.size)vi.stubGlobal("fetch",vi.fn(async(input:URL|string,init?:RequestInit)=>{
    const url=new URL(input),auth=new Headers(init?.headers).get("authorization"),target=auth?transports.get(auth):undefined;
    if(url.origin!=="https://api.notion.com"||init?.redirect!=="error"||!target)throw Error("unexpected fixture endpoint or credential");
    return target(url.pathname,init?.method,init);
  }));
  const authorization="Bearer "+token;
  transports.set(authorization,handler);
  return ()=>{transports.delete(authorization);if(!transports.size)vi.unstubAllGlobals();};
}
export function strictLegacyWidgetFixture(approved:readonly WidgetIntent[],initialApi:MockApi, compositePolicy?: {pageId:string; approvedRequestFingerprints:string[]; approvedExistingEmbeds?:Record<string,string>; approvedPrimitives?:("append_blocks"|"upload_file"|"update_block"|"create_view")[]; http:(route:string,method:string|undefined,init:RequestInit|undefined)=>Promise<Response>}){
  const groups=new Map<string,{dashboardId:string;dataSourceId:string;fingerprints:string[]}>();
  for(const intent of approved){
    const dashboardId=canonicalId(intent.view_id),dataSourceId=canonicalId(intent.data_source_id);
    if(!dashboardId||!dataSourceId)throw Error("fixture target mismatch");
    const key=dashboardId+":"+dataSourceId;
    const group=groups.get(key)??{dashboardId,dataSourceId,fingerprints:[]};
    group.fingerprints.push(fingerprintWidgetIntent(intent).fingerprint.sha256);
    groups.set(key,group);
  }
  if(!groups.size)throw Error("fixture approval missing");
  const workspaceId=uid(),principalId=uid(),pageId=compositePolicy?.pageId??uid(),token="fixture-not-live-"+uid();
  const scope={workspaceId,principalId},peer={transport:"windows_named_pipe" as const,remote:false,sid:"S-1-5-80-100-200-300-400-500"};
  const dir=realpathSync.native(mkdtempSync(path.join(tmpdir(),"strict-legacy-widget-")));
  const handles:Array<{close():void}>=[];
  let api=initialApi,unregister:undefined|(()=>void),disposed=false;
  const dispose=()=>{if(disposed)return;disposed=true;unregister?.();for(const h of handles.reverse())h.close();rmSync(dir,{recursive:true,force:true});};
  const options=(name:string,mode:"initialize"|"open"="initialize"):LedgerOptions=>({databasePath:path.join(dir,name),mode,verifyLocalPath:f=>path.dirname(f)===dir,verifyScope:s=>s.workspaceId===workspaceId&&s.principalId===principalId});
  try{
    const salt="fixture-legacy-parity-salt-0123456789",hash=createHmac("sha256",salt).update("historical-fixture-key").digest("hex");
    const legacyPath=path.join(dir,"legacy.json");
    const raw=Buffer.from(JSON.stringify({version:1,hash_salt:salt,entries:{[hash]:{key_hash:hash,operation:"ensure_dashboard_widget",state:"completed",downstream_write_attempted:true,downstream_write_count:1,operation_result_ok:true,updated_at:"2026-12-10T00:00:00Z",attempts:[{receipt_id:uid()}],submitted_attempt_count:1,effect_identifiers:[uid()]}},target_claims:{}},null,2)+"\n");
    writeFileSync(legacyPath,raw);
    const legacy={databasePath:legacyPath,sha256:createHash("sha256").update(raw).digest("hex"),count:1,verifyLocalPath:options("legacy.json").verifyLocalPath,verifyComplete:()=>true};
    unregister=register(token,async(route,method,init)=>{
      let data:unknown;
      if(method==="GET"&&route==="/v1/users/me")data={object:"user",type:"bot",id:principalId,bot:{workspace_id:workspaceId}};
      else if(method==="POST"&&route==="/v1/views"){data=await api.views.create(JSON.parse(String(init?.body)));if(data instanceof Response)return data;}
      else if(method==="GET"&&route.startsWith("/v1/views/"))data=await api.views.retrieve({view_id:route.slice("/v1/views/".length)});
      else if(method==="GET"&&route.startsWith("/v1/data_sources/"))data=await api.dataSources.retrieve({data_source_id:route.slice("/v1/data_sources/".length)});
      else if(compositePolicy)return compositePolicy.http(route,method,init);else throw Error("unexpected fixture route");
      return new Response(JSON.stringify(data),{status:200,headers:{"content-type":"application/json"}});
    });
    function open(mode:"initialize"|"open"){
      const w=DashboardWidgetReceipts.open(options("widget.sqlite",mode)),k=CallerKeyBindings.open(options("key.sqlite",mode)),c=CompositeMutationReceipts.open(options("composite.sqlite",mode));
      if(w.kind==="opened")handles.push(w.ledger);
      if(k.kind==="opened")handles.push(k.store);
      if(c.kind==="opened")handles.push(c.store);
      if(w.kind!=="opened"||k.kind!=="opened"||c.kind!=="opened")throw Error("fixture store refused");
      const g=UnifiedMutationAdmission.open(options("gate.sqlite",mode),{widgets:w.ledger,keys:k.store,composites:c.store,legacy});
      if(g.kind!=="opened")throw Error("fixture gate refused");handles.push(g.admission);
      const gate=g.admission,frames=new Map<string,ReturnType<typeof createUnifiedGatewayFrameHandler>>();
      for(const [key,group] of groups){
        const handler=createMutationHandler({policy:{gatewaySid:peer.sid,workspaceId,principalId,dashboardId:group.dashboardId,dataSourceId:group.dataSourceId,approvedIntentFingerprints:group.fingerprints},provider:createServiceOwnedNotionProvider(token),ledger:w.ledger,callerKeys:k.store,unifiedAdmission:gate,timeoutMs:2000});
        const composite=createCompositeVisualHandler({policy:{gatewaySid:peer.sid,workspaceId,principalId,pageId,allowTrustedHtml:true,approvedRequestFingerprints:compositePolicy?.approvedRequestFingerprints??["a".repeat(64)],approvedPrimitives:compositePolicy?.approvedPrimitives??["append_blocks","upload_file","update_block"],approvedExistingEmbeds:compositePolicy?.approvedExistingEmbeds},credential:token,store:c.store,unifiedAdmission:gate,timeoutMs:2000});
        frames.set(key,createUnifiedGatewayFrameHandler(handler,composite));
      }
      const first=frames.values().next().value!;
      const route=createProtectedMutationClient(r=>{
        const payload=r.payload as {view_id?:string;data_source_id?:string};
        const frame=frames.get(canonicalId(payload?.view_id)+":"+canonicalId(payload?.data_source_id))??first;
        return frame(peer,Buffer.from(JSON.stringify(r)));
      },10000);
      return {route,ledger:w.ledger,gate};
    }
    const opened=open("initialize");
    return {...opened,dispose,scope,legacyPath,legacyHash:legacy.sha256,
      inspect:(intent:WidgetIntent)=>opened.ledger.inspect(scope,fingerprintWidgetIntent(intent).key),
      reopen:(replacement?:MockApi)=>{if(replacement)api=replacement;return open("open").route;},
      compositeRows:()=>{const db=new DatabaseSync(options("composite.sqlite").databasePath,{readOnly:true});try{return db.prepare("SELECT receipt_id,state,phase_index,phase_count,effects,plan FROM composite_jobs ORDER BY rowid").all();}finally{db.close();}},parentRows:()=>{const db=new DatabaseSync(options("gate.sqlite").databasePath,{readOnly:true});try{return db.prepare("SELECT state,operation,effect_id FROM unified_jobs ORDER BY rowid").all();}finally{db.close();}}};
  }catch(err){dispose();throw err;}
}
