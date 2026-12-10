import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardWidgetReceipts } from "../src/coordination/dashboard-widget-receipts.js";
import { initOperations } from "../src/operations/index.js";
import { dispatch } from "../src/dispatch/index.js";

const fixture = vi.hoisted(() => ({ ledger: undefined as DashboardWidgetReceipts | undefined }));
vi.mock("../src/coordination/widget-runtime-attestation.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../src/coordination/widget-runtime-attestation.js")>()),
  getProtectedDashboardWidgetLedger: () => fixture.ledger,
}));

const workspace = randomUUID(), principal = randomUUID();
const authenticatedBot = {
  object: "user", type: "bot", id: principal, bot: { workspace_id: workspace },
};
let fixtureDirectory = "";
// Deterministic synthetic UUIDs preserve readable fixture labels and satisfy
// the exact v1 receipt protocol's provider-ID validation.
function fixtureUuid(label: string): string {
  const hash = createHash("sha256").update("test-widget-id:" + label).digest("hex");
  return [hash.slice(0, 8), hash.slice(8, 12), "4" + hash.slice(13, 16),
    "8" + hash.slice(17, 20), hash.slice(20, 32)].join("-");
}

const stub = {
  users: { me: vi.fn() },
  dataSources: { retrieve: vi.fn() },
  databases: { retrieve: vi.fn() },
  views: {
    retrieve: vi.fn(),
    create: vi.fn(),
    list: vi.fn(),
    delete: vi.fn(),
  },
};

let activeClient = { ...stub };
vi.mock("../src/services/notion.js", () => ({
  getClient: async () => activeClient,
  // Retry behavior is covered with the real paced SDK in retry-http.test.ts.
  withSingleAttemptNotionWrite: async <T>(create: () => Promise<T>) => create(),
}));

beforeAll(async () => {
  await initOperations();
});

beforeEach(() => {
  activeClient = { ...stub };
  for (const group of Object.values(stub)) {
    for (const fn of Object.values(group)) fn.mockReset();
  }
  stub.users.me.mockResolvedValue(authenticatedBot);
  fixtureDirectory = realpathSync.native(mkdtempSync(path.join(tmpdir(), "widget-integr-")));
  const result = DashboardWidgetReceipts.open({
    databasePath: path.join(fixtureDirectory, "receipts.sqlite"),
    mode: "initialize",
    verifyLocalPath: file => path.dirname(file) === fixtureDirectory,
    verifyScope: scope => scope.workspaceId === workspace.replace(/-/g, "") &&
      scope.principalId === principal.replace(/-/g, ""),
  });
  if (result.kind !== "opened") throw Error("synthetic protected receipt fixture unavailable");
  fixture.ledger = result.ledger;
});

afterEach(() => {
  fixture.ledger?.close();
  fixture.ledger = undefined;
  rmSync(fixtureDirectory, { recursive: true, force: true });
});


import { strictLegacyWidgetFixture } from "./fixtures/strict-legacy-widget.js";
import type { WidgetIntent } from "../src/protected-mutation-service/protocol.js";
const workerRoute = vi.hoisted(() => ({current:undefined as ReturnType<typeof import("../src/coordination/protected-mutation-client.js").createProtectedMutationClient>|undefined}));
vi.mock("../src/coordination/protected-mutation-client.js",async original=>{
  const real=await original<typeof import("../src/coordination/protected-mutation-client.js")>();
  return {...real,gatewayProtectedMutationClient:(...args:Parameters<typeof real.gatewayProtectedMutationClient>)=>(workerRoute.current??real.gatewayProtectedMutationClient)(...args)};
});
const bare=(s:string)=>fixtureUuid(s).replace(/-/g,"");
const fw={view_id:bare("dash-1"),data_source_id:bare("source-1"),name:"Open Items",type:"table" as const};
const child=bare("worker-child"),other=bare("other-child");
const filterStatus={property:"Status",status:{equals:"Open"}};
const filterSelect={property:"Status",select:{equals:"Open"}};
const fwDashboard=(rows:string[][]=[])=>({object:"view",id:fw.view_id,type:"dashboard",configuration:{type:"dashboard",rows:rows.map(ids=>({widgets:ids.map(view_id=>({view_id}))}))}});
const saved=(id:string,changes:Record<string,unknown>={})=>({id,name:fw.name,type:fw.type,data_source_id:fw.data_source_id,dashboard_view_id:fw.view_id,filter:null,...changes});
const rowIds=(count:number,row=0)=>Array.from({length:count},(_,i)=>bare("member-"+row+"-"+i));
let boundWorker:ReturnType<typeof strictLegacyWidgetFixture>|undefined;
function bindWorker(approved:readonly WidgetIntent[]){
  if(boundWorker)throw Error("worker already bound");
  boundWorker=strictLegacyWidgetFixture(approved,stub);
  workerRoute.current=boundWorker.route;
}
afterEach(()=>{workerRoute.current=undefined;boundWorker?.dispose();boundWorker=undefined;});

const dashboard = (counts: number[] = []) => ({
  object: "view",
  id: fixtureUuid("dash-1"),
  type: "dashboard",
  configuration: {
    type: "dashboard",
    rows: counts.map((n) => ({
      widgets: Array.from({ length: n }, (_, i) => ({ view_id: "w-" + i })),
    })),
  },
});

const widget = {
  view_id: fixtureUuid("dash-1"),
  data_source_id: fixtureUuid("source-1"),
  name: "Open Items",
  type: "table",
};

describe("create_view Dashboard widgets", () => {
  it("creates a widget using view_id and placement, not database_id", async () => {
    const intent={...fw,placement:{type:"existing_row",row_index:0} as const,filter:filterStatus};
    bindWorker([intent]);
    stub.dataSources.retrieve.mockResolvedValue({id:fw.data_source_id,properties:{Status:{id:"status",type:"status"}}});
    let committed=false;
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===fw.view_id?
      fwDashboard([committed?[other,child]:[other]]):view_id===other?saved(other,{name:"Other widget"}):saved(child,{filter:filterStatus}));
    stub.views.create.mockImplementation(async()=>{committed=true;return saved(child,{filter:filterStatus});});
    const result=await dispatch("create_view",{...fw,placement:intent.placement,where:{Status:"Open"},idempotency_key:"fork-placement"});
    expect(result.ok).toBe(true);
    expect(result).toMatchObject({data:{id:fixtureUuid("worker-child"),dashboard_view_id:fw.view_id}});
    expect(stub.views.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({view_id:fw.view_id,data_source_id:fw.data_source_id,placement:intent.placement}));
    expect(stub.views.create.mock.calls[0][0]).not.toHaveProperty("database_id");
    expect(boundWorker!.inspect(intent)).toMatchObject({kind:"observed",receipt:{state:"VERIFIED",providerId:child}});
  });

  it("rejects ambiguous, invalid, or unsafe targets before creation", async () => {
    const bad = [
      { ...widget, database_id: "db-1" },
      { view_id: fixtureUuid("dash-1"), name: "X", type: "table" },
      { ...widget, type: "dashboard" },
      { data_source_id: fixtureUuid("source-1"), name: "X", type: "table", placement: { type: "new_row" } },
    ];
    for (const params of bad) {
      const res = await dispatch("create_view", params);
      expect(res.ok).toBe(false);
    }
    expect(stub.views.create).not.toHaveBeenCalled();
    expect(stub.views.retrieve).not.toHaveBeenCalled();
  });

  it("rejects a non-Dashboard target", async () => {
    bindWorker([fw]);
    stub.views.retrieve.mockResolvedValue({object:"view",id:fw.view_id,type:"table"});
    const result=await dispatch("create_view",{...fw,idempotency_key:"fork-not-dashboard"});
    expect(result).toMatchObject({ok:false,error:{code:"not_dashboard",send_state:"not_sent"}});
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("fails closed if the Dashboard layout cannot be inspected", async () => {
    bindWorker([fw]);
    stub.views.retrieve.mockResolvedValue({object:"view",id:fw.view_id,type:"dashboard"});
    const result=await dispatch("create_view",{...fw,idempotency_key:"fork-no-layout"});
    expect(result).toMatchObject({ok:false,error:{code:"dashboard_layout_unavailable",send_state:"not_sent"}});
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("checks row indices and the four-widget row limit", async () => {
    stub.views.retrieve.mockResolvedValue(dashboard([4, 1]));
    let result = await dispatch("create_view", {
      ...widget, placement: { type: "existing_row", row_index: 0 },
    });
    expect(result).toMatchObject({ ok: false, error: { code: "dashboard_row_full" } });
    result = await dispatch("create_view", {
      ...widget, placement: { type: "existing_row", row_index: 2 },
    });
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_dashboard_row" } });
    result = await dispatch("create_view", {
      ...widget, placement: { type: "new_row", row_index: 3 },
    });
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_dashboard_row" } });
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("checks the 12-widget Dashboard limit", async () => {
    bindWorker([fw]);
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===fw.view_id?
      fwDashboard([rowIds(4,0),rowIds(4,1),rowIds(4,2)]):saved(view_id,{name:"Existing "+view_id}));
    const result=await dispatch("create_view",{...fw,idempotency_key:"fork-full"});
    expect(result).toMatchObject({ok:false,error:{code:"dashboard_full",send_state:"not_sent"}});
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("allows a new row when the Dashboard has capacity", async () => {
    const intent={...fw,type:"list" as const,placement:{type:"new_row",row_index:1} as const};
    bindWorker([intent]);
    const row=rowIds(4);let committed=false;
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===fw.view_id?
      fwDashboard(committed?[row,[child]]:[row]):view_id===child?saved(child,{type:"list"}):saved(view_id,{name:"Existing "+view_id}));
    stub.views.create.mockImplementation(async()=>{committed=true;return saved(child,{type:"list"});});
    const result=await dispatch("create_view",{...intent,idempotency_key:"fork-new-row"});
    expect(result.ok).toBe(true);
    expect(stub.views.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({placement:intent.placement}));
    expect(boundWorker!.inspect(intent)).toMatchObject({kind:"observed",receipt:{state:"VERIFIED",providerId:child}});
  });
});

describe("ensure_dashboard_widget", () => {
  const request = { ...widget, dry_run: false };

  it("reuses an exact widget without creating a duplicate", async () => {
    bindWorker([fw]);
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===fw.view_id?fwDashboard([[child]]):saved(child));
    const result=await dispatch("ensure_dashboard_widget",{...fw,dry_run:false,idempotency_key:"fork-existing"});
    expect(result).toMatchObject({ok:true,data:{action:"existing",verified:true,widget:{id:fixtureUuid("worker-child")}}});
    expect(stub.views.create).not.toHaveBeenCalled();
    expect(boundWorker!.inspect(fw)).toMatchObject({kind:"observed",receipt:{state:"VERIFIED",providerId:child}});
  });

  it("equates requested property names with saved encoded property IDs", async () => {
    const intent={...fw,filter:filterSelect};
    bindWorker([intent]);
    stub.dataSources.retrieve.mockResolvedValue({id:fw.data_source_id,properties:{Status:{id:"%3DV%5BM",type:"select"}}});
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===fw.view_id?
      fwDashboard([[child]]):saved(child,{filter:{property:"=V[M",select:{equals:"Open"}}}));
    const result=await dispatch("ensure_dashboard_widget",{...intent,dry_run:false,idempotency_key:"fork-alias"});
    expect(result).toMatchObject({ok:true,data:{action:"existing",widget:{id:fixtureUuid("worker-child")}}});
    expect(stub.dataSources.retrieve).toHaveBeenCalledWith({data_source_id:fw.data_source_id});
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("matches saved quick-filter property IDs to requested names", async () => {
    const intent={...fw,quick_filters:{Status:{select:{equals:"Open"}}}};
    bindWorker([intent]);
    stub.dataSources.retrieve.mockResolvedValue({id:fw.data_source_id,properties:{Status:{id:"%3DV%5BM",type:"select"}}});
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===fw.view_id?
      fwDashboard([[child]]):saved(child,{quick_filters:{"=V[M":{select:{equals:"Open"}}}}));
    const result=await dispatch("ensure_dashboard_widget",{...intent,dry_run:false,idempotency_key:"fork-quick-alias"});
    expect(result).toMatchObject({ok:true,data:{action:"existing"}});
    // Two independent native witnesses are required before durable adoption.
    expect(stub.dataSources.retrieve).toHaveBeenCalledTimes(2);
    expect(stub.dataSources.retrieve.mock.calls).toEqual([[{data_source_id:fw.data_source_id}],[{data_source_id:fw.data_source_id}]]);
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("rejects null quick-filter conditions for widget creation", async () => {
    const result = await dispatch("ensure_dashboard_widget", {
      ...request, quick_filters: { Status: null }, dry_run: true,
    });
    expect(result).toMatchObject({ ok: false });
    expect(stub.views.create).not.toHaveBeenCalled();
    expect(stub.views.retrieve).not.toHaveBeenCalled();
  });

  it("holds a same-name widget with mismatched quick filters", async () => {
    const intent={...fw,quick_filters:{Status:{select:{equals:"Open"}}}};
    bindWorker([intent]);
    stub.dataSources.retrieve.mockResolvedValue({id:fw.data_source_id,properties:{Status:{id:"status",type:"select"}}});
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===fw.view_id?
      fwDashboard([[child]]):saved(child,{quick_filters:{status:{select:{equals:"Closed"}}}}));
    const result=await dispatch("ensure_dashboard_widget",{...intent,dry_run:false,idempotency_key:"fork-quick-drift"});
    expect(result).toMatchObject({ok:false,error:{code:"dashboard_widget_conflict",send_state:"not_sent"}});
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("holds a same-name widget with mismatched source", async () => {
    bindWorker([fw]);
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===fw.view_id?
      fwDashboard([[child]]):saved(child,{data_source_id:bare("other-source")}));
    const result=await dispatch("ensure_dashboard_widget",{...fw,dry_run:false,idempotency_key:"fork-source-drift"});
    expect(result).toMatchObject({ok:false,error:{code:"dashboard_widget_conflict",send_state:"not_sent"}});
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("holds a same-name widget with a different saved filter", async () => {
    const intent={...fw,filter:filterSelect};
    bindWorker([intent]);
    stub.dataSources.retrieve.mockResolvedValue({id:fw.data_source_id,properties:{Status:{id:"%3DV%5BM",type:"select"}}});
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===fw.view_id?
      fwDashboard([[child]]):saved(child,{filter:{property:"=V[M",select:{equals:"Closed"}}}));
    const result=await dispatch("ensure_dashboard_widget",{...intent,dry_run:false,idempotency_key:"fork-filter-drift"});
    expect(result).toMatchObject({ok:false,error:{code:"dashboard_widget_conflict",send_state:"not_sent"}});
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("supports dry-run without writing a widget", async () => {
    stub.views.retrieve.mockResolvedValue(dashboard([1]));
    const result = await dispatch("ensure_dashboard_widget", {
      ...request, dry_run: true,
    });
    expect(result).toMatchObject({
      ok: true, data: { action: "would_create", dashboard_view_id: fixtureUuid("dash-1") },
    });
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("creates once and verifies Dashboard membership", async () => {
    bindWorker([fw]);let committed=false;
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===fw.view_id?
      fwDashboard(committed?[[child]]:[]):saved(child));
    stub.views.create.mockImplementation(async()=>{committed=true;return saved(child);});
    const result=await dispatch("ensure_dashboard_widget",{...fw,dry_run:false,idempotency_key:"fork-create"});
    expect(result).toMatchObject({ok:true,data:{action:"created",verified:true}});
    expect(stub.views.create).toHaveBeenCalledTimes(1);
    expect(boundWorker!.inspect(fw)).toMatchObject({kind:"observed",receipt:{state:"VERIFIED",providerId:child}});
  });

  it("holds a created ID when native membership readback is unavailable, without replay", async () => {
    bindWorker([fw]);
    stub.views.retrieve.mockResolvedValueOnce(fwDashboard()).mockRejectedValue(new Error("temporarily unavailable"));
    stub.views.create.mockResolvedValue(saved(child));
    const input={...fw,dry_run:false,idempotency_key:"fork-pending"};
    const result=await dispatch("ensure_dashboard_widget",input);
    expect(result).toMatchObject({ok:false,error:{code:"dashboard_widget_verification_pending"}});
    expect(stub.views.create).toHaveBeenCalledTimes(1);
    const retry=await dispatch("ensure_dashboard_widget",input);
    expect(retry.ok).toBe(false);
    expect(stub.views.create).toHaveBeenCalledTimes(1);
    expect(boundWorker!.inspect(fw)).toMatchObject({kind:"observed",receipt:{state:"PROVIDER_ACK",providerId:child}});
  });
});
