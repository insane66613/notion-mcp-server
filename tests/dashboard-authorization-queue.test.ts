import {afterEach,beforeAll,describe,expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {bindClientAuthorization,clientAuthorizationPartition} from "../src/services/client-partition.js";
import {initOperations} from "../src/operations/index.js";
import {dispatch} from "../src/dispatch/index.js";
import {strictLegacyWidgetFixture} from "./fixtures/strict-legacy-widget.js";
const route=vi.hoisted(()=>({current:undefined as ReturnType<typeof import("../src/coordination/protected-mutation-client.js").createProtectedMutationClient>|undefined}));
vi.mock("../src/coordination/protected-mutation-client.js",async original=>{
  const real=await original<typeof import("../src/coordination/protected-mutation-client.js")>();
  return {...real,gatewayProtectedMutationClient:(...args:Parameters<typeof real.gatewayProtectedMutationClient>)=>(route.current??real.gatewayProtectedMutationClient)(...args)};
});
const make=(token:string)=>{const client={views:{retrieve:vi.fn(),create:vi.fn()},dataSources:{retrieve:vi.fn()}};bindClientAuthorization(client,token);return client;};
let active:ReturnType<typeof make>;
vi.mock("../src/services/notion.js",()=>({getClient:async()=>active}));
const uid=()=>randomUUID().replace(/-/g,"");
const request={view_id:uid(),data_source_id:uid(),name:"Widget",type:"table" as const};
const dashboard=(id:string,ids:string[]=[])=>({id,type:"dashboard",configuration:{rows:ids.length?[{widgets:ids.map(view_id=>({view_id}))}]:[]}});
const child=(id:string,name="Widget",dash=request.view_id)=>({id,name,type:"table",data_source_id:request.data_source_id,dashboard_view_id:dash,filter:null});
let fixtures:Array<ReturnType<typeof strictLegacyWidgetFixture>>=[];
function bind(approved:Parameters<typeof strictLegacyWidgetFixture>[0],api:ReturnType<typeof make>){
  const f=strictLegacyWidgetFixture(approved,api);fixtures.push(f);route.current=f.route;return f;
}
beforeAll(async()=>{await initOperations();});
afterEach(()=>{route.current=undefined;for(const f of fixtures.reverse())f.dispose();fixtures=[];});
function gate(){let release!:()=>void;const promise=new Promise<void>(resolve=>{release=resolve;});return {promise,release};}
const turn=()=>new Promise<void>(resolve=>setImmediate(resolve));
const pending={ok:false,error:{code:"dashboard_widget_verification_pending",send_state:"sent_outcome_unknown"}};
const refused={ok:false,error:{send_state:"not_sent"}};
describe("authorization-scoped dashboard serialization",()=>{
  it.each(["ensure_dashboard_widget","create_view"] as const)("another authorization's %s progresses despite a blocked ensure on the same textual dashboard ID",async op=>{
    const a=make("cross-auth-a-"+op),b=make("cross-auth-b-"+op),entered=gate(),blocked=gate();
    a.views.retrieve.mockImplementation(async()=>{entered.release();await blocked.promise;return dashboard(request.view_id);});
    b.views.retrieve.mockResolvedValue(dashboard(request.view_id));b.views.create.mockResolvedValue(child(uid()));
    active=a;const first=dispatch("ensure_dashboard_widget",{...request,dry_run:true});
    await entered.promise;
    active=b;
    if(op==="create_view")bind([request],b);
    const second=dispatch(op,op==="ensure_dashboard_widget"?{...request,dry_run:true}:{...request,idempotency_key:"cross-auth-write"});
    try{
      const result=await Promise.race([second,new Promise<never>((_,reject)=>setTimeout(()=>reject(Error("independent authorization did not progress")),1000))]);
      expect(result).toMatchObject(op==="create_view"?pending:{ok:true});
      expect(b.views.retrieve).toHaveBeenCalledTimes(op==="create_view"?3:1);
      expect(a.views.create).not.toHaveBeenCalled();
    }finally{blocked.release();await Promise.all([first,second]);}
  });
  it("serializes both entrypoints for the same worker authorization and captures the queued client's authorization",async()=>{
    const a=make("shared-token"),replacement=make("shared-token"),c=make("unrelated-token");
    expect(clientAuthorizationPartition(a)).toBe(clientAuthorizationPartition(replacement));
    expect(clientAuthorizationPartition(a)).not.toBe(clientAuthorizationPartition(c));
    const entered=gate(),blocked=gate(),one=child(uid()),two=child(uid(),"Second"),other={...request,name:"Second"};
    bind([request,other],replacement);
    let visible=false;
    replacement.views.retrieve.mockImplementation(async({view_id})=>view_id===request.view_id?dashboard(view_id,visible?[one.id]:[]):view_id===one.id?one:two);
    replacement.views.create.mockImplementationOnce(async()=>{entered.release();await blocked.promise;visible=true;return one;}).mockResolvedValueOnce(two);
    active=a;
    const first=dispatch("ensure_dashboard_widget",{...request,idempotency_key:"shared-first"});
    await entered.promise;active=replacement;
    const second=dispatch("create_view",{...other,idempotency_key:"shared-second"});
    try{await turn();expect(replacement.views.create).toHaveBeenCalledTimes(1);active=c;}
    finally{blocked.release();await Promise.all([first,second]);}
    expect(await first).toMatchObject({ok:true,data:{action:"created"}});
    expect(await second).toMatchObject(pending);
    expect(replacement.views.create).toHaveBeenCalledTimes(2);
    expect(c.views.retrieve).not.toHaveBeenCalled();expect(c.views.create).not.toHaveBeenCalled();
    expect(a.views.create).not.toHaveBeenCalled();
  });
  it("does not serialize different dashboards even for the same token",async()=>{
    const a=make("one-token-two-dashboards"),entered=gate(),blocked=gate();
    a.views.retrieve.mockImplementation(async({view_id})=>{if(view_id.replace(/-/g,"")===request.view_id){entered.release();await blocked.promise;}return dashboard(view_id);});
    active=a;
    const first=dispatch("ensure_dashboard_widget",{...request,dry_run:true});
    await entered.promise;
    const second=dispatch("ensure_dashboard_widget",{...request,view_id:"other-dashboard",dry_run:true});
    let done=false;void second.then(()=>{done=true;});
    try{await turn();expect(done).toBe(true);}finally{blocked.release();await Promise.all([first,second]);}
  });
});
function trackPartition(client:object){
  const key=clientAuthorizationPartition(client),maps=new Set<Map<unknown,unknown>>(),original=Map.prototype.set;
  const spy=vi.spyOn(Map.prototype,"set").mockImplementation(function(this:Map<unknown,unknown>,k,v){if(k===key)maps.add(this);return original.call(this,k,v);});
  return {retained:()=>[...maps].filter(map=>map.has(key)).length,restore:()=>spy.mockRestore()};
}
describe("authorization partition lifecycle",()=>{
  it("retains no empty partition after dry run or a rejected dashboard read",async()=>{
    const a=make("cleanup-read-only");active=a;const tracker=trackPartition(a);
    try{
      a.views.retrieve.mockResolvedValueOnce(dashboard(request.view_id)).mockRejectedValueOnce(new Error("synthetic read failure"));
      expect(await dispatch("ensure_dashboard_widget",{...request,dry_run:true})).toMatchObject({ok:true});
      await turn();expect(tracker.retained()).toBe(0);
      expect(await dispatch("ensure_dashboard_widget",request)).toMatchObject({ok:false});
      await turn();expect(tracker.retained()).toBe(0);
    }finally{tracker.restore();}
  });
  it("retains genuine uncertain IDs until each exact widget is reconciled, then releases durable admission",async()=>{
    const a=make("cleanup-pending"),one=child(uid(),"One"),two=child(uid(),"Two"),first={...request,name:"One"},second={...request,name:"Two"};
    const f=bind([first,second],a);
    a.views.retrieve.mockResolvedValue(dashboard(request.view_id));a.views.create.mockResolvedValueOnce(one).mockResolvedValueOnce(two);
    const call=(name:string,key:string)=>dispatch("ensure_dashboard_widget",{...request,name,idempotency_key:key});
    expect(await call("One","one")).toMatchObject(pending);
    // Workspace-wide unknown-effect fence supersedes the old in-memory
    // behavior that permitted several unresolved CREATEs in one workspace.
    expect(await call("Two","two")).toMatchObject(refused);
    expect(a.views.create).toHaveBeenCalledTimes(1);
    expect(f.inspect(first)).toMatchObject({kind:"observed",receipt:{state:"PROVIDER_ACK",providerId:one.id}});
    a.views.retrieve.mockImplementation(async({view_id})=>view_id===request.view_id?dashboard(view_id,[one.id]):view_id===one.id?one:two);
    expect(await call("One","one")).toMatchObject({ok:true,data:{action:"existing"}});
    expect(await call("Two","two")).toMatchObject(pending);
    expect(f.inspect(second)).toMatchObject({kind:"observed",receipt:{state:"PROVIDER_ACK",providerId:two.id}});
    expect(f.parentRows().map(r=>r.state)).toEqual(["VERIFIED","PROVIDER_ACK"]);
    a.views.retrieve.mockImplementation(async({view_id})=>view_id===request.view_id?dashboard(view_id,[one.id,two.id]):view_id===one.id?one:two);
    expect(await call("Two","two")).toMatchObject({ok:true,data:{action:"existing"}});
    expect(f.parentRows().map(r=>r.state)).toEqual(["VERIFIED","VERIFIED"]);
    expect(a.views.create).toHaveBeenCalledTimes(2);
  });
  it("does not lose an uncertain creation when another dashboard reconciles the last earlier pending entry",async()=>{
    const a=make("cleanup-race"),otherId=uid(),first={...request,name:"First"},other={...request,view_id:otherId,name:"Second"},one=child(uid(),"First"),two=child(uid(),"Second",otherId);
    const f=bind([first,other],a),entered=gate(),blocked=gate();
    a.views.retrieve.mockImplementation(async({view_id})=>view_id===first.view_id?dashboard(view_id):view_id===otherId?dashboard(view_id):view_id===one.id?one:two);
    a.views.create.mockResolvedValueOnce(one);
    const call=(intent:typeof request,key:string)=>dispatch("ensure_dashboard_widget",{...intent,idempotency_key:key});
    expect(await call(first,"first")).toMatchObject(pending);
    expect(await call(other,"second")).toMatchObject(refused);
    a.views.retrieve.mockImplementation(async({view_id})=>view_id===first.view_id?dashboard(view_id,[one.id]):view_id===otherId?dashboard(view_id):view_id===one.id?one:two);
    expect(await call(first,"first")).toMatchObject({ok:true,data:{action:"existing"}});
    a.views.create.mockImplementationOnce(async()=>{entered.release();await blocked.promise;return two;});
    const inflight=call(other,"second");await entered.promise;
    try{expect(await call(first,"first")).toMatchObject({ok:true,data:{action:"existing"}});}
    finally{blocked.release();await inflight;}
    expect(await inflight).toMatchObject(pending);
    expect(await call(other,"second")).toMatchObject(pending);
    expect(f.parentRows().map(r=>r.state)).toEqual(["VERIFIED","PROVIDER_ACK"]);
    expect(f.inspect(other)).toMatchObject({kind:"observed",receipt:{state:"PROVIDER_ACK",providerId:two.id}});
    expect(a.views.create).toHaveBeenCalledTimes(2);
  });
});
