import {afterEach,beforeAll,describe,it,expect,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {initOperations} from "../src/operations/index.js";
import {dispatch} from "../src/dispatch/index.js";
import {bindClientAuthorization,clientAuthorizationPartition} from "../src/services/client-partition.js";
import {strictLegacyWidgetFixture} from "./fixtures/strict-legacy-widget.js";
const route=vi.hoisted(()=>({current:undefined as ReturnType<typeof import("../src/coordination/protected-mutation-client.js").createProtectedMutationClient>|undefined}));
vi.mock("../src/coordination/protected-mutation-client.js",async original=>{
  const real=await original<typeof import("../src/coordination/protected-mutation-client.js")>();
  return {...real,gatewayProtectedMutationClient:(...args:Parameters<typeof real.gatewayProtectedMutationClient>)=>(route.current??real.gatewayProtectedMutationClient)(...args)};
});
const make=()=>({dataSources:{retrieve:vi.fn()},views:{retrieve:vi.fn(),create:vi.fn()}});
const uid=()=>randomUUID().replace(/-/g,"");
const empty=(id:string)=>({object:"view",id,type:"dashboard",configuration:{rows:[]}});
let fixtures:Array<ReturnType<typeof strictLegacyWidgetFixture>>=[];
function bind(approved:Parameters<typeof strictLegacyWidgetFixture>[0],api:ReturnType<typeof make>){
  const f=strictLegacyWidgetFixture(approved,api);fixtures.push(f);route.current=f.route;return f;
}
beforeAll(async()=>{await initOperations();});
afterEach(()=>{route.current=undefined;for(const f of fixtures.reverse())f.dispose();fixtures=[];});
const pending={ok:false,error:{code:"dashboard_widget_verification_pending",send_state:"sent_outcome_unknown"}};
describe("Dec06 widget partition",()=>{
  it("does not share a pending ID across authenticated clients; retains A hold on return",async()=>{
    const a=make(),b=make(),req={view_id:uid(),data_source_id:uid(),name:"Widget",type:"table" as const},reqB={...req,data_source_id:uid()},idA=uid(),idB=uid();
    const f=bind([req],a);
    a.views.retrieve.mockResolvedValue(empty(req.view_id));a.views.create.mockResolvedValue({id:idA,name:req.name,type:req.type});
    expect(await dispatch("ensure_dashboard_widget",{...req,idempotency_key:"auth-a"})).toMatchObject(pending);
    const g=bind([reqB],b);
    b.views.retrieve.mockResolvedValue(empty(reqB.view_id));b.views.create.mockResolvedValue({id:idB,name:reqB.name,type:reqB.type});
    expect(await dispatch("ensure_dashboard_widget",{...reqB,idempotency_key:"auth-b"})).toMatchObject(pending);
    expect(f.scope).not.toEqual(g.scope);
    expect(f.inspect(req)).toMatchObject({kind:"observed",receipt:{state:"PROVIDER_ACK",providerId:idA}});
    expect(g.inspect(reqB)).toMatchObject({kind:"observed",receipt:{state:"PROVIDER_ACK",providerId:idB}});
    route.current=f.route;
    expect(await dispatch("ensure_dashboard_widget",{...req,idempotency_key:"auth-a"})).toMatchObject(pending);
    const foreign=await dispatch("ensure_dashboard_widget",{...req,data_source_id:uid(),idempotency_key:"foreign-source"});
    expect(foreign.ok).toBe(false);
    expect(JSON.stringify(foreign).replace(/-/g,"")).not.toContain(idA);
    expect(JSON.stringify(foreign).replace(/-/g,"")).not.toContain(idB);
    expect(a.views.create).toHaveBeenCalledTimes(1);expect(b.views.create).toHaveBeenCalledTimes(1);
  });
  it("retains an uncertain creation across client replacement with the same authorization",async()=>{
    const first=make(),second=make(),unrelated=make();
    bindClientAuthorization(first,"synthetic-auth-a");bindClientAuthorization(second,"synthetic-auth-a");bindClientAuthorization(unrelated,"synthetic-auth-b");
    expect(clientAuthorizationPartition(first)).toBe(clientAuthorizationPartition(second));
    expect(clientAuthorizationPartition(first)).not.toBe(clientAuthorizationPartition(unrelated));
    expect(String(clientAuthorizationPartition(first))).not.toContain("synthetic-auth-a");
    const input={view_id:uid(),data_source_id:uid(),name:"Rebound",type:"table" as const},id=uid();
    const f=bind([input],first);
    first.views.retrieve.mockResolvedValue(empty(input.view_id));first.views.create.mockResolvedValue({id,name:input.name,type:input.type});
    expect(await dispatch("ensure_dashboard_widget",{...input,idempotency_key:"rebound"})).toMatchObject(pending);
    second.views.retrieve.mockResolvedValue(empty(input.view_id));
    route.current=f.reopen(second);
    expect(await dispatch("ensure_dashboard_widget",{...input,idempotency_key:"rebound"})).toMatchObject(pending);
    expect(second.views.create).not.toHaveBeenCalled();
    expect(f.inspect(input)).toMatchObject({kind:"observed",receipt:{state:"PROVIDER_ACK",providerId:id}});
    second.views.retrieve.mockImplementation(async({view_id})=>view_id===input.view_id?
      {...empty(input.view_id),configuration:{rows:[{widgets:[{view_id:id}]}]}}:{id,name:input.name,type:input.type,data_source_id:input.data_source_id,dashboard_view_id:input.view_id});
    expect(await dispatch("ensure_dashboard_widget",{...input,idempotency_key:"rebound"})).toMatchObject({ok:true,data:{action:"existing"}});
    expect(second.views.create).not.toHaveBeenCalled();
  });
  it("treats explicit configuration array order, size, duplicates and extra elements as material drift",async()=>{
    const a=make(),dash=uid(),source=uid(),id=uid(),line1={value:10,label:"Target",color:"green",dash_style:"dash"},line2={value:20,label:"Second",color:"red",dash_style:"solid"};
    const request={view_id:dash,data_source_id:source,name:"Chart",type:"chart" as const,configuration:{type:"chart",chart_type:"column",reference_lines:[line1,line2]}};
    bind([request],a);
    a.dataSources.retrieve.mockResolvedValue({id:source,properties:{Name:{id:"name-id",type:"title"}}});
    let i=0;
    for(const lines of [[line1,line2],[line2,line1],[line1],[line1,line2,line2],[line1,line2,{value:30,label:"Other"}]]){
      a.views.retrieve.mockImplementation(async({view_id})=>view_id===dash?{...empty(dash),configuration:{rows:[{widgets:[{view_id:id}]}]}}:{id,name:"Chart",type:"chart",data_source_id:source,dashboard_view_id:dash,filter:null,configuration:{type:"chart",chart_type:"column",reference_lines:lines.map((line,j)=>({...line,id:"server-"+j}))}});
      const res=await dispatch("ensure_dashboard_widget",{...request,idempotency_key:"array-"+i++});
      if(lines.length===2&&lines[0]===line1)expect(res).toMatchObject({ok:true,data:{action:"existing"}});
      else expect(res).toMatchObject({ok:false,error:{code:"dashboard_widget_conflict"}});
    }
    expect(a.views.create).not.toHaveBeenCalled();
  });
});
