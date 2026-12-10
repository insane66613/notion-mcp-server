import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initOperations } from "../src/operations/index.js";
import { dispatch } from "../src/dispatch/index.js";
// Test-only injection: exercise legacy queue/readback logic with a synthetic
// admitted widget gate. Production guard and missing-approval tests stay real.
vi.mock("../src/coordination/widget-runtime-attestation.js", async () => {
  const testGate = await import("./fixtures/mock-approved-widget-guard.js");
  return {
    guardedDashboardWidgetCreate: testGate.fakeAuthorizedWidgetCreate,
    getProtectedDashboardWidgetLedger: testGate.fakeOperatorLedger,
  };
});



import { strictLegacyWidgetFixture } from "./fixtures/strict-legacy-widget.js";
import type { WidgetIntent } from "../src/protected-mutation-service/protocol.js";
const workerRoute = vi.hoisted(() => ({ current: undefined as ReturnType<typeof import("../src/coordination/protected-mutation-client.js").createProtectedMutationClient> | undefined }));
vi.mock("../src/coordination/protected-mutation-client.js", async original => {
  const real = await original<typeof import("../src/coordination/protected-mutation-client.js")>();
  return {...real,gatewayProtectedMutationClient:(...args:Parameters<typeof real.gatewayProtectedMutationClient>)=>
    (workerRoute.current??real.gatewayProtectedMutationClient)(...args)};
});
const workerWidget={view_id:"11111111111141118111111111111111",data_source_id:"22222222222242228222222222222222",name:"Open Items",type:"table" as const};
const workerChild="33333333333343338333333333333333";
const statusFilter={property:"Status",status:{equals:"Open"}};
const workerDashboard=()=>({id:workerWidget.view_id,type:"dashboard",configuration:{rows:[]}});

const workerChildDashed="33333333-3333-4333-8333-333333333333",workerOther="44444444444444448444444444444444";
const workerRows=(rows:string[][])=>({...workerDashboard(),configuration:{rows:rows.map(ids=>({widgets:ids.map(view_id=>({view_id}))}))}});
const workerSaved=(id:string,changes:Record<string,unknown>={})=>({id,name:workerWidget.name,type:workerWidget.type,data_source_id:workerWidget.data_source_id,dashboard_view_id:workerWidget.view_id,filter:null,...changes});
const workerRowIds=(count:number,row=0)=>Array.from({length:count},(_,i)=>"555555555555455585555555555555"+(row*4+i).toString(16).padStart(2,"0"));

let boundWorker:ReturnType<typeof strictLegacyWidgetFixture>|undefined;
function bindWorker(approved:readonly WidgetIntent[]) {
  if(boundWorker)throw Error("worker already bound");
  boundWorker=strictLegacyWidgetFixture(approved,stub);
  workerRoute.current=boundWorker.route;
}
afterEach(()=>{workerRoute.current=undefined;boundWorker?.dispose();boundWorker=undefined;});

const stub = {
  dataSources: { retrieve: vi.fn() },
  databases: { retrieve: vi.fn() },
  views: {
    retrieve: vi.fn(),
    create: vi.fn(),
    list: vi.fn(),
    delete: vi.fn(),
  },
};

// Each test represents a new client lifetime. Production holds remain scoped
// to a real client/authorization, not shared across unrelated fixtures.
let activeClient = { ...stub };
vi.mock("../src/services/notion.js", () => ({ getClient: async () => activeClient }));

beforeAll(async () => {
  await initOperations();
});

beforeEach(() => {
  activeClient = { ...stub };
  for (const group of Object.values(stub)) {
    for (const fn of Object.values(group)) fn.mockReset();
  }
});

const dashboard = (counts: number[] = []) => ({
  object: "view",
  id: "dash-1",
  type: "dashboard",
  configuration: {
    type: "dashboard",
    rows: counts.map((n) => ({
      widgets: Array.from({ length: n }, (_, i) => ({ view_id: "w-" + i })),
    })),
  },
});

const widget = {
  view_id: "dash-1",
  data_source_id: "source-1",
  name: "Open Items",
  type: "table",
};

describe("create_view Dashboard widgets", () => {
  it("creates a widget using view_id and placement, not database_id", async () => {
    const intent={...workerWidget,placement:{type:"existing_row",row_index:0} as const,filter:statusFilter};
    bindWorker([intent]);
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===workerWidget.view_id?workerRows([[workerOther]]):view_id===workerOther?workerSaved(workerOther,{name:"Other widget"}):workerSaved(workerChild,{filter:statusFilter}));
    stub.dataSources.retrieve.mockResolvedValue({id:workerWidget.data_source_id,properties:{Status:{id:"status-id",type:"status"}}});
    stub.views.create.mockResolvedValue(workerSaved(workerChild,{filter:statusFilter}));
    const result=await dispatch("create_view",{...workerWidget,placement:intent.placement,where:{Status:"Open"},idempotency_key:"legacy-placement"});
    // A provider ACK alone cannot prove membership.
    expect(result).toMatchObject({ok:false,error:{code:"dashboard_widget_verification_pending"}});
    expect(stub.views.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({view_id:workerWidget.view_id,data_source_id:workerWidget.data_source_id,placement:intent.placement,filter:statusFilter}));
    expect(stub.views.create.mock.calls[0][0]).not.toHaveProperty("database_id");
    expect(stub.dataSources.retrieve).toHaveBeenCalledTimes(3);
    expect(stub.dataSources.retrieve.mock.calls).toEqual(Array.from({length:3},()=>[{data_source_id:workerWidget.data_source_id}]));
    expect(boundWorker!.inspect(intent)).toMatchObject({kind:"observed",receipt:{state:"PROVIDER_ACK",providerId:workerChild}});
  });

  it("rejects ambiguous, invalid, or unsafe targets before creation", async () => {
    const bad = [
      { ...widget, database_id: "db-1" },
      { view_id: "dash-1", name: "X", type: "table" },
      { ...widget, type: "dashboard" },
      { data_source_id: "source-1", name: "X", type: "table", placement: { type: "new_row" } },
    ];
    for (const params of bad) {
      const res = await dispatch("create_view", params);
      expect(res.ok).toBe(false);
    }
    expect(stub.views.create).not.toHaveBeenCalled();
    expect(stub.views.retrieve).not.toHaveBeenCalled();
  });

  it("rejects a non-Dashboard target", async () => {
    bindWorker([workerWidget]);
    stub.views.retrieve.mockResolvedValue({object:"view",id:workerWidget.view_id,type:"table"});
    const result=await dispatch("create_view",{...workerWidget,idempotency_key:"legacy-not-dashboard"});
    expect(result).toMatchObject({ok:false,error:{code:"not_dashboard",send_state:"not_sent"}});
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("fails closed if the Dashboard layout cannot be inspected", async () => {
    bindWorker([workerWidget]);
    stub.views.retrieve.mockResolvedValue({object:"view",id:workerWidget.view_id,type:"dashboard"});
    const result=await dispatch("create_view",{...workerWidget,idempotency_key:"legacy-no-layout"});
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
    bindWorker([workerWidget]);
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===workerWidget.view_id?workerRows([workerRowIds(4,0),workerRowIds(4,1),workerRowIds(4,2)]):workerSaved(view_id,{name:"Other "+view_id}));
    const result=await dispatch("create_view",{...workerWidget,idempotency_key:"legacy-full"});
    expect(result).toMatchObject({ok:false,error:{code:"dashboard_full",send_state:"not_sent"}});
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("serializes Dashboard capacity checks across concurrent creations", async () => {
    let signalEntered!: () => void;
    let releaseCreate!: () => void;
    const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
    const gate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    let filled = false;
    stub.views.retrieve.mockImplementation(async () => dashboard([4, 4, filled ? 4 : 3]));
    stub.views.create.mockImplementation(async () => {
      signalEntered();
      await gate;
      filled = true;
      return { id: "last-slot", type: "table", name: "Open Items" };
    });

    const first = dispatch("create_view", widget);
    await entered;
    const second = dispatch("create_view", { ...widget, name: "Another Item" });
    await Promise.resolve();
    expect(stub.views.create).toHaveBeenCalledTimes(1);
    releaseCreate();
    const [one, two] = await Promise.all([first, second]);
    expect(one).toMatchObject({ ok: false,
      error: { code: "dashboard_widget_verification_pending" } });
    expect(two).toMatchObject({ ok: false, error: { code: "dashboard_full" } });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });

  it("compiles unhinted Dashboard where using its declared status type", async () => {
    bindWorker([{ ...workerWidget, filter: statusFilter }]);
    stub.views.retrieve.mockResolvedValue(workerDashboard());
    stub.dataSources.retrieve.mockResolvedValue({
      id: workerWidget.data_source_id, properties: { Status: { id: "%3DV%5BM", type: "status" } },
    });
    stub.views.create.mockResolvedValue({ id: workerChild, name: "Open Items", type: "table", dashboard_view_id: workerWidget.view_id });
    const result = await dispatch("create_view", { ...workerWidget, where: { Status: "Open" }, idempotency_key: "legacy-status" });
    expect(result).toMatchObject({ ok: false, error: { code: "dashboard_widget_verification_pending", send_state: "sent_outcome_unknown" } });
    expect(stub.views.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ filter: statusFilter }));
    expect(boundWorker!.inspect({...workerWidget,filter:statusFilter})).toMatchObject({kind:"observed",receipt:{state:"PROVIDER_ACK",providerId:workerChild}});
  });

  it("fails closed on an unavailable property schema for typed creation", async () => {
    bindWorker([{ ...workerWidget, filter: statusFilter }]);
    stub.views.retrieve.mockResolvedValue(workerDashboard());
    stub.dataSources.retrieve.mockResolvedValue({ id: workerWidget.data_source_id });
    const result = await dispatch("create_view", { ...workerWidget, where: { Status: "Open" }, idempotency_key: "legacy-missing-schema" });
    expect(result).toMatchObject({ ok: false, error: { code: "view_filter_schema_unavailable", send_state: "not_sent" } });
    expect(stub.views.create).not.toHaveBeenCalled();
    expect(stub.dataSources.retrieve).toHaveBeenCalledExactlyOnceWith({ data_source_id: workerWidget.data_source_id });
  });

  it("preserves raw null and rejects where combined with raw null", async () => {
    bindWorker([{...workerWidget,filter:null}]);
    stub.views.retrieve.mockResolvedValue(workerDashboard());
    stub.views.create.mockResolvedValue({ id: workerChild, type: "table", name: "Open Items" });
    const raw = await dispatch("create_view", { ...workerWidget, filter: null, idempotency_key:"legacy-raw-null" });
    expect(raw).toMatchObject({ ok: false, error: { code: "dashboard_widget_verification_pending" } });
    expect(stub.views.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ filter: null }));
    expect(stub.dataSources.retrieve).not.toHaveBeenCalled();
    stub.views.create.mockClear();
    const both = await dispatch("create_view", { ...workerWidget, where: { Status: "Open" }, filter: null, idempotency_key:"legacy-both-filters" });
    expect(both).toMatchObject({ ok: false, error: { code: "filter_conflict", send_state:"not_sent" } });
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("compiles a compound AND with status and number using the schema", async () => {
    const filter={and:[statusFilter,{property:"Count",number:{greater_than_or_equal_to:2}}]};
    bindWorker([{...workerWidget,filter}]);
    stub.views.retrieve.mockResolvedValue(workerDashboard());
    stub.dataSources.retrieve.mockResolvedValue({
      id:workerWidget.data_source_id, properties: {
        Status:{id:"id-status",type:"status"}, Count:{id:"id-count",type:"number"},
      },
    });
    stub.views.create.mockResolvedValue({id:workerChild,name:"Open Items",type:"table"});
    const result=await dispatch("create_view",{...workerWidget,where:{AND:[{Status:"Open"},{Count:{gte:2}}]},idempotency_key:"legacy-compound"});
    expect(result).toMatchObject({ok:false,error:{code:"dashboard_widget_verification_pending"}});
    expect(stub.views.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({filter}));
    // The worker resolves, re-resolves at admission, then checks the source
    // before SEND. Preserve exact source binding for every read.
    expect(stub.dataSources.retrieve).toHaveBeenCalledTimes(3);
    expect(stub.dataSources.retrieve.mock.calls).toEqual(Array.from({length:3},()=>[{data_source_id:workerWidget.data_source_id}]));
  });

  it("compiles nested OR/NOT status filters with the declared schema type", async () => {
    const filter={or:[{property:"Status",status:{does_not_equal:"Open"}},{property:"Count",number:{greater_than:5}}]};
    bindWorker([{...workerWidget,filter}]);
    stub.views.retrieve.mockResolvedValue(workerDashboard());
    stub.dataSources.retrieve.mockResolvedValue({
      id:workerWidget.data_source_id,properties:{Status:{id:"status-id",type:"status"},Count:{id:"count-id",type:"number"}},
    });
    stub.views.create.mockResolvedValue({id:workerChild,name:"Open Items",type:"table"});
    const result=await dispatch("create_view",{...workerWidget,where:{OR:[{NOT:{Status:"Open"}},{Count:{gt:5}}]},idempotency_key:"legacy-nested"});
    expect(result).toMatchObject({ok:false,error:{code:"dashboard_widget_verification_pending"}});
    expect(stub.views.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({filter}));
  });

  it("allows a new row when the Dashboard has capacity", async () => {
    const intent={...workerWidget,type:"list" as const,placement:{type:"new_row",row_index:1} as const};
    bindWorker([intent]);
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===workerWidget.view_id?workerRows([workerRowIds(4)]):workerSaved(view_id,{name:"Other "+view_id}));
    stub.views.create.mockResolvedValue(workerSaved(workerChild,{type:"list"}));
    const result=await dispatch("create_view",{...intent,idempotency_key:"legacy-new-row"});
    expect(result).toMatchObject({ok:false,error:{code:"dashboard_widget_verification_pending"}});
    expect(stub.views.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({placement:intent.placement}));
  });
});

describe("ensure_dashboard_widget", () => {
  const request = { ...widget, dry_run: false };

  it("reuses an exact widget without creating a duplicate", async () => {
    bindWorker([workerWidget]);
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===workerWidget.view_id?workerRows([[workerChild]]):workerSaved(workerChild));
    const result=await dispatch("ensure_dashboard_widget",{...workerWidget,dry_run:false,idempotency_key:"legacy-existing"});
    expect(result).toMatchObject({ok:true,data:{action:"existing",verified:true,widget:{id:workerChildDashed}}});
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("equates requested property names with saved encoded property IDs", async () => {
    const intent={...workerWidget,filter:{property:"Status",select:{equals:"Open"}}};
    bindWorker([intent]);
    stub.dataSources.retrieve.mockResolvedValue({id:workerWidget.data_source_id,properties:{Status:{id:"%3DV%5BM",type:"select"}}});
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===workerWidget.view_id?workerRows([[workerChild]]):workerSaved(workerChild,{filter:{property:"=V[M",select:{equals:"Open"}}}));
    const result=await dispatch("ensure_dashboard_widget",{...intent,dry_run:false,idempotency_key:"legacy-alias"});
    expect(result).toMatchObject({ok:true,data:{action:"existing",widget:{id:workerChildDashed}}});
    expect(stub.dataSources.retrieve).toHaveBeenCalledWith({data_source_id:workerWidget.data_source_id});
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("reuses status widgets for equivalent hinted and unhinted where", async () => {
    stub.dataSources.retrieve.mockResolvedValue({
      id: "source-1",
      properties: { Status: { id: "%3DV%5BM", type: "status" } },
    });
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === "dash-1"
        ? { ...dashboard(), configuration: { rows: [{ widgets: [{ view_id: "w-1" }] }] } }
        : {
            id: "w-1", name: "Open Items", type: "table",
            data_source_id: "source-1",
            filter: { property: "=V[M", status: { equals: "Open" } },
          }
    );
    for (const where of [
      { Status: "Open" },
      { Status: { eq: "Open", __type: "status" } },
    ]) {
      const result = await dispatch("ensure_dashboard_widget", { ...request, where });
      expect(result).toMatchObject({
        ok: true, data: { action: "existing", verified: true, widget: { id: "w-1" } },
      });
    }
    const different = await dispatch("ensure_dashboard_widget", {
      ...request, where: { Status: "Closed" },
    });
    expect(different).toMatchObject({
      ok: false, error: { code: "dashboard_widget_conflict" },
    });
    expect(stub.dataSources.retrieve).toHaveBeenCalledWith({ data_source_id: "source-1" });
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("fails closed for unhinted ensure when the data-source schema is empty", async () => {
    bindWorker([{...workerWidget,filter:statusFilter}]);
    stub.views.retrieve.mockResolvedValue(workerDashboard());
    stub.dataSources.retrieve.mockResolvedValue({id:workerWidget.data_source_id,properties:{}});
    const result=await dispatch("ensure_dashboard_widget",{...workerWidget,dry_run:false,where:{Status:"Open"},idempotency_key:"legacy-empty-schema"});
    expect(result).toMatchObject({ok:false,error:{code:"view_filter_schema_unavailable",send_state:"not_sent"}});
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("preserves unknown-property errors rather than false widget conflict", async () => {
    bindWorker([{...workerWidget,filter:{property:"Known",status:{equals:"Open"}}}]);
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===workerWidget.view_id?
      {...workerDashboard(),configuration:{rows:[{widgets:[{view_id:workerChild}]}]}}:
      {id:workerChild,name:"Open Items",type:"table",data_source_id:workerWidget.data_source_id,dashboard_view_id:workerWidget.view_id,filter:{property:"known",status:{equals:"Open"}}});
    stub.dataSources.retrieve.mockResolvedValue({id:workerWidget.data_source_id,properties:{Known:{id:"known",type:"status"}}});
    const result=await dispatch("ensure_dashboard_widget",{...workerWidget,dry_run:false,where:{NotAProperty:"Open"},idempotency_key:"legacy-unknown-property"});
    expect(result).toMatchObject({ok:false,error:{code:"where_compile_error",send_state:"not_sent"}});
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("rejects same-name wrong type and duplicate widgets without schema reads", async () => {
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === "dash-1"
        ? { ...dashboard(), configuration: { rows: [{ widgets: [{ view_id: "w-1" }] }] } }
        : { id: "w-1", name: "Open Items", type: "list", data_source_id: "source-1" }
    );
    const wrongType = await dispatch("ensure_dashboard_widget", {
      ...request, where: { Status: "Open" },
    });
    expect(wrongType).toMatchObject({ ok: false, error: { code: "dashboard_widget_conflict" } });
    expect(stub.dataSources.retrieve).not.toHaveBeenCalled();
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === "dash-1"
        ? { ...dashboard(), configuration: { rows: [{ widgets: [{ view_id: "w-1" }, { view_id: "w-2" }] }] } }
        : { id: view_id, name: "Open Items", type: "table", data_source_id: "source-1" }
    );
    const duplicated = await dispatch("ensure_dashboard_widget", {
      ...request, where: { Status: "Open" },
    });
    expect(duplicated).toMatchObject({ ok: false, error: { code: "dashboard_widget_conflict" } });
    expect(stub.dataSources.retrieve).not.toHaveBeenCalled();
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("holds a same-name widget with mismatched source", async () => {
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === "dash-1"
        ? { ...dashboard(), configuration: { rows: [{ widgets: [{ view_id: "w-2" }] }] } }
        : {
            id: "w-2",
            name: "Open Items",
            type: "table",
            data_source_id: "other-source",
            filter: null,
          }
    );
    const result = await dispatch("ensure_dashboard_widget", {
      ...request, where: { Status: "Open" },
    });
    expect(result).toMatchObject({
      ok: false, error: { code: "dashboard_widget_conflict" },
    });
    expect(stub.views.create).not.toHaveBeenCalled();
    expect(stub.dataSources.retrieve).not.toHaveBeenCalled();
  });

  it("holds a same-name widget with a different saved filter", async () => {
    const intent={...workerWidget,filter:{property:"Status",select:{equals:"Open"}}};
    bindWorker([intent]);
    stub.dataSources.retrieve.mockResolvedValue({id:workerWidget.data_source_id,properties:{Status:{id:"%3DV%5BM",type:"select"}}});
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===workerWidget.view_id?workerRows([[workerChild]]):workerSaved(workerChild,{filter:{property:"=V[M",select:{equals:"Closed"}}}));
    const result=await dispatch("ensure_dashboard_widget",{...intent,dry_run:false,idempotency_key:"legacy-filter-drift"});
    expect(result).toMatchObject({ok:false,error:{code:"dashboard_widget_conflict",send_state:"not_sent"}});
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("supports dry-run without writing a widget", async () => {
    stub.views.retrieve.mockResolvedValue(dashboard([1]));
    const result = await dispatch("ensure_dashboard_widget", {
      ...request, dry_run: true,
    });
    expect(result).toMatchObject({
      ok: true, data: { action: "would_create", dashboard_view_id: "dash-1" },
    });
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("creates once and verifies Dashboard membership", async () => {
    bindWorker([workerWidget]);let committed=false;
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===workerWidget.view_id?workerRows(committed?[[workerChild]]:[]):workerSaved(workerChild));
    stub.views.create.mockImplementation(async()=>{committed=true;return workerSaved(workerChild);});
    const result=await dispatch("ensure_dashboard_widget",{...workerWidget,dry_run:false,idempotency_key:"legacy-create"});
    expect(result).toMatchObject({ok:true,data:{action:"created",verified:true}});
    expect(stub.views.create).toHaveBeenCalledTimes(1);
    expect(boundWorker!.inspect(workerWidget)).toMatchObject({kind:"observed",receipt:{state:"VERIFIED",providerId:workerChild}});
  });

  it("serializes simultaneous ensures without creating duplicate widgets", async () => {
    let releaseCreate!: () => void;
    let signalEntered!: () => void;
    const gate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
    let visible = false;
    const created = {
      id: "serial-widget", name: "Open Items", type: "table",
      data_source_id: "source-1", dashboard_view_id: "dash-1", filter: null,
    };
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === "dash-1"
        ? visible
          ? { ...dashboard(), configuration: { rows: [{ widgets: [{ view_id: created.id }] }] } }
          : dashboard([])
        : created
    );
    stub.views.create.mockImplementation(async () => {
      signalEntered();
      await gate;
      visible = true;
      return created;
    });

    const first = dispatch("ensure_dashboard_widget", request);
    await entered;
    const second = dispatch("ensure_dashboard_widget", request);
    await Promise.resolve();
    expect(stub.views.create).toHaveBeenCalledTimes(1);
    releaseCreate();
    const results = await Promise.all([first, second]);
    expect(results.map((result) => result.ok)).toEqual([true, true]);
    expect(results[0]).toMatchObject({ data: { action: "created" } });
    expect(results[1]).toMatchObject({ data: { action: "existing" } });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });

  it("holds an unverified creation rather than blindly creating again", async () => {
    const pendingRequest = { ...request, view_id: "dash-pending" };
    stub.views.retrieve.mockResolvedValue({ ...dashboard([]), id: "dash-pending" });
    stub.views.create.mockResolvedValue({
      id: "pending-widget", name: "Open Items",
      type: "table", dashboard_view_id: "dash-pending",
    });
    const first = await dispatch("ensure_dashboard_widget", pendingRequest);
    expect(first).toMatchObject({
      ok: false, error: { code: "dashboard_widget_verification_pending" },
    });
    // A different unhinted where must not defeat an outstanding uncertain
    // membership write by attempting schema resolution or another create.
    const second = await dispatch("ensure_dashboard_widget", {
      ...pendingRequest, where: { Status: "Open" },
    });
    expect(second).toMatchObject({
      ok: false, error: { code: "dashboard_widget_verification_pending" },
    });
    expect(stub.dataSources.retrieve).not.toHaveBeenCalled();
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === "dash-pending"
        ? { ...dashboard(), id: "dash-pending",
            configuration: { rows: [{ widgets: [{ view_id: "pending-widget" }] }] } }
        : { id: "pending-widget", name: "Open Items", type: "table",
            data_source_id: "source-1", filter: null, dashboard_view_id: "dash-pending" }
    );
    const third = await dispatch("ensure_dashboard_widget", pendingRequest);
    expect(third).toMatchObject({ ok: true, data: { action: "existing" } });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });

  it("does not verify a created widget with drifted saved configuration", async () => {
    const dashId = "dash-post-create-drift";
    const created = {
      id: "drift-widget", name: "Open Items", type: "table",
      data_source_id: "source-1", dashboard_view_id: dashId, filter: null,
      sorts: [{ property: "Status", direction: "descending" }],
    };
    stub.dataSources.retrieve.mockResolvedValue({
      id: "source-1", properties: { Status: { id: "status-id", type: "status" } },
    });
    let visible = false;
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === dashId
        ? { ...dashboard([]), id: dashId, configuration: { rows: visible ? [{ widgets: [{ view_id: created.id }] }] : [] } }
        : created
    );
    stub.views.create.mockImplementation(async () => { visible = true; return created; });
    const input = { ...request, view_id: dashId, sorts: [{ property: "Status", direction: "ascending" }] };
    const first = await dispatch("ensure_dashboard_widget", input);
    expect(first).toMatchObject({
      ok: false, error: { code: "dashboard_widget_verification_pending" },
    });
    const second = await dispatch("ensure_dashboard_widget", input);
    expect(second).toMatchObject({ ok: false, error: { code: "dashboard_widget_conflict" } });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });

  it("does not clear a pending creation for a different matching widget ID", async () => {
    const dashId = "dash-pending-other";
    const input = { ...request, view_id: dashId };
    stub.views.retrieve.mockResolvedValue({ ...dashboard([]), id: dashId });
    stub.views.create.mockResolvedValue({ id: "original-widget", name: "Open Items", type: "table" });
    expect(await dispatch("ensure_dashboard_widget", input)).toMatchObject({
      ok: false, error: { code: "dashboard_widget_verification_pending" },
    });
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === dashId
        ? { ...dashboard([]), id: dashId, configuration: { rows: [{ widgets: [{ view_id: "other-widget" }] }] } }
        : { id: "other-widget", name: "Open Items", type: "table", data_source_id: "source-1", filter: null, dashboard_view_id: dashId }
    );
    expect(await dispatch("ensure_dashboard_widget", input)).toMatchObject({
      ok: false, error: { code: "dashboard_widget_verification_pending" },
    });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });

  it("rejects ambiguous name/ID aliases regardless of schema enumeration order", async () => {
    const dashId = "dash-alias-collision";
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === dashId
        ? { ...dashboard([]), id: dashId, configuration: { rows: [{ widgets: [{ view_id: "alias-widget" }] }] } }
        : { id: "alias-widget", name: "Open Items", type: "table", data_source_id: "source-1",
            filter: { property: "second-id", status: { equals: "Open" } } }
    );
    for (const properties of [
      { collision: { id: "first-id", type: "status" }, Other: { id: "collision", type: "status" }, Second: { id: "second-id", type: "status" } },
      { Other: { id: "collision", type: "status" }, collision: { id: "first-id", type: "status" }, Second: { id: "second-id", type: "status" } },
    ]) {
      stub.dataSources.retrieve.mockResolvedValue({ id: "source-1", properties });
      const result = await dispatch("ensure_dashboard_widget", {
        ...request, view_id: dashId, filter: { property: "collision", status: { equals: "Open" } },
      });
      expect(result).toMatchObject({ ok: false, error: { code: "dashboard_widget_property_alias_ambiguous" } });
    }
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it.each([
    { label: "missing readback", saved: null,
      requested: [{ timestamp: "created_time", direction: "descending" }], matches: false },
    { label: "opposite direction", saved: [{ timestamp: "created_time", direction: "ascending" }],
      requested: [{ timestamp: "created_time", direction: "descending" }], matches: false },
    { label: "different timestamp", saved: [{ timestamp: "last_edited_time", direction: "descending" }],
      requested: [{ timestamp: "created_time", direction: "descending" }], matches: false },
    { label: "unexpected saved timestamp", saved: [{ timestamp: "created_time", direction: "descending" }],
      requested: [], matches: false },
    { label: "mixed sort mismatch", saved: [{ property: "due-id", direction: "ascending" }, { timestamp: "created_time", direction: "ascending" }],
      requested: [{ property: "Due", direction: "ascending" }, { timestamp: "created_time", direction: "descending" }], matches: false },
    { label: "matching mixed sort", saved: [{ property: "due-id", direction: "ascending" }, { timestamp: "created_time", direction: "descending" }],
      requested: [{ property: "Due", direction: "ascending" }, { timestamp: "created_time", direction: "descending" }], matches: true },
  ])("retains exact timestamp sort identity: $label", async ({ label, saved, requested, matches }) => {
    const intent={...workerWidget,sorts:requested};
    bindWorker([intent]);
    stub.dataSources.retrieve.mockResolvedValue({id:workerWidget.data_source_id,properties:{Due:{id:"due-id",type:"date"}}});
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===workerWidget.view_id?workerRows([[workerChild]]):workerSaved(workerChild,{sorts:saved}));
    const result=await dispatch("ensure_dashboard_widget",{...intent,dry_run:false,idempotency_key:"legacy-timestamps-"+label});
    if(matches)expect(result).toMatchObject({ok:true,data:{action:"existing",verified:true}});
    else expect(result).toMatchObject({ok:false,error:{code:"dashboard_widget_conflict",message:expect.stringContaining("sorts")}});
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it.each([
    { timestamp: "created_time", property: "Due", direction: "descending" },
    { timestamp: "unsupported_time", direction: "descending" },
    { timestamp: "created_time", direction: "sideways" },
  ])("does not discard malformed saved timestamp sorts: %j", async (savedSort) => {
    const intent={...workerWidget,sorts:[]};
    bindWorker([intent]);
    stub.dataSources.retrieve.mockResolvedValue({id:workerWidget.data_source_id,properties:{Due:{id:"due-id",type:"date"}}});
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===workerWidget.view_id?workerRows([[workerChild]]):workerSaved(workerChild,{sorts:[savedSort]}));
    const result=await dispatch("ensure_dashboard_widget",{...intent,dry_run:false,idempotency_key:"legacy-malformed-sort"});
    expect(result).toMatchObject({ok:false,error:{code:"dashboard_widget_conflict",message:expect.stringContaining("sorts")}});
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("ignores server-added nested config defaults but detects changed caller keys", async () => {
    const dashId = "dash-config-defaults";
    stub.dataSources.retrieve.mockResolvedValue({ id: "source-1", properties: {
      Status: { id: "status-id", type: "status" },
    } });
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === dashId
        ? { ...dashboard([]), id: dashId, configuration: { rows: [{ widgets: [{ view_id: "w-defaults" }] }] } }
        : { id: "w-defaults", name: "Open Items", type: "table",
            data_source_id: "source-1", dashboard_view_id: dashId, filter: null,
            configuration: { type: "table", density: "compact", options: {
              row_height: "large", extra_default: true,
            } } }
    );
    const compatible = await dispatch("ensure_dashboard_widget", {
      ...request, view_id: dashId,
      configuration: { type: "table", options: { row_height: "large" } },
    });
    expect(compatible).toMatchObject({ ok: true, data: { action: "existing" } });
    const changed = await dispatch("ensure_dashboard_widget", {
      ...request, view_id: dashId,
      configuration: { type: "table", options: { row_height: "small" } },
    });
    expect(changed).toMatchObject({
      ok: false, error: { code: "dashboard_widget_conflict",
        message: expect.stringContaining("configuration") },
    });
  });

  it("does not reject a new widget due to an unrelated ambiguous property alias", async () => {
    bindWorker([{...workerWidget,filter:statusFilter}]);
    stub.views.retrieve.mockImplementation(async({view_id})=>view_id===workerWidget.view_id?workerDashboard():workerSaved(workerChild));
    stub.dataSources.retrieve.mockResolvedValue({id:workerWidget.data_source_id,properties:{collision:{id:"first-id",type:"status"},Other:{id:"collision",type:"status"},Status:{id:"status-id",type:"status"}}});
    stub.views.create.mockResolvedValue(workerSaved(workerChild));
    const result=await dispatch("ensure_dashboard_widget",{...workerWidget,where:{Status:"Open"},dry_run:false,idempotency_key:"legacy-new-alias-collision"});
    expect(result).toMatchObject({ok:false,error:{code:"dashboard_widget_verification_pending"}});
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });

  it("preserves the created ID when immediate readback is unavailable", async () => {
    bindWorker([workerWidget]);
    stub.views.retrieve.mockResolvedValueOnce(workerDashboard()).mockRejectedValue(new Error("temporarily unavailable"));
    stub.views.create.mockResolvedValue(workerSaved(workerChild));
    const result=await dispatch("ensure_dashboard_widget",{...workerWidget,dry_run:false,idempotency_key:"legacy-readback-unavailable"});
    expect(result).toMatchObject({ok:false,error:{code:"dashboard_widget_verification_pending",details:{provider_id:workerChildDashed}}});
    expect(boundWorker!.inspect(workerWidget)).toMatchObject({kind:"observed",receipt:{state:"PROVIDER_ACK",providerId:workerChild}});
  });

  it("reuses a widget when sorts and configuration match across encoded/raw property IDs, and detects configuration/sort drift", async () => {
    stub.dataSources.retrieve.mockResolvedValue({
      id: "source-1",
      properties: {
        Status: { id: "%3DV%5BM", type: "status" },
        Due: { id: "due_id", type: "date" },
      },
    });
    const savedWidget = {
      id: "w-cfg",
      name: "Open Items",
      type: "calendar",
      data_source_id: "source-1",
      filter: null,
      sorts: [{ property: "=V[M", direction: "ascending" }],
      configuration: {
        type: "calendar",
        date_property_id: "due_id",
        date_property_name: "Due",
        view_range: "month",
      },
      dashboard_view_id: "dash-1",
    };
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === "dash-1"
        ? { ...dashboard(), configuration: { rows: [{ widgets: [{ view_id: "w-cfg" }] }] } }
        : savedWidget
    );

    const matched = await dispatch("ensure_dashboard_widget", {
      view_id: "dash-1",
      data_source_id: "source-1",
      name: "Open Items",
      type: "calendar",
      sorts: [{ property: "Status", direction: "ascending" }],
      configuration: { type: "calendar", date_property_id: "Due", view_range: "month" },
      dry_run: false,
    });
    expect(matched).toMatchObject({ ok: true, data: { action: "existing", widget: { id: "w-cfg" } } });

    const configDrift = await dispatch("ensure_dashboard_widget", {
      view_id: "dash-1",
      data_source_id: "source-1",
      name: "Open Items",
      type: "calendar",
      sorts: [{ property: "Status", direction: "ascending" }],
      configuration: { type: "calendar", date_property_id: "Due", view_range: "week" },
      dry_run: false,
    });
    expect(configDrift).toMatchObject({
      ok: false,
      error: { code: "dashboard_widget_conflict", message: expect.stringContaining("configuration") },
    });

    const sortDrift = await dispatch("ensure_dashboard_widget", {
      view_id: "dash-1",
      data_source_id: "source-1",
      name: "Open Items",
      type: "calendar",
      sorts: [{ property: "Status", direction: "descending" }],
      configuration: { type: "calendar", date_property_id: "Due", view_range: "month" },
      dry_run: false,
    });
    expect(sortDrift).toMatchObject({
      ok: false,
      error: { code: "dashboard_widget_conflict", message: expect.stringContaining("sorts") },
    });
    expect(stub.views.create).not.toHaveBeenCalled();

    // Chart reference_lines server-assigned id & empty sorts [] vs null must not falsely conflict.
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === "dash-1"
        ? { ...dashboard(), configuration: { rows: [{ widgets: [{ view_id: "w-chart" }] }] } }
        : {
            id: "w-chart",
            name: "Metrics",
            type: "chart",
            data_source_id: "source-1",
            filter: null,
            sorts: null,
            configuration: {
              type: "chart",
              chart_type: "column",
              reference_lines: [{ id: "srv-1", value: 10, label: "Target", color: "green", dash_style: "dash" }],
            },
          }
    );
    const chartMatch = await dispatch("ensure_dashboard_widget", {
      view_id: "dash-1",
      data_source_id: "source-1",
      name: "Metrics",
      type: "chart",
      sorts: [],
      configuration: {
        type: "chart",
        chart_type: "column",
        reference_lines: [{ value: 10, label: "Target", color: "green", dash_style: "dash" }],
      },
      dry_run: false,
    });
    expect(chartMatch).toMatchObject({ ok: true, data: { action: "existing", widget: { id: "w-chart" } } });

    // A malformed/changed API readback must not be equated with no sorts.
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === "dash-1"
        ? { ...dashboard(), configuration: { rows: [{ widgets: [{ view_id: "w-chart" }] }] } }
        : {
            id: "w-chart", name: "Metrics", type: "chart", data_source_id: "source-1",
            filter: null, sorts: { property: "Status", direction: "ascending" },
            configuration: {
              type: "chart", chart_type: "column",
              reference_lines: [{ id: "srv-1", value: 10, label: "Target", color: "green", dash_style: "dash" }],
            },
          }
    );
    const malformedSortReadback = await dispatch("ensure_dashboard_widget", {
      view_id: "dash-1", data_source_id: "source-1", name: "Metrics", type: "chart",
      sorts: [],
      configuration: {
        type: "chart", chart_type: "column",
        reference_lines: [{ value: 10, label: "Target", color: "green", dash_style: "dash" }],
      },
      dry_run: false,
    });
    expect(malformedSortReadback).toMatchObject({
      ok: false,
      error: { code: "dashboard_widget_conflict", message: expect.stringContaining("sorts") },
    });
    expect(stub.views.create).not.toHaveBeenCalled();
  });
});
