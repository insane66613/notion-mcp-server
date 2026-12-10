import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CompositeMutationReceipts, type LedgerOptions } from "../src/coordination/dashboard-widget-receipts.js";
import { compositeDigest, executeComposite, type CompositePhase } from "../src/protected-mutation-service/composite-executor.js";
import { compositeRequestFingerprint, createCompositeVisualHandler } from "../src/protected-mutation-service/composite-visual.js";
import { createGatewayFrameHandler } from "./fixtures/pr39-legacy-gateway-wire.js";
import { createProtectedMutationClient } from "../src/coordination/protected-mutation-client.js";
import type { createMutationHandler } from "../src/protected-mutation-service/service.js";
const uid=()=>randomUUID().replace(/-/g,"");
const workspaceId=uid(),principalId=uid(),page=uid(),scope={workspaceId,principalId};
const peer={transport:"windows_named_pipe" as const,remote:false,sid:"S-1-5-80-100-200-300-400-500"};
const visual=(id:string)=>({component_type:"kpi_card",props:{component_id:id,title:"Metrics",version:"1.0.0",cards:[{label:"Verified",value:14,status:"ok"}]}});
const standalone={...visual("one"),attach_to_page_id:page};
const manifest={manifest:{dashboard_id:"example",title:"Example",target_page_id:page,visuals:[{...visual("one"),component_id:"one"},{...visual("two"),component_id:"two"}],native_views:[]}};
const bannerManifest={manifest:{dashboard_id:"example",title:"Example",target_page_id:page,
  banner_callout:{text:"HOLD: verify case context",color:"orange_background"},visuals:[],native_views:[]}};
const mixedBannerManifest={manifest:{...manifest.manifest,banner_callout:bannerManifest.manifest.banner_callout}};
const tabsManifest={manifest:{dashboard_id:"example",title:"Example",target_page_id:page,
  tabs:[{label:"Summary",markdown:"Summary body"},{label:"Evidence"}],visuals:[],native_views:[]}};
const mixedTabsBannerManifest={manifest:{...mixedBannerManifest.manifest,tabs:tabsManifest.manifest.tabs}};
const dashboardViewId=uid(),dataSourceId=uid();
const navigationManifest={manifest:{dashboard_id:"example",title:"Example",target_page_id:page,
  navigation:[{title:"Summary",target_id:uid(),badge:"New"},{title:"Notes"}],visuals:[],native_views:[]}};
const nativeViewManifest={manifest:{dashboard_id:"example",title:"Example",target_page_id:page,visuals:[],
  native_views:[{id:"case-status",name:"Case status",data_source_id:dataSourceId,type:"table",
    mode:"dashboard_widget",dashboard_view_id:dashboardViewId}]}};
const mixedNativeBannerManifest={manifest:{...nativeViewManifest.manifest,banner_callout:bannerManifest.manifest.banner_callout}};
const uncoloredBannerManifest={manifest:{...bannerManifest.manifest,banner_callout:{text:bannerManifest.manifest.banner_callout.text}}};
const permittedBannerColors=["default","gray","brown","orange","yellow","green","blue","purple","pink","red",
  "gray_background","brown_background","orange_background","yellow_background","green_background",
  "blue_background","purple_background","pink_background","red_background"];
const coloredBanner=(color:string)=>({manifest:{...bannerManifest.manifest,banner_callout:{...bannerManifest.manifest.banner_callout,color}}});
const malformedBanner=(value:string)=>({manifest:{...bannerManifest.manifest,banner_callout:{text:value}}});
const respond=(v:unknown)=>new Response(JSON.stringify(v),{status:200,headers:{"content-type":"application/json"}});
function storage(){
  const dir=realpathSync.native(mkdtempSync(path.join(tmpdir(),"composite-worker-"))),file=path.join(dir,"composite.sqlite");
  const options:LedgerOptions={databasePath:file,verifyLocalPath:f=>path.dirname(f)===dir,verifyScope:s=>s.workspaceId===workspaceId&&s.principalId===principalId};
  const stores:CompositeMutationReceipts[]=[];
  const open=(mode:LedgerOptions["mode"]="open")=>{const r=CompositeMutationReceipts.open({...options,mode});if(r.kind!=="opened")throw Error("store refused");stores.push(r.store);return r.store;};
  return {options,open,rows:()=>{const db=new DatabaseSync(file,{readOnly:true});try{return db.prepare("SELECT state,phase_index,phase_count,effects,plan,plan_digest FROM composite_jobs").all();}finally{db.close();}},dispose(){for(const s of stores.reverse())s.close();rmSync(dir,{recursive:true,force:true});}};
}
afterEach(()=>vi.unstubAllGlobals());
function fakeVisual(opts:{signed?:boolean;failSend?:boolean;existing?:boolean;incomplete?:boolean;secondFail?:boolean;denyPrimitive?:boolean;bannerUnknown?:boolean;bannerDrift?:boolean;bannerColorDrift?:unknown;tabsUnknown?:boolean;tabsDrift?:boolean;approveViews?:boolean;existingViewName?:string;viewDrift?:boolean;viewUnknown?:boolean;navigationDrift?:boolean;navigationUnknown?:boolean}={}){
  const s=storage(),store=s.open("initialize"),uploads=new Map<string,{id:string;status:string;filename:string;content_type:string}>(),blocks=new Map<string,any>(),writes:string[]=[];
  const nestedBlocks=new Map<string,any[]>(),nativeViews=new Map<string,any>(),dashboardChildren:string[]=[];
  const knownBlock=uid();
  if(opts.existingViewName!==undefined){const id=uid();dashboardChildren.push(id);nativeViews.set(id,{id,name:opts.existingViewName,type:"table",dashboard_view_id:dashboardViewId,data_source_id:dataSourceId});}
  if(opts.existing)blocks.set(knownBlock,{id:knownBlock,type:"embed",parent:{type:"page_id",page_id:page},embed:{caption:[{plain_text:"[nn:id=one;v=0.9;sha=000000000000;gen=2026-01-01]"}],type:"file_upload",file_upload:{id:uid()}}});
  vi.stubGlobal("fetch",vi.fn(async(input:URL|string,init?:RequestInit)=>{
    const route=new URL(input).pathname,method=init?.method;
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("Notion-Version")).toBe("2026-03-11");
    if(route==="/v1/users/me")return respond({object:"user",type:"bot",id:principalId,bot:{workspace_id:workspaceId}});
    if(route==="/v1/pages/"+page)return respond({id:page,archived:false,in_trash:false});
    if(method==="GET"&&route==="/v1/views/"+dashboardViewId)return respond({id:dashboardViewId,type:"dashboard",configuration:{rows:dashboardChildren.length?[{widgets:dashboardChildren.map(view_id=>({view_id}))}]:[]}});
    if(method==="GET"&&route==="/v1/data_sources/"+dataSourceId)return respond({id:dataSourceId,properties:{}});
    const viewLookup=/^\/v1\/views\/([a-f0-9-]+)$/i.exec(route);
    if(method==="GET"&&viewLookup)return respond(nativeViews.get(viewLookup[1]));
    if(method==="POST"&&route==="/v1/views"){
      writes.push("view-create");const body=JSON.parse(String(init?.body));const id=uid();
      nativeViews.set(id,{id,...body,dashboard_view_id:body.view_id,
        ...(opts.viewDrift?{data_source_id:uid()}:{})});
      dashboardChildren.push(id);
      if(opts.viewUnknown)throw Error("native view committed, response lost");
      return respond({id});
    }
    if(method==="GET"&&route===`/v1/blocks/${page}/children`)return respond({results:[...blocks.values()],has_more:!!opts.incomplete,next_cursor:null});
    const childrenMatch=/^\/v1\/blocks\/([a-f0-9-]+)\/children$/i.exec(route);
    if(method==="GET"&&childrenMatch)return respond({results:nestedBlocks.get(childrenMatch[1])??[],has_more:false,next_cursor:null});
    if(method==="POST"&&route==="/v1/file_uploads"){
      writes.push("create");const body=JSON.parse(String(init?.body));const id=uid(),u={id,status:"pending",filename:body.filename,content_type:body.content_type};uploads.set(id,u);return respond(u);
    }
    const uploadMatch=/^\/v1\/file_uploads\/([^/]+)(\/send)?$/.exec(route);
    if(uploadMatch){const u=uploads.get(uploadMatch[1])!;if(uploadMatch[2]){writes.push("send");if(opts.failSend||opts.secondFail&&uploads.size===2)throw Error("unknown send");expect(init?.body).toBeInstanceOf(FormData);u.status="uploaded";}return respond(u);}
    if(method==="PATCH"&&route.startsWith("/v1/blocks/")){
      const append=route.endsWith("/children"),body=JSON.parse(String(init?.body)),id=append?uid():route.split("/").at(-1)!;
      writes.push(append?"append":"update");
      const kind=append?body.children[0].type:"embed";
      const nativeColor=Object.prototype.hasOwnProperty.call(opts,"bannerColorDrift")?opts.bannerColorDrift:
        body.children?.[0]?.callout?.color??"default";
      const block=kind==="callout"?
        {id,type:"callout",parent:{type:"page_id",page_id:page},callout:{...body.children[0].callout,color:nativeColor}}:
        kind==="tab"?{id,type:"tab",parent:{type:"page_id",page_id:page},tab:{}}:
        kind==="toggle"?{id,type:"toggle",parent:{type:"page_id",page_id:page},toggle:{rich_text:body.children[0].toggle.rich_text}}:
        {id,type:"embed",parent:{type:"page_id",page_id:page},embed:append?body.children[0].embed:body.embed};
      if(kind==="tab"){
        const panels=body.children[0].tab.children as any[];
        nestedBlocks.set(id,panels.map((panel,i)=>{
          const childId=uid();
          if(panel.paragraph.children){nestedBlocks.set(childId,panel.paragraph.children.map((nested:any)=>({
            id:uid(),type:"paragraph",parent:{type:"block_id",block_id:childId},paragraph:nested.paragraph
          })));}
          const para={...panel.paragraph};delete para.children;
          if(opts.tabsDrift&&i===0)para.rich_text=[{type:"text",text:{content:"Wrong label"}}];
          return {id:childId,type:"paragraph",parent:{type:"block_id",block_id:id},paragraph:para};
        }));
      }
      if(kind==="toggle"){
        const navChildren=body.children[0].toggle.children as any[];
        nestedBlocks.set(id,navChildren.map((nav,i)=>({id:uid(),type:"bulleted_list_item",
          parent:{type:"block_id",block_id:id},bulleted_list_item:{...nav.bulleted_list_item,
            ...(opts.navigationDrift&&i===0?{rich_text:[{type:"text",text:{content:"Wrong navigation label"}}]}:{})}})));
      }
      blocks.set(id,opts.bannerDrift&&kind==="callout"?{...block,callout:{...block.callout,rich_text:[{plain_text:"unexpected banner text"}]}}:
        opts.signed&&kind==="embed"?{...block,embed:{...block.embed,type:"file",file_upload:undefined,file:{url:"https://example.invalid/signed"}}}:block);
      if(opts.bannerUnknown&&kind==="callout")throw Error("timeout after native banner append");
      if(opts.tabsUnknown&&kind==="tab")throw Error("timeout after native tabs append");
      if(opts.navigationUnknown&&kind==="toggle")throw Error("timeout after native navigation append");
      return respond(append?{results:[block]}:block);
    }
    if(method==="GET"&&route.startsWith("/v1/blocks/"))return respond(blocks.get(route.split("/").at(-1)!));
    throw Error(`unexpected fake route ${method} ${route}`);
  }));
  const approved=[compositeRequestFingerprint("render_visual_component",standalone),compositeRequestFingerprint("apply_dashboard_manifest",manifest),compositeRequestFingerprint("reconcile_dashboard",manifest),compositeRequestFingerprint("apply_dashboard_manifest",bannerManifest),compositeRequestFingerprint("apply_dashboard_manifest",mixedBannerManifest),
    compositeRequestFingerprint("apply_dashboard_manifest",uncoloredBannerManifest),
    compositeRequestFingerprint("apply_dashboard_manifest",tabsManifest),
    compositeRequestFingerprint("apply_dashboard_manifest",mixedTabsBannerManifest),
    compositeRequestFingerprint("apply_dashboard_manifest",nativeViewManifest),
    compositeRequestFingerprint("apply_dashboard_manifest",mixedNativeBannerManifest),
    compositeRequestFingerprint("apply_dashboard_manifest",navigationManifest),
    ...permittedBannerColors.map(c=>compositeRequestFingerprint("apply_dashboard_manifest",coloredBanner(c))),
    ...["bad\nline","bad\rline","bad\r\nline","bad\tline"].map(c=>compositeRequestFingerprint("apply_dashboard_manifest",malformedBanner(c)))];
  const composite=createCompositeVisualHandler({policy:{gatewaySid:peer.sid,workspaceId,principalId,pageId:page,allowTrustedHtml:true,approvedRequestFingerprints:approved,approvedPrimitives:opts.denyPrimitive?["upload_file"]:[
    "upload_file","append_blocks","update_block",...(opts.approveViews?["create_view" as const]:[])],approvedExistingEmbeds:opts.existing?{one:knownBlock}:{}},store,credential:"fixture-not-live",timeoutMs:2000});
  const fallback=vi.fn(async()=>{throw Error("widget fallback forbidden");}) as unknown as ReturnType<typeof createMutationHandler>;
  const frame=createGatewayFrameHandler(fallback,composite);
  const client=createProtectedMutationClient(r=>frame(peer,Buffer.from(JSON.stringify(r))),10000);
  return {...s,store,writes,blocks,knownBlock,client,frame,fallback};
}
describe("durable composite worker",()=>{
  it("never initializes missing runtime store and never accepts the wrong schema",()=>{const s=storage();try{expect(CompositeMutationReceipts.open(s.options)).toMatchObject({kind:"refused"});s.open("initialize");expect(CompositeMutationReceipts.open({...s.options,mode:"initialize"})).toMatchObject({kind:"refused"});}finally{s.dispose();}});
  it("commits ordered phase permits and durable IDs; reopened store refuses replay",async()=>{
    const s=storage();try{const store=s.open("initialize"),id=uid(),send=vi.fn(async()=>id),verify=vi.fn(async()=>true);
      const phases:CompositePhase[]=[{kind:"upload_create",descriptor:compositeDigest("a"),send,verify},{kind:"upload_send",descriptor:compositeDigest("b"),send,verify}];
      const args={scope,key:"key",operation:"render_visual_component" as const,fingerprint:compositeDigest("request"),phases,timeoutMs:1000};
      expect(await executeComposite({...args,store})).toMatchObject({kind:"verified",effects:[{phase:"upload_create",id},{phase:"upload_send",id}]});
      store.close();expect(await executeComposite({...args,store:s.open()})).toMatchObject({kind:"hold",stage:"admission"});expect(await executeComposite({...args,key:"different-key",store:s.open()})).toMatchObject({kind:"hold",stage:"admission"});expect(send).toHaveBeenCalledTimes(2);expect(s.rows()[0]).toMatchObject({state:"VERIFIED",phase_index:2});expect(JSON.parse(String(s.rows()[0].plan))).toEqual(phases.map(p=>({kind:p.kind,descriptor:p.descriptor})));
    }finally{s.dispose();}
  });
  it("fences competing keys across connections and does not advance after timeout",async()=>{
    const s=storage();try{const store=s.open("initialize"),other=s.open();let finish!:(v:string)=>void;let started!:()=>void;const entered=new Promise<void>(r=>started=r),later=vi.fn(async()=>uid());
      const phases:CompositePhase[]=[{kind:"upload_create",descriptor:compositeDigest("a"),send:()=>new Promise(r=>{finish=r;started();}),verify:async()=>true},{kind:"embed_append",descriptor:compositeDigest("b"),send:later,verify:async()=>true}];
      const args={scope,key:"one",operation:"render_visual_component" as const,fingerprint:compositeDigest("request"),phases,timeoutMs:60};const first=executeComposite({...args,store});await entered;
      expect(await executeComposite({...args,key:"two",store:other})).toMatchObject({kind:"hold",stage:"admission"});expect(await first).toMatchObject({kind:"hold",stage:"send"});finish(uid());await Promise.resolve();expect(later).not.toHaveBeenCalled();expect(s.rows()[0]).toMatchObject({state:"AMBIGUOUS",phase_index:0});
    }finally{s.dispose();}
  });
  it("runs registered renderer, single-part upload and exact native append through the gateway",async()=>{const f=fakeVisual();try{expect(await f.client("render_visual_component",standalone,"key")).toMatchObject({ok:true,data:{component_type:"kpi_card",upload:{block_type:"embed"}}});expect(f.writes).toEqual(["create","send","append"]);expect(f.rows()[0]).toMatchObject({state:"VERIFIED",phase_index:3});expect(await f.client("render_visual_component",standalone,"key")).toMatchObject({ok:false});expect(f.writes).toHaveLength(3);expect(f.fallback).not.toHaveBeenCalled();}finally{f.dispose();}});
  it("refuses signed-URL-only readback with durable upload and block IDs; never repeats",async()=>{const f=fakeVisual({signed:true});try{expect(await f.client("render_visual_component",standalone,"key")).toMatchObject({ok:false,error:{send_state:"sent_outcome_unknown"}});expect(f.rows()[0]).toMatchObject({state:"PROVIDER_ACK",phase_index:2});expect(JSON.parse(String(f.rows()[0].effects))).toHaveLength(3);expect(await f.client("render_visual_component",standalone,"other")).toMatchObject({ok:false});expect(f.writes).toEqual(["create","send","append"]);}finally{f.dispose();}});
  it("treats an omitted banner color as native default and verifies it exactly",async()=>{
    const f=fakeVisual();try{
      expect(await f.client("apply_dashboard_manifest",uncoloredBannerManifest,"default-implicit")).toMatchObject({
        ok:true,data:{completed_count:1,actions:[{type:"banner_callout",step:"callout",action:"created"}]}});
      expect(f.writes).toEqual(["append"]);
      expect([...f.blocks.values()][0].callout.color).toBe("default");
      expect(f.rows()[0]).toMatchObject({state:"VERIFIED",phase_index:1});
    }finally{f.dispose();}
  });
  it.each(permittedBannerColors)("verifies exact native banner color %s",async color=>{
    const f=fakeVisual();try{
      expect(await f.client("apply_dashboard_manifest",coloredBanner(color),"color-"+color)).toMatchObject({ok:true});
      expect([...f.blocks.values()][0].callout.color).toBe(color);
      expect(f.writes).toEqual(["append"]);
    }finally{f.dispose();}
  });
  it.each(permittedBannerColors)("refuses a drifted native banner color when %s was requested",async color=>{
    const f=fakeVisual({bannerColorDrift:color==="red"?"blue":"red"});try{
      expect(await f.client("apply_dashboard_manifest",coloredBanner(color),"drift-"+color)).toMatchObject({ok:false,error:{send_state:"sent_outcome_unknown"}});
      expect(f.rows()[0]).toMatchObject({state:"PROVIDER_ACK",phase_index:0});
      expect(f.writes).toEqual(["append"]);
    }finally{f.dispose();}
  });
  it.each(["red",null])("holds omitted color when native readback returns %s",async drift=>{
    const f=fakeVisual({bannerColorDrift:drift});try{
      expect(await f.client("apply_dashboard_manifest",uncoloredBannerManifest,"missing-color-"+String(drift))).toMatchObject({ok:false,error:{send_state:"sent_outcome_unknown"}});
      expect(f.writes).toEqual(["append"]);
      expect(f.rows()[0]).toMatchObject({state:"PROVIDER_ACK",phase_index:0});
    }finally{f.dispose();}
  });
  it.each(["bad\nline","bad\rline","bad\r\nline","bad\tline"])("rejects control characters in the banner text before mutation: %j",async content=>{
    const f=fakeVisual();try{
      expect(await f.client("apply_dashboard_manifest",malformedBanner(content),"invalid-banner")).toMatchObject({ok:false,error:{send_state:"not_sent"}});
      expect(f.rows()).toEqual([]);expect(f.writes).toEqual([]);
    }finally{f.dispose();}
  });
  it("publishes native tabs with exact nested content through one worker-owned durable phase",async()=>{
    const f=fakeVisual();try{
      expect(await f.client("apply_dashboard_manifest",tabsManifest,"tabs-owner")).toMatchObject({
        ok:true,data:{completed_count:1,actions:[{type:"native_tabs",step:"tabs",id:"tab_container",action:"created"}]}});
      expect(f.writes).toEqual(["append"]);
      expect(f.rows()[0]).toMatchObject({state:"VERIFIED",phase_count:1,phase_index:1});
      expect([...f.blocks.values()].filter(b=>b.type==="tab")).toHaveLength(1);
      expect(await f.client("apply_dashboard_manifest",tabsManifest,"tabs-rekey")).toMatchObject({ok:false});
      expect(f.writes).toHaveLength(1);
    }finally{f.dispose();}
  });
  it("orders tabs after the banner but before visual uploads, and fences later phases on ambiguous tab append",async()=>{
    const success=fakeVisual();try{
      expect(await success.client("apply_dashboard_manifest",mixedTabsBannerManifest,"tabs-then-visual")).toMatchObject({
        ok:true,data:{completed_count:4,actions:[{type:"banner_callout"},{type:"native_tabs"},{type:"html_visual"},{type:"html_visual"}]}});
      expect(success.writes).toEqual(["append","append","create","send","append","create","send","append"]);
      expect(success.rows()[0]).toMatchObject({state:"VERIFIED",phase_count:8,phase_index:8});
    }finally{success.dispose();}
    const unknown=fakeVisual({tabsUnknown:true});try{
      expect(await unknown.client("apply_dashboard_manifest",mixedTabsBannerManifest,"tabs-unknown")).toMatchObject({
        ok:false,error:{send_state:"sent_outcome_unknown"}});
      expect(unknown.writes).toEqual(["append","append"]);
      expect(unknown.rows()[0]).toMatchObject({state:"AMBIGUOUS",phase_count:8,phase_index:1});
      expect(await unknown.client("apply_dashboard_manifest",mixedTabsBannerManifest,"tabs-unknown")).toMatchObject({ok:false});
      expect(unknown.writes).toHaveLength(2);
    }finally{unknown.dispose();}
  });
  it("does not settle a tab when native label readback disagrees and refuses invalid labels without sending",async()=>{
    const drift=fakeVisual({tabsDrift:true});try{
      expect(await drift.client("apply_dashboard_manifest",tabsManifest,"tabs-drift")).toMatchObject({
        ok:false,error:{send_state:"sent_outcome_unknown"}});
      expect(drift.rows()[0]).toMatchObject({state:"PROVIDER_ACK",phase_index:0});
      expect(drift.writes).toEqual(["append"]);
    }finally{drift.dispose();}
    const invalid=fakeVisual();try{
      const malformed={manifest:{...tabsManifest.manifest,tabs:[{label:"Invalid\nlabel"}]}};
      expect(await invalid.client("apply_dashboard_manifest",malformed,"tabs-bad")).toMatchObject({
        ok:false,error:{send_state:"not_sent"}});
      expect(invalid.writes).toEqual([]);
      expect(invalid.rows()).toEqual([]);
    }finally{invalid.dispose();}
  });
  it("creates a dashboard widget from a native-view manifest through one verified worker phase",async()=>{
    const f=fakeVisual({approveViews:true});try{
      const nativeResult=await f.client("apply_dashboard_manifest",nativeViewManifest,"native-owner");
       expect(nativeResult).toMatchObject({
        ok:true,data:{completed_count:1,actions:[{type:"native_view",step:"native_view",id:"case-status",action:"created",view_id:expect.any(String)}]}});
      expect(f.writes).toEqual(["view-create"]);
      expect(f.rows()[0]).toMatchObject({state:"VERIFIED",phase_index:1,phase_count:1});
      expect(await f.client("apply_dashboard_manifest",nativeViewManifest,"different-key")).toMatchObject({ok:false});
      expect(f.writes).toHaveLength(1);
    }finally{f.dispose();}
  });
  it("refuses duplicate native-view names and unsupported linked-database mode before mutation",async()=>{
    const f=fakeVisual({approveViews:true});try{
      const first=nativeViewManifest.manifest.native_views[0];
      const duplicates={manifest:{...nativeViewManifest.manifest,native_views:[
        first,{...first,id:"duplicate-status"}]}};
      expect(await f.client("apply_dashboard_manifest",duplicates,"duplicate-native")).toMatchObject({
        ok:false,error:{send_state:"not_sent"}});
      const linked={manifest:{...nativeViewManifest.manifest,native_views:[
        {...first,mode:"linked_database"}]}};
      expect(await f.client("apply_dashboard_manifest",linked,"linked-native")).toMatchObject({
        ok:false,error:{send_state:"not_sent"}});
      expect(f.rows()).toEqual([]);expect(f.writes).toEqual([]);
    }finally{f.dispose();}
  });
  it("refuses a normalized existing native view before an earlier banner can mutate",async()=>{
    const f=fakeVisual({approveViews:true,existingViewName:"  CASE   STATUS  "});try{
      expect(await f.client("apply_dashboard_manifest",mixedNativeBannerManifest,"native-existing-name")).toMatchObject({
        ok:false,error:{send_state:"not_sent"}});
      expect(f.writes).toEqual([]);
      expect(f.rows()).toEqual([]);
    }finally{f.dispose();}
  });
  it("enforces the native-view primitive grant independently of the manifest fingerprint",async()=>{
    const f=fakeVisual();try{
      expect(await f.client("apply_dashboard_manifest",nativeViewManifest,"view-without-grant")).toMatchObject({
        ok:false,error:{send_state:"not_sent"}});
      expect(f.writes).toEqual([]);expect(f.rows()).toEqual([]);
    }finally{f.dispose();}
  });
  it("retains a native-view provider acknowledgment with mismatched child and never claims success",async()=>{
    const f=fakeVisual({approveViews:true,viewDrift:true});try{
      expect(await f.client("apply_dashboard_manifest",nativeViewManifest,"native-drift")).toMatchObject({
        ok:false,error:{send_state:"sent_outcome_unknown"}});
      expect(f.rows()[0]).toMatchObject({state:"PROVIDER_ACK",phase_index:0});
      expect(f.writes).toEqual(["view-create"]);
    }finally{f.dispose();}
    const ambiguous=fakeVisual({approveViews:true,viewUnknown:true});try{
      expect(await ambiguous.client("apply_dashboard_manifest",nativeViewManifest,"native-unknown")).toMatchObject({
        ok:false,error:{send_state:"sent_outcome_unknown"}});
      expect(ambiguous.rows()[0]).toMatchObject({state:"AMBIGUOUS",phase_index:0});
      expect(ambiguous.writes).toEqual(["view-create"]);
    }finally{ambiguous.dispose();}
  });
  it("publishes bounded linked native navigation with verified text, link and one durable phase",async()=>{
    const f=fakeVisual();try{
      const result=await f.client("apply_dashboard_manifest",navigationManifest,"navigation-owner");
      expect(result).toMatchObject({ok:true,data:{completed_count:1,
        actions:[{type:"native_navigation",step:"navigation",id:"navigation",action:"created"}]}});
      expect(f.writes).toEqual(["append"]);
      expect(f.rows()[0]).toMatchObject({state:"VERIFIED",phase_count:1,phase_index:1});
      expect([...f.blocks.values()].filter(b=>b.type==="toggle")).toHaveLength(1);
      expect(await f.client("apply_dashboard_manifest",navigationManifest,"navigation-new-key")).toMatchObject({ok:false});
      expect(f.writes).toHaveLength(1);
    }finally{f.dispose();}
  });
  it("holds mismatched or uncertain navigation writes and rejects invalid targets before any send",async()=>{
    const drift=fakeVisual({navigationDrift:true});try{
      expect(await drift.client("apply_dashboard_manifest",navigationManifest,"navigation-drift")).toMatchObject({
        ok:false,error:{send_state:"sent_outcome_unknown"}});
      expect(drift.rows()[0]).toMatchObject({state:"PROVIDER_ACK",phase_index:0});
      expect(drift.writes).toEqual(["append"]);
    }finally{drift.dispose();}
    const unknown=fakeVisual({navigationUnknown:true});try{
      expect(await unknown.client("apply_dashboard_manifest",navigationManifest,"navigation-lost")).toMatchObject({
        ok:false,error:{send_state:"sent_outcome_unknown"}});
      expect(unknown.rows()[0]).toMatchObject({state:"AMBIGUOUS",phase_index:0});
      expect(unknown.writes).toEqual(["append"]);
    }finally{unknown.dispose();}
    const invalid=fakeVisual();try{
      const bad={manifest:{...navigationManifest.manifest,navigation:[{title:"Bad target",target_id:"wrong"}]}};
      expect(await invalid.client("apply_dashboard_manifest",bad,"invalid-navigation")).toMatchObject({
        ok:false,error:{send_state:"not_sent"}});
      expect(invalid.rows()).toEqual([]);expect(invalid.writes).toEqual([]);
    }finally{invalid.dispose();}
  });
  it("publishes a banner-only Dashboard manifest through one durable native callout phase",async()=>{
    const f=fakeVisual();try{
      const result=await f.client("apply_dashboard_manifest",bannerManifest,"banner-key");
      expect(result).toMatchObject({ok:true,data:{completed_count:1,actions:[{type:"banner_callout",step:"callout",id:"banner",action:"created"}]}});
      expect(f.writes).toEqual(["append"]);
      expect(f.rows()[0]).toMatchObject({state:"VERIFIED",phase_index:1,phase_count:1});
      const [created]=[...f.blocks.values()];expect(created.type).toBe("callout");
      expect(created.callout.rich_text[0].text.content).toContain("[nn:dashboard=example;banner]");
      expect(await f.client("apply_dashboard_manifest",bannerManifest,"banner-other-key")).toMatchObject({ok:false});
      expect(f.writes).toEqual(["append"]);
    }finally{f.dispose();}
  });
  it("orders an approved banner before native visual uploads without repeating it",async()=>{
    const f=fakeVisual();try{
      expect(await f.client("apply_dashboard_manifest",mixedBannerManifest,"banner-with-visuals")).toMatchObject({ok:true,data:{completed_count:3,actions:[{type:"banner_callout",step:"callout",action:"created"},{type:"html_visual",action:"created"},{type:"html_visual",action:"created"}]}});
      expect(f.writes).toEqual(["append","create","send","append","create","send","append"]);
      expect(f.rows()[0]).toMatchObject({state:"VERIFIED",phase_count:7,phase_index:7});
      expect([...f.blocks.values()].filter(x=>x.type==="callout")).toHaveLength(1);
    }finally{f.dispose();}
  });
  it("refuses an existing tagged banner before any provider write",async()=>{
    const f=fakeVisual();try{
      const id=uid();f.blocks.set(id,{id,type:"callout",parent:{type:"page_id",page_id:page},
        callout:{rich_text:[{plain_text:"Uncertain [nn:dashboard=example;banner]"}]}});
      expect(await f.client("apply_dashboard_manifest",bannerManifest,"banner-duplicate")).toMatchObject({ok:false,error:{send_state:"not_sent"}});
      expect(f.writes).toEqual([]);expect(f.rows()).toEqual([]);
    }finally{f.dispose();}
  });
  it("does not upload visuals after an uncertain native banner append",async()=>{
    const f=fakeVisual({bannerUnknown:true});try{
      for(let i=0;i<2;i++)expect(await f.client("apply_dashboard_manifest",mixedBannerManifest,"banner-unknown")).toMatchObject({ok:false});
      expect(f.writes).toEqual(["append"]);
      expect(f.rows()[0]).toMatchObject({state:"AMBIGUOUS",phase_count:7,phase_index:0});
      expect([...f.blocks.values()].filter(x=>x.type==="callout")).toHaveLength(1);
    }finally{f.dispose();}
  });
  it("does not upload visuals when native banner readback has drifted",async()=>{
    const f=fakeVisual({bannerDrift:true});try{
      expect(await f.client("apply_dashboard_manifest",mixedBannerManifest,"banner-drift")).toMatchObject({ok:false});
      expect(f.writes).toEqual(["append"]);
      expect(f.rows()[0]).toMatchObject({state:"PROVIDER_ACK",phase_count:7,phase_index:0});
    }finally{f.dispose();}
  });
  it("visual-only manifest stops all later mutations after uncertain send",async()=>{const f=fakeVisual({failSend:true});try{expect(await f.client("apply_dashboard_manifest",manifest,"manifest")).toMatchObject({ok:false,error:{send_state:"sent_outcome_unknown"}});expect(f.writes).toEqual(["create","send"]);expect(f.rows()[0]).toMatchObject({state:"AMBIGUOUS",phase_index:1,phase_count:6});}finally{f.dispose();}});
  it("executes ordered multi-visual manifest and retains prior effects on later failure",async()=>{const f=fakeVisual({secondFail:true});try{expect(await f.client("apply_dashboard_manifest",manifest,"manifest")).toMatchObject({ok:false});expect(f.writes).toEqual(["create","send","append","create","send"]);expect(f.rows()[0]).toMatchObject({state:"AMBIGUOUS",phase_index:4});expect(JSON.parse(String(f.rows()[0].effects))).toHaveLength(4);}finally{f.dispose();}});
  it("reconciles only the operator-pinned existing embed and appends the other component",async()=>{const f=fakeVisual({existing:true});try{expect(await f.client("reconcile_dashboard",manifest,"reconcile")).toMatchObject({ok:true,data:{actions:[{action:"updated",block_id:f.knownBlock},{action:"created"}]}});expect(f.writes).toEqual(["create","send","update","create","send","append"]);expect(f.rows()[0]).toMatchObject({state:"VERIFIED",phase_index:6});}finally{f.dispose();}});
  it("refuses wrong peers, unapproved input, unsupported manifest fields and incomplete scans before writes",async()=>{const f=fakeVisual({incomplete:true});try{const request={version:1,operation:"render_visual_component",payload:standalone,idempotency_key:"key",correlation_id:randomUUID()};expect(await f.frame({...peer,remote:true},Buffer.from(JSON.stringify(request)))).toMatchObject({state:"hold"});expect(await f.client("render_visual_component",standalone,"key")).toMatchObject({ok:false,error:{send_state:"not_sent"}});expect(await f.client("apply_dashboard_manifest",{manifest:{...manifest.manifest,native_views:[{id:"no"}]}},"other")).toMatchObject({ok:false,error:{send_state:"not_sent"}});expect(f.writes).toEqual([]);expect(f.rows()).toEqual([]);}finally{f.dispose();}});
});
describe("composite phase crash and authority boundaries",()=>{
  it("refuses an incorrect phase ACK, skipped phase and mismatched lease",()=>{
    const s=storage();try{const store=s.open("initialize"),plan=[{kind:"upload_create",descriptor:compositeDigest("first")},{kind:"embed_append",descriptor:compositeDigest("second")}];
      const lease=store.admit(scope,"key","render_visual_component",compositeDigest("intent"),plan)!;
      expect(lease).toBeDefined();expect(store.start(lease,1)).toBe(false);expect(store.start({...lease,planDigest:"a".repeat(64)},0)).toBe(false);
      expect(store.start(lease,0)).toBe(true);expect(store.acknowledge(lease,0,{phase:"embed_append",id:uid()})).toBe(false);expect(store.verify(lease,0)).toBe(false);
      expect(store.acknowledge(lease,0,{phase:"upload_create",id:uid()})).toBe(true);expect(store.start(lease,1)).toBe(false);expect(store.verify(lease,0)).toBe(true);expect(store.start(lease,1)).toBe(true);
      expect(s.rows()[0]).toMatchObject({state:"CALL_STARTED",phase_index:1});
    }finally{s.dispose();}
  });
  it("retains CALL_STARTED across actual child-process exit and refuses all later composite writes",async()=>{
    const s=storage();try{s.open("initialize").close();
      const moduleUrl=pathToFileURL(path.resolve("src/coordination/dashboard-widget-receipts.ts")).href;
      const code=`import {CompositeMutationReceipts} from ${JSON.stringify(moduleUrl)}; const scope=${JSON.stringify(scope)}; const r=CompositeMutationReceipts.open({databasePath:${JSON.stringify(s.options.databasePath)},verifyLocalPath:p=>p===${JSON.stringify(s.options.databasePath)},verifyScope:s=>s.workspaceId===scope.workspaceId&&s.principalId===scope.principalId});if(r.kind!=="opened")process.exit(11);const lease=r.store.admit(scope,"crash","render_visual_component","${compositeDigest("request")}",[{kind:"upload_create",descriptor:"${compositeDigest("phase")}"}]);if(!lease||!r.store.start(lease,0))process.exit(12);process.exit(23);`;
      const child=spawnSync(process.execPath,["--input-type=module","-e",code],{encoding:"utf8",timeout:10000});expect(child.status,child.stderr).toBe(23);
      const send=vi.fn(async()=>uid());expect(await executeComposite({store:s.open(),scope,key:"new",operation:"render_visual_component",fingerprint:compositeDigest("new"),phases:[{kind:"upload_create",descriptor:compositeDigest("new"),send,verify:async()=>true}],timeoutMs:1000})).toMatchObject({kind:"hold",stage:"admission"});expect(send).not.toHaveBeenCalled();expect(s.rows()[0]).toMatchObject({state:"CALL_STARTED",phase_index:0});
    }finally{s.dispose();}
  });
  it("requires independent primitive grants even for an approved composite fingerprint",async()=>{const f=fakeVisual({denyPrimitive:true});try{expect(await f.client("render_visual_component",standalone,"key")).toMatchObject({ok:false,error:{send_state:"not_sent"}});expect(f.writes).toEqual([]);expect(f.rows()).toEqual([]);}finally{f.dispose();}});
});
it("never grants a mutation permit after late read-only phase preflight",async()=>{
  const s=storage();try{const store=s.open("initialize");let finish!:(v:boolean)=>void;const send=vi.fn(async()=>uid());
    const phases:CompositePhase[]=[{kind:"upload_create",descriptor:compositeDigest("a"),send:async()=>uid(),verify:async()=>true},{kind:"embed_append",descriptor:compositeDigest("b"),beforeSend:()=>new Promise(r=>{finish=r;}),send,verify:async()=>true}];
    const result=await executeComposite({scope,key:"late",operation:"render_visual_component",fingerprint:compositeDigest("intent"),phases,store,timeoutMs:40});expect(result).toMatchObject({kind:"hold",stage:"preflight"});finish(true);await new Promise(r=>setTimeout(r,20));expect(send).not.toHaveBeenCalled();expect(s.rows()[0]).toMatchObject({state:"PREPARED",phase_index:1});
  }finally{s.dispose();}
});