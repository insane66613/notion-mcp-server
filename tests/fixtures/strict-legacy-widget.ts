// Test-only legacy compatibility bridge. Exercise the real worker, SDK
// transport, caller-key binding and unified SQLite admission, not a fake ACK.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { CallerKeyBindings, CompositeMutationReceipts, DashboardWidgetReceipts, UnifiedMutationAdmission, type LedgerOptions } from "../../src/coordination/dashboard-widget-receipts.js";
import { fingerprintWidgetIntent } from "../../src/coordination/widget-identity.js";
import { createProtectedMutationClient } from "../../src/coordination/protected-mutation-client.js";
import { createMutationHandler } from "../../src/protected-mutation-service/service.js";
import { createServiceOwnedNotionProvider } from "../../src/protected-mutation-service/notion-provider.js";
import { createCompositeVisualHandler } from "../../src/protected-mutation-service/composite-visual.js";
import { createUnifiedGatewayFrameHandler } from "../../src/protected-mutation-service/gateway-wire.js";
import { canonicalId, type WidgetIntent } from "../../src/protected-mutation-service/protocol.js";

type MockApi = {
  views: { retrieve: (p: {view_id:string}) => unknown; create: (p: unknown) => unknown };
  dataSources: { retrieve: (p: {data_source_id:string}) => unknown };
};
const uid = () => randomUUID().replace(/-/g,"");
export function strictLegacyWidgetFixture(approved: readonly WidgetIntent[], api: MockApi) {
  const dashboardId=canonicalId(approved[0]?.view_id),dataSourceId=canonicalId(approved[0]?.data_source_id);
  if(!dashboardId||!dataSourceId||approved.some(i=>canonicalId(i.view_id)!==dashboardId||canonicalId(i.data_source_id)!==dataSourceId))throw Error("fixture target mismatch");
  const workspaceId=uid(),principalId=uid(),pageId=uid();
  const scope={workspaceId,principalId},peer={transport:"windows_named_pipe" as const,remote:false,sid:"S-1-5-80-100-200-300-400-500"};
  const dir=realpathSync.native(mkdtempSync(path.join(tmpdir(),"strict-legacy-widget-")));
  const handles:Array<{close():void}>=[];
  const dispose=()=>{vi.unstubAllGlobals();for(const h of handles.reverse())h.close();rmSync(dir,{recursive:true,force:true});};
  const options=(name:string):LedgerOptions=>({databasePath:path.join(dir,name),mode:"initialize",verifyLocalPath:f=>path.dirname(f)===dir,verifyScope:s=>s.workspaceId===workspaceId&&s.principalId===principalId});
  try {
    const w=DashboardWidgetReceipts.open(options("widget.sqlite")),k=CallerKeyBindings.open(options("key.sqlite")),c=CompositeMutationReceipts.open(options("composite.sqlite"));
    if(w.kind==="opened")handles.push(w.ledger);
    if(k.kind==="opened")handles.push(k.store);
    if(c.kind==="opened")handles.push(c.store);
    if(w.kind!=="opened"||k.kind!=="opened"||c.kind!=="opened")throw Error("fixture store refused");
    const salt="fixture-legacy-parity-salt-0123456789",hash=createHmac("sha256",salt).update("historical-fixture-key").digest("hex");
    const legacyPath=path.join(dir,"legacy.json");
    const raw=Buffer.from(JSON.stringify({version:1,hash_salt:salt,entries:{[hash]:{key_hash:hash,operation:"ensure_dashboard_widget",state:"completed",downstream_write_attempted:true,downstream_write_count:1,operation_result_ok:true,updated_at:"2026-12-10T00:00:00Z",attempts:[{receipt_id:uid()}],submitted_attempt_count:1,effect_identifiers:[uid()]}},target_claims:{}},null,2)+"\n");
    writeFileSync(legacyPath,raw);
    const legacy={databasePath:legacyPath,sha256:createHash("sha256").update(raw).digest("hex"),count:1,verifyLocalPath:options("legacy.json").verifyLocalPath,verifyComplete:()=>true};
    const g=UnifiedMutationAdmission.open(options("gate.sqlite"),{widgets:w.ledger,keys:k.store,composites:c.store,legacy});
    if(g.kind!=="opened")throw Error("fixture gate refused");handles.push(g.admission);
    const gate=g.admission;
    vi.stubGlobal("fetch",vi.fn(async(input:URL|string,init?:RequestInit)=>{
      const url=new URL(input),method=init?.method,route=url.pathname;
      if(url.origin!=="https://api.notion.com"||init?.redirect!=="error")throw Error("unexpected fixture endpoint");
      let data:unknown;
      if(method==="GET"&&route==="/v1/users/me")data={object:"user",type:"bot",id:principalId,bot:{workspace_id:workspaceId}};
      else if(method==="POST"&&route==="/v1/views")data=await api.views.create(JSON.parse(String(init?.body)));
      else if(method==="GET"&&route.startsWith("/v1/views/"))data=await api.views.retrieve({view_id:route.slice("/v1/views/".length)});
      else if(method==="GET"&&route.startsWith("/v1/data_sources/"))data=await api.dataSources.retrieve({data_source_id:route.slice("/v1/data_sources/".length)});
      else throw Error("unexpected fixture route");
      return new Response(JSON.stringify(data),{status:200,headers:{"content-type":"application/json"}});
    }));
    const handler=createMutationHandler({policy:{gatewaySid:peer.sid,workspaceId,principalId,dashboardId,dataSourceId,approvedIntentFingerprints:approved.map(i=>fingerprintWidgetIntent(i).fingerprint.sha256)},provider:createServiceOwnedNotionProvider("fixture-not-live"),ledger:w.ledger,callerKeys:k.store,unifiedAdmission:gate,timeoutMs:2000});
    const composite=createCompositeVisualHandler({policy:{gatewaySid:peer.sid,workspaceId,principalId,pageId,allowTrustedHtml:true,approvedRequestFingerprints:["a".repeat(64)],approvedPrimitives:["append_blocks","upload_file","update_block"]},credential:"fixture-not-live",store:c.store,unifiedAdmission:gate,timeoutMs:2000});
    const frame=createUnifiedGatewayFrameHandler(handler,composite);
    return {route:createProtectedMutationClient(r=>frame(peer,Buffer.from(JSON.stringify(r))),10000),dispose,inspect:(intent:WidgetIntent)=>w.ledger.inspect(scope,fingerprintWidgetIntent(intent).key)};
  }catch(err){dispose();throw err;}
}
