import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import { strictLegacyWidgetFixture } from "./strict-legacy-widget.js";
import { compositeRequestFingerprint } from "../../src/protected-mutation-service/composite-visual.js";
import { getOperation } from "../../src/operations/registry.js";
import { sanitizeProtectedMutationPayload } from "../../src/coordination/protected-mutation-client.js";
import type { CompositeOperation } from "../../src/coordination/dashboard-widget-receipts.js";
const uid=()=>randomUUID().replace(/-/g,"");
const bare=(s:string)=>s.replace(/-/g,"").toLowerCase();
export function strictLegacyCompositeFixture(operation:CompositeOperation,payload:unknown,opts:{existing?:{component:string;id:string}; fail?:"send"|"append"|"update"|"malformed"; approveViews?:boolean}={}){
  const parsed=getOperation(operation)!.schema.parse(payload) as any;
  const clean=sanitizeProtectedMutationPayload(parsed);
  const page=bare(operation==="render_visual_component"?parsed.attach_to_page_id:parsed.manifest.target_page_id);
  const uploads=new Map<string,any>(),blocks=new Map<string,any>(),writes:string[]=[];
  const dashboard=bare(parsed.manifest?.native_views?.[0]?.dashboard_view_id??uid());
  const source=bare(parsed.manifest?.native_views?.[0]?.data_source_id??uid());
  const api={dataSources:{retrieve:vi.fn(async()=>({id:source,properties:{}}))},views:{retrieve:vi.fn(async({view_id}:{view_id:string})=>bare(view_id)===dashboard?{id:dashboard,type:"dashboard",configuration:{rows:[]}}:undefined),create:vi.fn(async()=>{writes.push("view-create");throw Error("unexpected view write");})}};
  if(opts.existing)blocks.set(bare(opts.existing.id),{id:bare(opts.existing.id),type:"embed",parent:{type:"page_id",page_id:page},embed:{type:"file_upload",file_upload:{id:uid()},caption:[{plain_text:"[nn:id="+opts.existing.component+";v=0.1;sha=000000000000;gen=2026-01-01]"}]}});
  const respond=(v:unknown)=>new Response(JSON.stringify(v),{status:200,headers:{"content-type":"application/json"}});
  const f=strictLegacyWidgetFixture([{view_id:dashboard,data_source_id:source,name:"fixture",type:"table"}],api,{
    pageId:page,approvedRequestFingerprints:[compositeRequestFingerprint(operation,clean)],approvedExistingEmbeds:opts.existing?{[opts.existing.component]:bare(opts.existing.id)}:{},
    approvedPrimitives:["append_blocks","upload_file","update_block",...(opts.approveViews?["create_view" as const]:[])],
    http:async(route,method,init)=>{
      if(method==="GET"&&route==="/v1/pages/"+page)return respond({id:page});
      if(method==="GET"&&route==="/v1/blocks/"+page+"/children")return respond({results:[...blocks.values()],has_more:false,next_cursor:null});
      if(method==="POST"&&route==="/v1/file_uploads"){writes.push("create");const body=JSON.parse(String(init?.body));const id=uid(),u={id,status:"pending",filename:body.filename,content_type:body.content_type};uploads.set(id,u);return respond(u);}
      if(route.startsWith("/v1/file_uploads/")){const id=route.split("/")[3],u=uploads.get(id);if(!u)throw Error("missing upload");if(method==="POST"){writes.push("send");if(opts.fail==="send")throw Error("lost send");u.status="uploaded";}return respond(u);}
      if(method==="PATCH"&&route.startsWith("/v1/blocks/")){const append=route.endsWith("/children"),kind=append?"append":"update";writes.push(kind);const body=JSON.parse(String(init?.body)),id=append?uid():route.split("/")[3];
        if(opts.fail===kind)throw Error("lost response");
        if(!append&&opts.fail==="malformed")return respond({id:"different-block",type:"embed"});
        const b=append?body.children[0]:{type:"embed",embed:body.embed};const block={...b,id,parent:{type:"page_id",page_id:page}};blocks.set(id,block);return respond(append?{results:[block]}:block);}
      if(method==="GET"&&route.startsWith("/v1/blocks/"))return respond(blocks.get(route.split("/")[3]));
      throw Error("unexpected fixture route "+method+" "+route);
    }});
  return {...f,writes,blocks,uploads,api};
}
