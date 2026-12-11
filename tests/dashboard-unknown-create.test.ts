import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { initOperations } from "../src/operations/index.js";
import { dispatch } from "../src/dispatch/index.js";
import { APIErrorCode } from "../src/utils/notion-sdk-runtime.js";
import { strictLegacyWidgetFixture } from "./fixtures/strict-legacy-widget.js";

// The legacy direct-write mock cannot exercise the worker-owned gate. Use
// the actual strict wire, SDK HTTP transport, and disposable persistent stores.
const route=vi.hoisted(()=>({current:undefined as ReturnType<typeof import("../src/coordination/protected-mutation-client.js").createProtectedMutationClient>|undefined}));
vi.mock("../src/coordination/protected-mutation-client.js",async original=>{
  const real=await original<typeof import("../src/coordination/protected-mutation-client.js")>();
  return {...real,gatewayProtectedMutationClient:(...args:Parameters<typeof real.gatewayProtectedMutationClient>)=>(route.current??real.gatewayProtectedMutationClient)(...args)};
});
const stub={dataSources:{retrieve:vi.fn()},views:{retrieve:vi.fn(),create:vi.fn()}};
vi.mock("../src/services/notion.js",()=>({getClient:async()=>stub}));
beforeAll(async()=>{await initOperations();});
beforeEach(()=>{stub.dataSources.retrieve.mockReset();stub.views.retrieve.mockReset();stub.views.create.mockReset();});
let active:ReturnType<typeof strictLegacyWidgetFixture>|undefined;
afterEach(()=>{route.current=undefined;active?.dispose();active=undefined;});
type Op="create_view"|"ensure_dashboard_widget";
const uid=()=>randomUUID().replace(/-/g,"");
function fixture(){
  const request={view_id:uid(),data_source_id:uid(),name:"Potential Duplicate",type:"table" as const};
  const widget={id:uid(),name:request.name,type:request.type,data_source_id:request.data_source_id,dashboard_view_id:request.view_id,filter:null};
  let present=false;
  stub.views.retrieve.mockImplementation(async({view_id})=>view_id===request.view_id?
    {id:request.view_id,type:"dashboard",configuration:{rows:present?[{widgets:[{view_id:widget.id}]}]:[]}}:widget);
  active=strictLegacyWidgetFixture([request],stub);
  route.current=active.route;
  return {request,widget,showCreated:()=>{present=true;},inspect:()=>active!.inspect(request),
    invoke:(op:Op,key="original")=>dispatch(op,{...request,idempotency_key:key})};
}
const pending={ok:false,error:{code:"dashboard_widget_verification_pending",send_state:"sent_outcome_unknown",retryable:false}};
const uncertain={ok:false,error:{code:"protected_mutation_outcome_unknown",send_state:"sent_outcome_unknown",retryable:false}};
const refused={ok:false,error:{send_state:"not_sent",retryable:false}};
const errorResponse=(status:number,code:string,message="Synthetic Notion HTTP response")=>new Response(JSON.stringify({object:"error",status,code,message}),{status,headers:{"content-type":"application/json"}});

describe("unknown-outcome Dashboard creation fencing",()=>{
  it("holds after a lost ensure response and blocks raw create_view bypass",async()=>{
    const f=fixture();
    stub.views.create.mockRejectedValueOnce(new Error("transport reset after write"));
    expect(await f.invoke("ensure_dashboard_widget")).toMatchObject(uncertain);
    expect(await f.invoke("ensure_dashboard_widget")).toMatchObject(uncertain);
    expect(await f.invoke("create_view")).toMatchObject(refused);
    expect(stub.views.create).toHaveBeenCalledTimes(1);
    f.showCreated();
    // Supersedes the unsafe direct-write assumption that a same-name
    // candidate proves the effect of an unacknowledged CREATE. It does not.
    expect(await f.invoke("ensure_dashboard_widget")).toMatchObject(uncertain);
    expect(await f.invoke("create_view","explicit-new")).toMatchObject(refused);
    expect(f.inspect()).toMatchObject({kind:"observed",receipt:{state:"AMBIGUOUS",providerId:null}});
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });
  it("holds raw create_view unknown response against both creation routes",async()=>{
    const f=fixture();
    stub.views.create.mockRejectedValueOnce(new Error("ambiguous HTTP timeout"));
    expect(await f.invoke("create_view")).toMatchObject(uncertain);
    expect(await f.invoke("create_view")).toMatchObject(uncertain);
    expect(await f.invoke("ensure_dashboard_widget")).toMatchObject(refused);
    f.showCreated();
    expect(await f.invoke("create_view")).toMatchObject(uncertain);
    expect(await f.invoke("ensure_dashboard_widget","different-key")).toMatchObject(refused);
    expect(f.inspect()).toMatchObject({kind:"observed",receipt:{state:"AMBIGUOUS",providerId:null}});
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });
});
describe("known-ID and definitive rejection reconciliation",()=>{
  it("retains raw create ID while Dashboard membership lags",async()=>{
    const f=fixture();
    stub.views.create.mockResolvedValueOnce(f.widget);
    expect(await f.invoke("create_view")).toMatchObject(pending);
    expect(await f.invoke("ensure_dashboard_widget")).toMatchObject(refused);
    expect(await f.invoke("create_view")).toMatchObject(pending);
    expect(f.inspect()).toMatchObject({kind:"observed",receipt:{state:"PROVIDER_ACK",providerId:f.widget.id}});
    f.showCreated();
    // Recover via the original operation and caller key, then reuse the
    // verified existing widget through ensure with a distinct caller key.
    expect(await f.invoke("create_view")).toMatchObject({ok:true,data:{id:expect.any(String)}});
    expect(await f.invoke("ensure_dashboard_widget","verified-existing")).toMatchObject({ok:true,data:{action:"existing",verified:true,widget:{id:expect.any(String)}}});
    expect(f.inspect()).toMatchObject({kind:"observed",receipt:{state:"VERIFIED",providerId:f.widget.id}});
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });
  it("does not confuse a different visible ID with the raw pending ID",async()=>{
    const f=fixture(),original=uid();
    stub.views.create.mockResolvedValueOnce({...f.widget,id:original});
    expect(await f.invoke("create_view")).toMatchObject(pending);
    f.showCreated();
    expect(await f.invoke("create_view")).toMatchObject(pending);
    expect(await f.invoke("ensure_dashboard_widget","wrong-effect")).toMatchObject(refused);
    expect(f.inspect()).toMatchObject({kind:"observed",receipt:{state:"PROVIDER_ACK",providerId:original}});
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });
  it.each(["create_view","ensure_dashboard_widget"] as const)("does not strand a definitive SDK validation rejection from %s",async op=>{
    const f=fixture();
    stub.views.create.mockResolvedValueOnce(errorResponse(400,APIErrorCode.ValidationError));
    expect(await f.invoke(op)).toMatchObject({ok:false,error:{code:"validation_error",send_state:"response_received",retryable:false}});
    expect(f.inspect()).toMatchObject({kind:"observed",receipt:{state:"NO_WRITE",providerId:null}});
    expect(await f.invoke(op)).toMatchObject(refused);
    stub.views.create.mockResolvedValueOnce(f.widget);
    expect(await f.invoke(op,"explicit-corrected-key")).toMatchObject(pending);
    expect(stub.views.create).toHaveBeenCalledTimes(2);
  });
});
describe("definitive SDK view-creation rejection matrix",()=>{
  it.each([
    ["create_view",401,APIErrorCode.Unauthorized],["ensure_dashboard_widget",401,APIErrorCode.Unauthorized],
    ["create_view",403,APIErrorCode.RestrictedResource],["ensure_dashboard_widget",403,APIErrorCode.RestrictedResource],
    ["create_view",404,APIErrorCode.ObjectNotFound],["ensure_dashboard_widget",404,APIErrorCode.ObjectNotFound],
    ["create_view",429,APIErrorCode.RateLimited],["ensure_dashboard_widget",429,APIErrorCode.RateLimited],
    ["create_view",529,APIErrorCode.ServiceOverload],["ensure_dashboard_widget",529,APIErrorCode.ServiceOverload],
  ] as const)("clears the hold only for definitive %s SDK rejection %i",async(op,status,code)=>{
    const f=fixture();
    stub.views.create.mockResolvedValueOnce(errorResponse(status,code));
    expect(await f.invoke(op)).toMatchObject({ok:false,error:{code,send_state:"response_received",retryable:false}});
    expect(f.inspect()).toMatchObject({kind:"observed",receipt:{state:"NO_WRITE",providerId:null}});
    expect(await f.invoke(op)).toMatchObject(refused);
    stub.views.create.mockResolvedValueOnce(f.widget);
    expect(await f.invoke(op,"explicit-new-key")).toMatchObject(pending);
    expect(stub.views.create).toHaveBeenCalledTimes(2);
  });
});
describe("uncertain SDK and foreign view-creation errors",()=>{
  it.each([
    ["create_view",429,APIErrorCode.ValidationError],["ensure_dashboard_widget",429,APIErrorCode.ValidationError],
    ["create_view",529,APIErrorCode.ValidationError],["ensure_dashboard_widget",529,APIErrorCode.ValidationError],
  ] as const)("retains an unresolved %s hold for mismatched HTTP %i",async(op,status,code)=>{
    const f=fixture();
    stub.views.create.mockResolvedValueOnce(errorResponse(status,code));
    expect(await f.invoke(op)).toMatchObject(uncertain);
    expect(await f.invoke(op)).toMatchObject(uncertain);
    expect(await f.invoke(op,"new-key")).toMatchObject(refused);
    expect(f.inspect()).toMatchObject({kind:"observed",receipt:{state:"AMBIGUOUS",providerId:null}});
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });
  it.each(["create_view","ensure_dashboard_widget"] as const)("does not trust a foreign status-400 object in %s",async op=>{
    const f=fixture();
    stub.views.create.mockRejectedValueOnce({status:400,code:"validation_error"});
    expect(await f.invoke(op)).toMatchObject(uncertain);
    expect(await f.invoke(op)).toMatchObject(uncertain);
    expect(f.inspect()).toMatchObject({kind:"observed",receipt:{state:"AMBIGUOUS",providerId:null}});
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });
});
describe("mismatched genuine SDK rejection pairings fail closed",()=>{
  it.each([
    ["create_view",400,APIErrorCode.Unauthorized],["ensure_dashboard_widget",400,APIErrorCode.Unauthorized],
    ["create_view",401,APIErrorCode.ValidationError],["ensure_dashboard_widget",401,APIErrorCode.ValidationError],
    ["create_view",403,APIErrorCode.ObjectNotFound],["ensure_dashboard_widget",403,APIErrorCode.ObjectNotFound],
    ["create_view",404,APIErrorCode.RateLimited],["ensure_dashboard_widget",404,APIErrorCode.RateLimited],
  ] as const)("preserves unknown result for %s mismatch HTTP %i",async(op,status,code)=>{
    const f=fixture(),sensitive="SECRET_TOKEN_IN_RAW_PROVIDER_BODY";
    stub.views.create.mockResolvedValueOnce(errorResponse(status,code,"provider message containing "+sensitive+" https://internal.invalid"));
    const first=await f.invoke(op);
    expect(first).toMatchObject(uncertain);
    expect(JSON.stringify(first)).not.toContain(sensitive);
    expect(JSON.stringify(first)).not.toContain("internal.invalid");
    expect(await f.invoke(op)).toMatchObject(uncertain);
    expect(await f.invoke(op,"new-key")).toMatchObject(refused);
    expect(f.inspect()).toMatchObject({kind:"observed",receipt:{state:"AMBIGUOUS",providerId:null}});
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });
});
