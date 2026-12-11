import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initOperations } from "../src/operations/index.js";
import { dispatch } from "../src/dispatch/index.js";
import { strictLegacyWidgetFixture } from "./fixtures/strict-legacy-widget.js";

// The incumbent JSON journal is a frozen historical fence in PR39. The
// worker's two live durable checkpoints are the child widget receipt and
// unified parent admission. Test the corresponding fault boundaries directly,
// not the removed gateway JSON writer, and assert the historical bytes survive.
const route=vi.hoisted(()=>({current:undefined as ReturnType<typeof import("../src/coordination/protected-mutation-client.js").createProtectedMutationClient>|undefined}));
vi.mock("../src/coordination/protected-mutation-client.js",async original=>{
  const real=await original<typeof import("../src/coordination/protected-mutation-client.js")>();
  return {...real,gatewayProtectedMutationClient:(...args:Parameters<typeof real.gatewayProtectedMutationClient>)=>(route.current??real.gatewayProtectedMutationClient)(...args)};
});
type Mode="verified"|"child_error"|"parent_timeout"|"wrong_parent"|"wrong_filter";
type Op="create_view"|"ensure_dashboard_widget";
const uid=()=>randomUUID().replace(/-/g,"");
const api={views:{retrieve:vi.fn(),create:vi.fn()},dataSources:{retrieve:vi.fn()}};
vi.mock("../src/services/notion.js",()=>({getClient:async()=>api}));
let f:ReturnType<typeof strictLegacyWidgetFixture>|undefined;
let request:{view_id:string;data_source_id:string;name:string;type:"table"},providerId:string,mode:Mode,created:boolean;
beforeAll(async()=>{await initOperations();});
beforeEach(()=>{
  request={view_id:uid(),data_source_id:uid(),name:"Verification QA",type:"table"};
  providerId=uid();mode="verified";created=false;
  api.dataSources.retrieve.mockReset();
  api.views.retrieve.mockReset().mockImplementation(async({view_id})=>{
    if(view_id===request.view_id){
      if(created&&mode==="parent_timeout")throw Error("synthetic provider timeout");
      return {id:request.view_id,type:"dashboard",object:"view",configuration:{rows:created&&mode!=="wrong_parent"?[{widgets:[{view_id:providerId}]}]:[]}};
    }
    if(view_id===providerId){
      if(mode==="child_error")throw Error("synthetic native child read failure");
      return {id:providerId,name:request.name,type:request.type,data_source_id:request.data_source_id,dashboard_view_id:request.view_id,filter:mode==="wrong_filter"?{property:"Status",status:{equals:"Drift"}}:null};
    }
    throw Error("unexpected native view ID");
  });
  api.views.create.mockReset().mockImplementation(async()=>{created=true;return {id:providerId,name:request.name,type:request.type,data_source_id:request.data_source_id,dashboard_view_id:request.view_id,filter:null};});
  f=strictLegacyWidgetFixture([request],api);route.current=f.route;
});
afterEach(()=>{
  route.current=undefined;
  try{if(f)expect(createHash("sha256").update(readFileSync(f.legacyPath)).digest("hex")).toBe(f.legacyHash);}
  finally{vi.restoreAllMocks();f?.dispose();f=undefined;}
});
const invoke=(op:Op,key:string)=>dispatch(op,{...request,idempotency_key:key});
const child=(state:string,id:string|null)=>expect(f!.inspect(request)).toMatchObject({kind:"observed",receipt:{state,providerId:id}});
const parent=(operation:Op,state:string,id:string|null)=>expect(f!.parentRows()).toEqual([{state,operation,effect_id:id}]);
const pending={ok:false,error:{code:"dashboard_widget_verification_pending",send_state:"sent_outcome_unknown",retryable:false}};
const coordination={ok:false,error:{code:"dashboard_widget_coordination_hold",send_state:"sent_outcome_unknown",retryable:false}};
const checkpoint={ok:false,error:{code:"dashboard_widget_checkpoint_pending",send_state:"sent_outcome_unknown",retryable:false}};

describe.each(["create_view","ensure_dashboard_widget"] as const)("real guarded dual-ledger native verification: %s",operation=>{
  it("only emits success after native VERIFIED and durable parent response verification",async()=>{
    expect(await invoke(operation,"fully-verified")).toMatchObject({ok:true});
    expect(api.views.create).toHaveBeenCalledTimes(1);
    child("VERIFIED",providerId);parent(operation,"VERIFIED",providerId);
  });
  it.each(["child_error","parent_timeout","wrong_parent","wrong_filter"] as const)("keeps %s in PROVIDER_ACK, never returns success and never reissues CREATE",async failure=>{
    mode=failure;
    const key="native-verification-"+failure;
    expect(await invoke(operation,key)).toMatchObject(pending);
    child("PROVIDER_ACK",providerId);parent(operation,"PROVIDER_ACK",providerId);
    expect(await invoke(operation,key)).toMatchObject(failure==="wrong_filter"?{ok:false,error:{code:"dashboard_widget_conflict",send_state:"sent_outcome_unknown"}}:pending);
    expect(await invoke(operation,"another-key")).toMatchObject({ok:false,error:{send_state:"not_sent"}});
    child("PROVIDER_ACK",providerId);parent(operation,"PROVIDER_ACK",providerId);
    expect(api.views.create).toHaveBeenCalledTimes(1);
    mode="verified";
    expect(await invoke(operation,key)).toMatchObject({ok:true});
    child("VERIFIED",providerId);parent(operation,"VERIFIED",providerId);
    expect(api.views.create).toHaveBeenCalledTimes(1);
  });
  it("marks incomplete verification after SQLite markVerified persistence failure",async()=>{
    const spy=vi.spyOn(f!.ledger,"markVerified").mockReturnValue({kind:"refused",reason:"backend_unavailable"});
    expect(await invoke(operation,"mark-failure")).toMatchObject(coordination);
    expect(spy).toHaveBeenCalledTimes(1);
    child("PROVIDER_ACK",providerId);parent(operation,"PROVIDER_ACK",providerId);
    expect(api.views.create).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    expect(await invoke(operation,"mark-failure")).toMatchObject({ok:true});
    child("VERIFIED",providerId);parent(operation,"VERIFIED",providerId);
    expect(api.views.create).toHaveBeenCalledTimes(1);
  });
  it("holds a lost SQLite ACK without fabricating final parent verification",async()=>{
    vi.spyOn(f!.ledger,"recordProviderSuccess").mockReturnValue({kind:"refused",reason:"backend_unavailable"});
    expect(await invoke(operation,"ack-failure")).toMatchObject(coordination);
    child("CALL_STARTED",null);parent(operation,"ACTIVE",null);
    expect(await invoke(operation,"ack-failure")).toMatchObject({ok:false,error:{send_state:"sent_outcome_unknown"}});
    expect(await invoke(operation,"new-key")).toMatchObject({ok:false,error:{send_state:"not_sent"}});
    child("CALL_STARTED",null);parent(operation,"ACTIVE",null);
    expect(api.views.create).toHaveBeenCalledTimes(1);
  });
});
describe.each(["create_view","ensure_dashboard_widget"] as const)("durable provider UUID survives parent acknowledgment failures: %s",operation=>{
  it("fails parent provider-ack checkpoint after native UUID without losing SQLite ACK or replay",async()=>{
    const firstAck=vi.spyOn(f!.gate,"acknowledgeWidget").mockReturnValue(false);
    const recovery=vi.spyOn(f!.gate,"acknowledgeRecoveredWidget").mockReturnValue(false);
    const key="parent-ack-error";
    expect(await invoke(operation,key)).toMatchObject(checkpoint);
    child("PROVIDER_ACK",providerId);parent(operation,"ACTIVE",null);
    expect(await invoke(operation,key)).toMatchObject(checkpoint);
    expect(await invoke(operation,"new-durable-key")).toMatchObject({ok:false,error:{send_state:"not_sent"}});
    child("PROVIDER_ACK",providerId);parent(operation,"ACTIVE",null);
    expect(api.views.create).toHaveBeenCalledTimes(1);
    firstAck.mockRestore();recovery.mockRestore();
    expect(await invoke(operation,key)).toMatchObject({ok:true});
    child("VERIFIED",providerId);parent(operation,"VERIFIED",providerId);
    expect(api.views.create).toHaveBeenCalledTimes(1);
  });
  it("holds final parent settle failure after real SQLite VERIFIED with known UUID and no replay",async()=>{
    const settle=vi.spyOn(f!.gate,"settleWidget").mockReturnValue(false);
    const recovery=vi.spyOn(f!.gate,"settleAcknowledgedWidget").mockReturnValue(false);
    const key="parent-final-settle";
    expect(await invoke(operation,key)).toMatchObject(pending);
    child("VERIFIED",providerId);parent(operation,"PROVIDER_ACK",providerId);
    expect(await invoke(operation,key)).toMatchObject(pending);
    expect(await invoke(operation,"new-key-after-final-settle")).toMatchObject({ok:false,error:{send_state:"not_sent"}});
    child("VERIFIED",providerId);parent(operation,"PROVIDER_ACK",providerId);
    expect(api.views.create).toHaveBeenCalledTimes(1);
    settle.mockRestore();recovery.mockRestore();
    expect(await invoke(operation,key)).toMatchObject({ok:true});
    child("VERIFIED",providerId);parent(operation,"VERIFIED",providerId);
    expect(api.views.create).toHaveBeenCalledTimes(1);
  });
});
