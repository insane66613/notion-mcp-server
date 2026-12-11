import { beforeAll,afterEach,describe,it,expect,vi } from "vitest";
import { initOperations } from "../src/operations/index.js";
import { dispatch } from "../src/dispatch/index.js";
import { strictLegacyWidgetFixture } from "./fixtures/strict-legacy-widget.js";
import { strictLegacyCompositeFixture } from "./fixtures/strict-legacy-composite.js";
const workerRoute=vi.hoisted(()=>({current:undefined as ReturnType<typeof import("../src/coordination/protected-mutation-client.js").createProtectedMutationClient>|undefined}));
vi.mock("../src/coordination/protected-mutation-client.js",async original=>{
  const real=await original<typeof import("../src/coordination/protected-mutation-client.js")>();
  return {...real,gatewayProtectedMutationClient:(...args:Parameters<typeof real.gatewayProtectedMutationClient>)=>(workerRoute.current??real.gatewayProtectedMutationClient)(...args)};
});
let workerFixture:{dispose:()=>void}|undefined;
function bindWorker<T extends {route:NonNullable<typeof workerRoute.current>;dispose:()=>void}>(f:T):T{workerFixture?.dispose();workerFixture=f;workerRoute.current=f.route;return f;}
afterEach(()=>{workerRoute.current=undefined;workerFixture?.dispose();workerFixture=undefined;});

const PAGE="3ab5030f-c6e5-801e-b170-cd93167dd607",BLOCK="b18bd0fd-236e-49cc-8a7f-2cc9b2d712dd";
const manifest={dashboard_id:"phase-r45",title:"R45",target_page_id:PAGE,native_views:[],visuals:[{component_id:"r45-visual",component_type:"kpi_card",version:"1.0.0",props:{cards:[{label:"Test",value:5}]}}]};
const payload={manifest,dry_run:false};
beforeAll(async()=>{await initOperations()});
afterEach(()=>vi.unstubAllEnvs());
function fixture(fail?:"update"|"malformed"){vi.stubEnv("NOTION_ALLOW_HTML_EMBEDS","true");const f=bindWorker(strictLegacyCompositeFixture("reconcile_dashboard",payload,{existing:{component:"r45-visual",id:BLOCK},fail}));vi.stubEnv("NOTION_MCP_IDEMPOTENCY_STATE_PATH",f.legacyPath);return f;}
describe("R45 visual update durable phase checkpoint",()=>{
  it("fsyncs STARTED then response_verified for a native matching block update",async()=>{
    const f=fixture(),result=await dispatch("reconcile_dashboard",{...payload,idempotency_key:"R45-phase-ok"});
    expect(result).toMatchObject({ok:true,idempotency_receipt:{durable:true}});
    expect(f.writes).toEqual(["create","send","update"]);const row=f.compositeRows()[0];
    expect(row).toMatchObject({state:"VERIFIED",phase_index:3,phase_count:3});
    expect(JSON.parse(String(row.effects))).toEqual([{phase:"upload_create",id:[...f.uploads.keys()][0]},{phase:"upload_send",id:[...f.uploads.keys()][0]},{phase:"embed_update",id:BLOCK.replace(/-/g,"")}]);
    expect(f.parentRows()[0]).toMatchObject({state:"VERIFIED",effect_id:row.receipt_id});
  });
  it("preserves a started phase when the native block update acknowledgment is lost",async()=>{
    const f=fixture("update"),first=await dispatch("reconcile_dashboard",{...payload,idempotency_key:"R45-phase-lost"});
    expect(first).toMatchObject({ok:false,error:{code:"dashboard_reconciliation_indeterminate",send_state:"sent_outcome_unknown"},idempotency_receipt:{decision:"indeterminate",durable:false}});
    expect(f.compositeRows()[0]).toMatchObject({state:"AMBIGUOUS",phase_index:2,phase_count:3,receipt_id:(first as any).idempotency_receipt.receipt_id});
    expect(JSON.parse(String(f.compositeRows()[0].effects))).toEqual([{phase:"upload_create",id:[...f.uploads.keys()][0]},{phase:"upload_send",id:[...f.uploads.keys()][0]}]);
    expect((first as any).error.details.effects[2]).toMatchObject({phase:"embed_update",status:"indeterminate"});
    expect(await dispatch("reconcile_dashboard",{...payload,idempotency_key:"R45-phase-lost"})).toMatchObject({ok:false,error:{send_state:"sent_outcome_unknown"}});
    expect(f.writes).toEqual(["create","send","update"]);
  });
  it("refuses malformed successful provider identity without marking phase settled",async()=>{
    const f=fixture("malformed"),result=await dispatch("reconcile_dashboard",{...payload,idempotency_key:"R45-phase-malformed"});
    expect(result).toMatchObject({ok:false,error:{code:"dashboard_reconciliation_indeterminate",send_state:"sent_outcome_unknown"}});
    expect(f.compositeRows()[0]).toMatchObject({state:"AMBIGUOUS",phase_index:2});
    expect(f.parentRows()[0]).toMatchObject({state:"ACTIVE"});expect(f.writes).toEqual(["create","send","update"]);
  });
});
