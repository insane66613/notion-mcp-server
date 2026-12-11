import { Client } from "../utils/notion-sdk-runtime.js";
import { withReadbackRenderTimestamp } from "../visuals/html-bundler.js";
import { asSdk, type AppendBlockBody, type UpdateBlockBody, type CreateViewBody } from "../utils/notion-types.js";
import { inspectDashboardLayout, checkWidgetCapacity, widgetPlacementMatches, widgetSettingsMatch } from "./legacy-widget-readback.js";
import { renderVisualComponent, VISUAL_COMPONENT_IDS } from "../visuals/component-registry.js";
import { fingerprintWidgetIntent, parseWidgetReceiptScope } from "../coordination/widget-identity.js";
import { CompositeMutationReceipts, UnifiedMutationAdmission, validCallerMutationKey, type CompositeOperation, type CompositeEffect } from "../coordination/dashboard-widget-receipts.js";
import { canonicalId, canonicalGatewayWidgetIntent, type WidgetIntent } from "./protocol.js";
import { compositeDigest, executeComposite, type CompositePhase } from "./composite-executor.js";
import type { AuthenticatedPipePeer } from "./service.js";
import type { ProtectedMutationReply } from "../coordination/protected-mutation-client.js";
import { stableStringify } from "../utils/stable-json.js";

type R=Record<string,unknown>;
const obj=(v:unknown):R|undefined=>v!==null&&typeof v==="object"&&!Array.isArray(v)?v as R:undefined;
const exact=(v:R,allowed:string[])=>Object.keys(v).every(k=>allowed.includes(k));
const same=(a:unknown,b:unknown)=>!!canonicalId(a)&&canonicalId(a)===canonicalId(b);
const token=(v:unknown):v is string=>typeof v==="string"&&/^[a-zA-Z0-9._-]{1,120}$/.test(v);
const text=(v:unknown,max=1000):v is string=>typeof v==="string"&&v.length<=max&&!/\p{C}/u.test(v);
type Visual={component_type:string;props:R;caption?:string};
type TabPanel={label:string;markdown?:string};
type NativeView={logicalId:string;intent:WidgetIntent};
type NavigationItem={title:string;targetId?:string;badge?:string};
type Request={page:string;visuals:Visual[];dashboardId?:string;banner?:{text:string;color?:string};tabs?:TabPanel[];views?:NativeView[];navigation?:NavigationItem[]};
const logicalViewName=(value:string)=>value.normalize("NFKC").trim().replace(/\s+/gu," ").toLowerCase();
const operationOk=(v:unknown):v is CompositeOperation=>v==="render_visual_component"||v==="apply_dashboard_manifest"||v==="reconcile_dashboard";
function parse(operation:CompositeOperation,payload:unknown):Request|undefined {
  try {
    const raw=obj(payload);if(!raw)return;
    const page=canonicalId(operation==="render_visual_component"?raw.attach_to_page_id:obj(raw.manifest)?.target_page_id);
    if(!page)return;
    // Reuse the bounded JSON validator (rejects cycles, proxies, accessors,
    // non-JSON fields); outer frame is already bounded compact JSON.
    fingerprintWidgetIntent({view_id:page,data_source_id:page,name:"composite",type:"table",filter:raw});
    const visual=(v:R):Visual|undefined=>{
      if(!VISUAL_COMPONENT_IDS.includes(String(v.component_type))||!obj(v.props)||(v.caption!==undefined&&!text(v.caption)))return;
      return {component_type:String(v.component_type),props:structuredClone(v.props) as R,...(v.caption!==undefined?{caption:v.caption as string}:{})};
    };
    if(operation==="render_visual_component"){
      if(!exact(raw,["component_type","props","attach_to_page_id","caption"]))return;
      const v=visual(raw);return v?{page,visuals:[v]}:undefined;
    }
    // Explicit visual-only manifest subset. Refuse every unsupported legacy
    // operation before admission rather than dropping fields or falling back.
    if(!exact(raw,["manifest","dry_run"])||(raw.dry_run!==undefined&&raw.dry_run!==false))return;
    const m=obj(raw.manifest)!;
    if(!exact(m,["schema_version","dashboard_id","title","template","target_page_id","theme","banner_callout","visuals","native_views","tabs","navigation"])||!token(m.dashboard_id)||!text(m.title)||!String(m.title).trim()||
       (m.schema_version!==undefined&&m.schema_version!=="1.0")||(m.template!==undefined&&m.template!=="custom")||
       (m.theme!==undefined&&!(["auto","light","dark"] as unknown[]).includes(m.theme))||
       (m.navigation!==undefined&&(!Array.isArray(m.navigation)||m.navigation.length>16))||
       (m.native_views!==undefined&&(!Array.isArray(m.native_views)||m.native_views.length>16))||
       (m.tabs!==undefined&&(!Array.isArray(m.tabs)||m.tabs.length>16))||!Array.isArray(m.visuals)||m.visuals.length>16)return;
    const rawBanner=m.banner_callout===undefined?undefined:obj(m.banner_callout);
    if(m.banner_callout!==undefined&&(!rawBanner||!exact(rawBanner,["text","color"])||
      !text(rawBanner.text,1500)||!(rawBanner.text as string).trim()||
      (rawBanner.text as string).includes("[nn:dashboard=")||
      (rawBanner.color!==undefined&& (typeof rawBanner.color!=="string"||
       !/^(default|gray|brown|orange|yellow|green|blue|purple|pink|red)(?:_background)?$/.test(rawBanner.color)))))return;
    const tabs:TabPanel[]=[];
    if(Array.isArray(m.tabs))for(const rawTab of m.tabs){
      const tab=obj(rawTab);
      if(!tab||!exact(tab,["label","markdown"])||!text(tab.label,200)||!(tab.label as string).trim()||
        (tab.markdown!==undefined&&(typeof tab.markdown!=="string"||tab.markdown.length>1500||
        /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(tab.markdown))))return;
      tabs.push({label:tab.label as string,...(tab.markdown!==undefined?{markdown:tab.markdown as string}:{})});
    }
    const navigation:NavigationItem[]=[];
    if(Array.isArray(m.navigation))for(const rawNav of m.navigation){
      const item=obj(rawNav),target=item?.target_id===undefined?undefined:canonicalId(item.target_id);
      if(!item||!exact(item,["title","target_id","badge"])||!text(item.title,200)||
        !(item.title as string).trim()||(item.target_id!==undefined&&!target)||
        (item.badge!==undefined&&(!text(item.badge,40)||!(item.badge as string).trim())))return;
      navigation.push({title:item.title as string,...(target?{targetId:target}:{}),
        ...(item.badge!==undefined?{badge:item.badge as string}:{})});
    }
    const views:NativeView[]=[],viewIds=new Set<string>(),viewNames=new Set<string>();
    if(Array.isArray(m.native_views))for(const rawView of m.native_views){
      const nv=obj(rawView);
      if(!nv||!exact(nv,["id","name","data_source_id","type","mode","dashboard_view_id",
        "filter","sorts","quick_filters","configuration","show_data_source_title"])||
        !token(nv.id)||viewIds.has(nv.id as string)||nv.mode!=="dashboard_widget"||
        nv.show_data_source_title!==undefined)return;
      const intent=canonicalGatewayWidgetIntent("create_view",{
        view_id:nv.dashboard_view_id,data_source_id:nv.data_source_id,name:nv.name,type:nv.type,
        ...(nv.filter!==undefined?{filter:nv.filter}:{}),
        ...(nv.sorts!==undefined?{sorts:nv.sorts}:{}),
        ...(nv.quick_filters!==undefined?{quick_filters:nv.quick_filters}:{}),
        ...(nv.configuration!==undefined?{configuration:nv.configuration}:{})
      });
      if(!intent)return;
      const normalizedName=logicalViewName(intent.name);
      if(viewNames.has(normalizedName))return;
      viewIds.add(nv.id as string);viewNames.add(normalizedName);
      views.push({logicalId:nv.id as string,intent});
    }
    if(operation==="reconcile_dashboard"&&(tabs.length>0||rawBanner||views.length>0||navigation.length>0))return;
    if(!m.visuals.length&&!rawBanner&&!tabs.length&&!views.length&&!navigation.length||
      m.visuals.length*3+views.length+(tabs.length?1:0)+(rawBanner?1:0)+(navigation.length?1:0)>64)return;
    const visuals:Visual[]=[],seen=new Set<string>();
    for(const item of m.visuals){const v=obj(item);if(!v||!exact(v,["component_id","component_type","version","caption","stale_after_seconds","source_ids","props"])||!token(v.component_id)||seen.has(v.component_id)||
      (v.version!==undefined&&!token(v.version))||(v.source_ids!==undefined&&(!Array.isArray(v.source_ids)||v.source_ids.some(x=>!canonicalId(x))))||
      (v.stale_after_seconds!==undefined&&(!Number.isSafeInteger(v.stale_after_seconds)||Number(v.stale_after_seconds)<1)))return;
      seen.add(v.component_id);const parsed=visual(v);if(!parsed)return;
      parsed.props={...parsed.props,component_id:v.component_id,version:v.version??"1.0.0",theme:m.theme??"auto",...(v.source_ids!==undefined?{source_ids:v.source_ids}:{}),...(v.stale_after_seconds!==undefined?{stale_after_seconds:v.stale_after_seconds}:{})};visuals.push(parsed);
    }
    return {page,visuals,dashboardId:m.dashboard_id,...(tabs.length?{tabs}:{}),...(views.length?{views}:{}),
      ...(navigation.length?{navigation}:{}),
      ...(rawBanner?{banner:{text:rawBanner.text as string,...(rawBanner.color?{color:rawBanner.color as string}:{})}}:{})};
  }catch{return;}
}
export function compositeRequestFingerprint(operation:CompositeOperation,payload:unknown):string {return compositeDigest({operation,payload});}
export type CompositeVisualPolicy=Readonly<{gatewaySid:string;workspaceId:string;principalId:string;pageId:string;allowTrustedHtml:true;approvedRequestFingerprints:readonly string[];approvedPrimitives:readonly ("upload_file"|"append_blocks"|"update_block"|"create_view")[];approvedExistingEmbeds?:Readonly<Record<string,string>>}>;
const issuedCompositeHandlers = new WeakSet<Function>();
export function isIssuedCompositeHandler(value:unknown):value is ReturnType<typeof createCompositeVisualHandler>{return typeof value==="function"&&issuedCompositeHandlers.has(value);}
export function createCompositeVisualHandler(deps:{policy:CompositeVisualPolicy;store:CompositeMutationReceipts;credential:string;timeoutMs?:number;unifiedAdmission?:UnifiedMutationAdmission}) {
  const p=deps.policy, page=canonicalId(p.pageId), workspace=canonicalId(p.workspaceId), principal=canonicalId(p.principalId), gateway=p.gatewaySid;
  const approved=new Set(p.approvedRequestFingerprints), existing=new Map(Object.entries(p.approvedExistingEmbeds??{}));
  const timeoutMs=deps.timeoutMs??15000;
  const primitives=new Set(p.approvedPrimitives);
  if(!page||!workspace||!principal||!/^S-1-5-80-(?:[0-9]{1,10}-){4}[0-9]{1,10}$/.test(gateway)||p.allowTrustedHtml!==true||!(deps.store instanceof CompositeMutationReceipts)||!approved.size||approved.size>256||[...approved].some(x=>!(/^[a-f0-9]{64}$/).test(x))||[...existing].some(([k,v])=>!token(k)||!canonicalId(v))||new Set([...existing.values()].map(canonicalId)).size!==existing.size||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>60000||!deps.credential.trim())throw Error("invalid composite policy");
  const store=deps.store, unifiedAdmission=deps.unifiedAdmission;
  if(unifiedAdmission!==undefined&&(!(unifiedAdmission instanceof UnifiedMutationAdmission)||!unifiedAdmission.matchesCompositeStore(store)))throw Error("unified composite binding mismatch");
  if(unifiedAdmission)store.bindUnifiedAdmission(unifiedAdmission);
  const client=new Client({auth:deps.credential,notionVersion:"2026-03-11",retry:false,timeoutMs,logger:()=>{},fetch:async(url,init)=>{
    const target=new URL(url),method=init?.method?.toUpperCase(),route=target.pathname;
    const id="[a-f0-9-]{32,36}";
    const allowed=method==="GET"&&(route==="/v1/users/me"||new RegExp(`^/v1/(file_uploads|blocks|pages|views|data_sources)/${id}$`,`i`).test(route)||new RegExp(`^/v1/blocks/${id}/children$`,`i`).test(route))||
      method==="POST"&&(route==="/v1/file_uploads"||route==="/v1/views"||new RegExp(`^/v1/file_uploads/${id}/send$`,`i`).test(route))||
      method==="PATCH"&&new RegExp(`^/v1/blocks/${id}(/children)?$`,`i`).test(route);
    const list=method==="GET"&&route.endsWith("/children");
    if(target.origin!=="https://api.notion.com"||target.username||target.password||target.hash||!allowed||(!list&&target.search)||[...target.searchParams.keys()].some(k=>k!=="page_size"&&k!=="start_cursor"))throw Error("composite provider route denied");
    return fetch(target,{method,headers:init?.headers,body:init?.body,redirect:"error",signal:AbortSignal.timeout(timeoutMs)});
  }});
  const parentMatches=(v:R|undefined)=>{const parent=obj(v?.parent);return !!parent&&(same(parent.page_id,page)||same(parent.block_id,page));};
  const captionOf=(v:R|undefined)=>{const c=obj(v?.embed)?.caption;return Array.isArray(c)?c.map(x=>String(obj(x)?.plain_text??obj(obj(x)?.text)?.content??"")).join(""):"";};
  async function scan():Promise<R[]> {
    const rows:R[]=[],cursors=new Set<string>(),ids=new Set<string>();let cursor:string|undefined;
    for(let i=0;i<20;i++){
      const res=await client.blocks.children.list({block_id:page!,page_size:100,...(cursor?{start_cursor:cursor}:{})});
      if(!Array.isArray(res.results)||typeof res.has_more!=="boolean")throw Error("incomplete scan");
      for(const item of res.results){const b=obj(item),id=canonicalId(b?.id);if(!b||!id||ids.has(id)||!parentMatches(b))throw Error("invalid member");ids.add(id);rows.push(b);}
      if(!res.has_more)return rows;
      if(typeof res.next_cursor!=="string"||!res.next_cursor||cursors.has(res.next_cursor))throw Error("incomplete scan");cursor=res.next_cursor;cursors.add(cursor);
    }throw Error("scan bound");
  }
  const handler=async(peer:AuthenticatedPipePeer|undefined,operation:unknown,payload:unknown,key:unknown,correlation:string):Promise<ProtectedMutationReply|undefined>=>{
    if(!operationOk(operation)||!validCallerMutationKey(key)||!canonicalId(correlation))return;
    const envelope={version:1 as const,operation,idempotency_key:key,correlation_id:correlation};
    const refuse=()=>({...envelope,state:"refused" as const});
    if(!peer||peer.transport!=="windows_named_pipe"||peer.remote!==false||peer.sid!==gateway)return {...envelope,state:"hold"};
    const request=parse(operation,payload);if(!request||request.page!==page)return refuse();
    const fp=compositeRequestFingerprint(operation,payload);if(!approved.has(fp)||!primitives.has("append_blocks")||
      (request.visuals.length>0&&!primitives.has("upload_file"))||
      (request.views?.length&&!primitives.has("create_view"))||
      (operation==="reconcile_dashboard"&&!primitives.has("update_block")))return refuse();
    let phases:CompositePhase[]=[],scope,bannerIndex:number|undefined,tabsIndex:number|undefined,navigationIndex:number|undefined;
    const outputs:Array<{id:string;metadata:unknown;byte_size:number;index:number;action:string}>=[];
    const viewOutputs:Array<{id:string;index:number}>=[];
    try {
      scope=parseWidgetReceiptScope(await client.users.me({}));if(scope.workspaceId!==workspace||scope.principalId!==principal)return refuse();
      // Inspect exact durable history before current page admission: a failed
      // provider read cannot erase an already admitted unknown submission.
      const submitted=unifiedAdmission?.seenExactSubmission(scope,key,operation,fp)===true;
      const prior=submitted?store.inspectSubmission(scope,key,operation,fp):undefined;
      if(submitted&&!prior)return {...envelope,state:"hold"};
      if(prior&&prior.state!=="VERIFIED")return {...envelope,state:"hold",receipt_id:prior.receiptId,composite_progress:{state:prior.state,phase_index:prior.index,phases:prior.plan.map((p,i)=>({kind:p.kind,status:i<prior.index?"response_verified":i>prior.index||prior.state==="PREPARED"?"not_attempted":"indeterminate",...(prior.effects[i]?{provider_id:prior.effects[i].id}:{})}))}};
      if(prior&&unifiedAdmission!.verifiedCompositeReceipt(scope,key,operation,fp)!==prior.receiptId)return {...envelope,state:"hold",receipt_id:prior.receiptId};
      const target=obj(await client.pages.retrieve({page_id:page}));if(!same(target?.id,page)||target?.archived===true||target?.in_trash===true)return refuse();
      const members=await scan(), seen=new Set<string>();
      if(prior){
        if(operation!=="render_visual_component"||unifiedAdmission!.verifiedCompositeReceipt(scope,key,operation,fp)!==prior.receiptId||prior.plan.length!==3||prior.effects.length!==3||prior.plan.map(p=>p.kind).join(",")!=="upload_create,upload_send,embed_append")return refuse();
        const [created,sent,attached]=prior.effects;
        if(created.id!==sent.id)return refuse();
        const existing=members.filter(b=>same(b.id,attached.id)&&b.type==="embed");
        if(existing.length!==1)return refuse();
        const live=obj(await client.blocks.retrieve({block_id:attached.id}));
        if(!same(live?.id,attached.id)||live?.type!=="embed"||!parentMatches(live)||!same(obj(obj(live.embed)?.file_upload)?.id,sent.id))return refuse();
        const actualCaption=captionOf(live),date=/;gen=(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)(?:;|\])/.exec(actualCaption)?.[1];
        if(!date)return refuse();
        const v=request.visuals[0],rendered=withReadbackRenderTimestamp(date,()=>renderVisualComponent(v.component_type,v.props)),m=rendered.metadata;
        const tag=`[nn:id=${m.component_id};v=${m.version};sha=${m.sha256.slice(0,12)}${m.content_sha256?`;content=${m.content_sha256.slice(0,12)}`:""};gen=${m.generated_at}${typeof m.stale_after_seconds==="number"?`;stale=${m.stale_after_seconds}`:""}]`;
        const caption=(v.caption?`${v.caption} `:"")+tag,filename=`${m.component_id}-v${m.version}.html`;
        const descriptor=compositeDigest({page,block:null,filename,sha:rendered.sha256,caption});
        const upload=obj(await client.fileUploads.retrieve({file_upload_id:sent.id}));
        if(!rendered.valid||actualCaption!==caption||captionOf(existing[0])!==caption||!prior.plan.every(p=>p.descriptor===descriptor)||!same(upload?.id,sent.id)||upload?.status!=="uploaded"||upload?.filename!==filename||upload?.content_type!=="text/html")return refuse();
        return {...envelope,state:"settled",receipt_id:prior.receiptId,receipt_decision:"deduplicated",result:{ok:true,data:{component_type:v.component_type,metadata:m,byte_size:rendered.byte_size,upload:{file_upload_id:sent.id,block_id:attached.id,block_type:"embed"}}}};
      }
      if(request.banner){
        if(operation!=="apply_dashboard_manifest"||!request.dashboardId)return refuse();
        const tag=`[nn:dashboard=${request.dashboardId};banner]`;
        const content=`${request.banner.text}\n${tag}`;
        const normalizedColor=request.banner.color;
        const expectedColor=normalizedColor??"default";
        const calloutText=(b:R|undefined)=>{
          const rich=obj(b?.callout)?.rich_text;
          if(!Array.isArray(rich))return;
          return rich.map(x=>String(obj(x)?.plain_text??obj(obj(x)?.text)?.content??"")).join("");
        };
        const tagged=(b:R)=>b.type==="callout"&&calloutText(b)?.includes(tag)===true;
        if(members.some(tagged)||content.length>1800)return refuse();
        bannerIndex=phases.length;
        const descriptor=compositeDigest({page,tag,content,color:expectedColor});
        phases.push({kind:"callout_append",descriptor,
          beforeSend:async()=>!(await scan()).some(tagged),
          send:async()=>{
            const callout={rich_text:[{type:"text",text:{content}}],
              ...(normalizedColor?{color:normalizedColor}:{})};
            const added=await client.blocks.children.append(asSdk<AppendBlockBody>({block_id:page,
              children:[{object:"block",type:"callout",callout}]}));
            return added.results?.[0]?.id;
          },
          verify:async id=>{
            const block=obj(await client.blocks.retrieve({block_id:id}));
            return same(block?.id,id)&&block?.type==="callout"&&parentMatches(block)&&
              calloutText(block)===content&&
              obj(block.callout)?.color===expectedColor;
          }});
      }
      if(request.tabs?.length){
        const tabPanels=request.tabs;
        const tabText=(value:unknown):string|undefined=>{
          const paragraph=obj(value)?.paragraph;
          const rich=obj(paragraph)?.rich_text;
          if(!Array.isArray(rich))return;
          return rich.map(piece=>String(obj(piece)?.plain_text??obj(obj(piece)?.text)?.content??"")).join("");
        };
        if(members.some(b=>b.type==="tab"))return refuse();
        tabsIndex=phases.length;
        const descriptor=compositeDigest({page,tabs:tabPanels});
        phases.push({kind:"tabs_append",descriptor,
          beforeSend:async()=>!(await scan()).some(b=>b.type==="tab"),
          send:async()=>{
            const children=tabPanels.map(panel=>({object:"block",type:"paragraph",paragraph:{
              rich_text:[{type:"text",text:{content:panel.label}}],
              ...(panel.markdown!==undefined?{children:[{object:"block",type:"paragraph",paragraph:{
                rich_text:[{type:"text",text:{content:panel.markdown}}]}}]}:{})
            }}));
            const added=await client.blocks.children.append(asSdk<AppendBlockBody>({block_id:page,
              children:[{object:"block",type:"tab",tab:{children}}]}));
            return added.results?.[0]?.id;
          },
          verify:async id=>{
            const block=obj(await client.blocks.retrieve({block_id:id}));
            if(!same(block?.id,id)||block?.type!=="tab"||!parentMatches(block))return false;
            const found=await client.blocks.children.list({block_id:id,page_size:100});
            if(found.has_more||!Array.isArray(found.results)||found.results.length!==tabPanels.length)return false;
            for(let i=0;i<tabPanels.length;i++){
              const item=obj(found.results[i]);
              if(!item||item.type!=="paragraph"||tabText(item)!==tabPanels[i].label||!same(obj(item.parent)?.block_id,id))return false;
              if(tabPanels[i].markdown!==undefined){
                const childId=canonicalId(item.id);
                if(!childId)return false;
                const nested=await client.blocks.children.list({block_id:childId,page_size:100});
                if(nested.has_more||nested.results.length!==1||tabText(nested.results[0])!==tabPanels[i].markdown)return false;
              }
            }
            return true;
          }});
      }
      if(request.navigation?.length){
        const entries=request.navigation,tag=`[nn:dashboard=${request.dashboardId};navigation]`;
        const richText=(value:unknown)=>{
          const pieces=value;
          if(!Array.isArray(pieces))return undefined;
          return pieces.map(piece=>String(obj(piece)?.plain_text??obj(obj(piece)?.text)?.content??"")).join("");
        };
        const tagged=(b:R)=>b.type==="toggle"&&richText(obj(b.toggle)?.rich_text)?.includes(tag)===true;
        if(members.some(tagged))return refuse();
        navigationIndex=phases.length;
        const title="Dashboard navigation\n"+tag;
        const descriptor=compositeDigest({page,tag,entries});
        phases.push({kind:"navigation_append",descriptor,
          beforeSend:async()=>!(await scan()).some(tagged),
          send:async()=>{
            const children=entries.map(entry=>{
              const label=entry.title+(entry.badge?" ["+entry.badge+"]":"");
              const rich_text=[{type:"text",text:{content:label,
                ...(entry.targetId?{link:{url:"https://www.notion.so/"+entry.targetId}}:{})}}];
              return {object:"block",type:"bulleted_list_item",bulleted_list_item:{rich_text}};
            });
            const added=await client.blocks.children.append(asSdk<AppendBlockBody>({block_id:page,
              children:[{object:"block",type:"toggle",toggle:{
                rich_text:[{type:"text",text:{content:title}}],children}}]}));
            return added.results?.[0]?.id;
          },verify:async id=>{
            const block=obj(await client.blocks.retrieve({block_id:id}));
            if(!same(block?.id,id)||block?.type!=="toggle"||!parentMatches(block)||
              richText(obj(block?.toggle)?.rich_text)!==title)return false;
            const saved=await client.blocks.children.list({block_id:id,page_size:100});
            if(saved.has_more||saved.results.length!==entries.length)return false;
            for(let i=0;i<entries.length;i++){
              const child=obj(saved.results[i]),data=obj(child?.bulleted_list_item),
                rich=data?.rich_text;
              const label=entries[i].title+(entries[i].badge?" ["+entries[i].badge+"]":"");
              const expectedLink=entries[i].targetId?"https://www.notion.so/"+entries[i].targetId:undefined;
              const first=Array.isArray(rich)?obj(rich[0]):undefined;
              const link=obj(obj(first?.text)?.link)?.url;
              if(!child||child.type!=="bulleted_list_item"||!same(obj(child.parent)?.block_id,id)||
                richText(rich)!==label||link!==expectedLink)return false;
            }
            return true;
          }});
      }
      for(const v of request.visuals){
        const rendered=renderVisualComponent(v.component_type,v.props),m=rendered.metadata;
        if(!rendered.valid||!token(m.component_id)||!token(m.version)||seen.has(m.component_id)||!(/^[a-f0-9]{64}$/i).test(rendered.sha256)||Buffer.byteLength(rendered.html,"utf8")>1024*1024)return refuse();seen.add(m.component_id);
        const tag=`[nn:id=${m.component_id};v=${m.version};sha=${m.sha256.slice(0,12)}${m.content_sha256?`;content=${m.content_sha256.slice(0,12)}`:""};gen=${m.generated_at}${typeof m.stale_after_seconds==="number"?`;stale=${m.stale_after_seconds}`:""}]`;
        const caption=(v.caption?`${v.caption} `:"")+tag;
        if(caption.length>2000||v.caption?.includes("[nn:"))return refuse();
        const filename=`${m.component_id}-v${m.version}.html`,block=operation==="reconcile_dashboard"?canonicalId(existing.get(m.component_id)):undefined;
        const matches=members.filter(b=>b.type==="embed"&&captionOf(b).includes(`[nn:id=${m.component_id};`));
        if(block?(matches.length!==1||!same(matches[0].id,block)):matches.length!==0)return refuse();
        const index=phases.length, desc=compositeDigest({page,block:block??null,filename,sha:rendered.sha256,caption});
        let createWitness=false,sendWitness=false,attachWitness=false;
        const uploadId=(prior:readonly CompositeEffect[])=>prior[index]?.id;
        const readUpload=async(id:string,status:string)=>{const u=obj(await client.fileUploads.retrieve({file_upload_id:id}));return same(u?.id,id)&&u?.status===status&&u?.filename===filename&&u?.content_type==="text/html";};
        const verifyBlock=async(id:string,upload:string)=>{const b=obj(await client.blocks.retrieve({block_id:id}));return same(b?.id,id)&&b?.type==="embed"&&parentMatches(b)&&captionOf(b)===caption&&same(obj(obj(b?.embed)?.file_upload)?.id,upload);};
        phases.push({kind:"upload_create",descriptor:desc,send:async()=>{const u=await client.fileUploads.create({mode:"single_part",filename,content_type:"text/html"});createWitness=u.status==="pending";return u.id;},verify:async(id)=>createWitness&&await readUpload(id,"pending")});
        phases.push({kind:"upload_send",descriptor:desc,send:async prior=>{const id=uploadId(prior);const u=await client.fileUploads.send({file_upload_id:id,file:{filename,data:new Blob([rendered.html],{type:"text/html"})}});sendWitness=same(u.id,id)&&u.status==="uploaded";return id;},verify:async(id)=>sendWitness&&await readUpload(id,"uploaded")});
        phases.push({kind:block?"embed_update":"embed_append",descriptor:desc,beforeSend:async()=>{
          // Read-only and independently bounded BEFORE the durable send permit.
          // A late response must never invoke a PATCH.
          const live=await scan(), current=live.filter(b=>b.type==="embed"&&captionOf(b).includes(`[nn:id=${m.component_id};`));
          return block?current.length===1&&same(current[0].id,block)&&captionOf(current[0])===captionOf(matches[0]):current.length===0;
        },send:async prior=>{
          const upload=uploadId(prior),embed={type:"file_upload",file_upload:{id:upload},caption:[{type:"text",text:{content:caption}}]};
          const b=block?obj(await client.blocks.update(asSdk<UpdateBlockBody>({block_id:block,embed}))):obj((await client.blocks.children.append(asSdk<AppendBlockBody>({block_id:page,children:[{type:"embed",embed}]}))).results?.[0]);
          attachWitness=b?.type==="embed"&&(!block||same(b.id,block))&&same(obj(obj(b?.embed)?.file_upload)?.id,upload);
          return b?.id;
        },verify:async(id,prior)=>attachWitness&&await verifyBlock(id,uploadId(prior))});
        outputs.push({id:m.component_id,metadata:m,byte_size:rendered.byte_size,index,action:block?"updated":"created"});
      }
      for(const view of request.views??[]){
        const intent=view.intent,index=phases.length;
        const validate=async()=>{
          const parent=inspectDashboardLayout(await client.views.retrieve({view_id:intent.view_id}),intent.view_id);
          if(!parent.ok||checkWidgetCapacity(parent.rows,intent.placement))return false;
          const source=obj(await client.dataSources.retrieve({data_source_id:intent.data_source_id}));
          if(!same(source?.id,intent.data_source_id))return false;
          for(const id of parent.rows.flat()){
            const child=obj(await client.views.retrieve({view_id:id}));
            if(!same(child?.id,id)||!same(child?.dashboard_view_id,intent.view_id)||
              typeof child?.name!=="string"||logicalViewName(child.name)===logicalViewName(intent.name))return false;
          }
          return true;
        };
        // Validate all native views before any earlier composite phase can write; repeat at SEND.
        if(!await validate())return refuse();
        const descriptor=compositeDigest({page,view:view.logicalId,intent});
        phases.push({kind:"native_view_create",descriptor,beforeSend:validate,
          send:async()=>{
            const created=await client.views.create(asSdk<CreateViewBody>(intent));
            return created.id;
          },
          verify:async id=>{
            const [childRaw,parentRaw,sourceRaw]=await Promise.all([
              client.views.retrieve({view_id:id}),client.views.retrieve({view_id:intent.view_id}),
              client.dataSources.retrieve({data_source_id:intent.data_source_id})
            ]);
            const child=obj(childRaw),source=obj(sourceRaw),parent=inspectDashboardLayout(parentRaw,intent.view_id);
            return same(child?.id,id)&&same(child?.dashboard_view_id,intent.view_id)&&
              same(child?.data_source_id,intent.data_source_id)&&child?.name===intent.name&&
              child?.type===intent.type&&same(source?.id,intent.data_source_id)&&parent.ok&&
              widgetPlacementMatches(parent.rows,id,intent.placement)&&
              widgetSettingsMatch(child,intent,obj(source?.properties));
          }});
        viewOutputs.push({id:view.logicalId,index});
      }
    }catch{return refuse();}
    const unifiedLease=unifiedAdmission?.admit(scope,key,operation,fp);
    if(unifiedAdmission&&!unifiedLease)return refuse();
    const result=await executeComposite({store,scope,key,operation,fingerprint:fp,phases,timeoutMs,...(unifiedAdmission&&unifiedLease?{active:()=>unifiedAdmission.active(unifiedLease),parent:unifiedLease}:{})});
    if(result.kind!=="verified"){
      const checkpoint=store.inspectSubmission(scope,key,operation,fp);
      return {...envelope,state:"hold",...(result.receiptId?{receipt_id:result.receiptId}:{}),...(checkpoint&&checkpoint.receiptId===result.receiptId?{composite_progress:{state:checkpoint.state,phase_index:checkpoint.index,phases:checkpoint.plan.map((p,i)=>({kind:p.kind,status:i<checkpoint.index?"response_verified":i>checkpoint.index||checkpoint.state==="PREPARED"?"not_attempted":"indeterminate",...(checkpoint.effects[i]?{provider_id:checkpoint.effects[i].id}:{})}))}}:{})};
    }
    if(unifiedAdmission&&(!unifiedLease||!unifiedAdmission.settleComposite(unifiedLease,result.receiptId)))return {...envelope,state:"hold",receipt_id:result.receiptId};
    const completed=outputs.map(o=>({type:"html_visual" as const,component_id:o.id,action:o.action,file_upload_id:result.effects[o.index].id,block_id:result.effects[o.index+2].id,metadata:o.metadata,byte_size:o.byte_size}));
    const bannerDone=bannerIndex===undefined?[]:[{type:"banner_callout" as const,step:"callout",id:"banner",action:"created",block_id:result.effects[bannerIndex].id}];
    const tabsDone=tabsIndex===undefined?[]:[{type:"native_tabs" as const,step:"tabs",id:"tab_container",action:"created",block_id:result.effects[tabsIndex].id}];
    const navigationDone=navigationIndex===undefined?[]:[{type:"native_navigation" as const,step:"navigation",
      id:"navigation",action:"created",block_id:result.effects[navigationIndex].id}];
    const nativeDone=viewOutputs.map(v=>({type:"native_view" as const,step:"native_view",id:v.id,
      action:"created",view_id:result.effects[v.index].id}));
    const allCompleted=[...bannerDone,...tabsDone,...navigationDone,...completed,...nativeDone];
    return {...envelope,state:"settled",receipt_id:result.receiptId,receipt_decision:"accepted",result:{ok:true,data:operation==="render_visual_component"?{component_type:request.visuals[0].component_type,metadata:completed[0].metadata,byte_size:completed[0].byte_size,upload:{file_upload_id:completed[0].file_upload_id,block_id:completed[0].block_id,block_type:"embed"}}:{dashboard_id:request.dashboardId,non_atomic:true,reconciliation_required:false,completed_count:allCompleted.length,completed:allCompleted,actions:allCompleted,failed:[],failed_count:0}}};
  };
  const issued=Object.freeze(Object.assign(handler,{unifiedAdmission}));
  issuedCompositeHandlers.add(issued);
  return issued;
}