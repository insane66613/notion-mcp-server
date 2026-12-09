import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardWidgetReceipts } from "../src/coordination/dashboard-widget-receipts.js";
import { guardedDashboardWidgetCreate, type GuardedWidgetCreate } from "../src/coordination/widget-runtime-attestation.js";
import type { Client } from "../src/utils/notion-sdk-runtime.js";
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

vi.mock("../src/services/notion.js", () => ({
  getClient: async () => stub,
  // Retry behavior is covered with the real paced SDK in retry-http.test.ts.
  withSingleAttemptNotionWrite: async <T>(create: () => Promise<T>) => create(),
}));

beforeAll(async () => {
  await initOperations();
});

beforeEach(() => {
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

describe("protected Dashboard create admission", () => {
  it("refuses direct Dashboard CREATE with no trusted shared ledger", async () => {
    fixture.ledger?.close();
    fixture.ledger = undefined;
    stub.views.retrieve.mockResolvedValue(dashboard([]));
    const result = await dispatch("create_view", widget);
    expect(result).toMatchObject({
      ok: false, error: { code: "dashboard_widget_coordination_hold" },
    });
    expect(stub.users.me).not.toHaveBeenCalled();
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("refuses missing-widget ensure without trusted shared ledger", async () => {
    fixture.ledger?.close();
    fixture.ledger = undefined;
    stub.views.retrieve.mockResolvedValue(dashboard([]));
    const result = await dispatch("ensure_dashboard_widget", widget);
    expect(result).toMatchObject({
      ok: false, error: { code: "dashboard_widget_coordination_hold" },
    });
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("refuses CREATE when users.me cannot authenticate the writing client", async () => {
    stub.views.retrieve.mockResolvedValue(dashboard([]));
    stub.users.me.mockRejectedValue(new Error("synthetic authentication rejection"));
    const result = await dispatch("create_view", widget);
    expect(result).toMatchObject({
      ok: false, error: { code: "dashboard_widget_coordination_hold",
        message: "Dashboard creation held: identity_unavailable." },
    });
    expect(stub.users.me).toHaveBeenCalledOnce();
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("refuses cross-workspace identity even with a valid SQLite ledger", async () => {
    stub.views.retrieve.mockResolvedValue(dashboard([]));
    stub.users.me.mockResolvedValue({
      ...authenticatedBot,
      bot: { workspace_id: randomUUID() },
    });
    const result = await dispatch("ensure_dashboard_widget", widget);
    expect(result).toMatchObject({
      ok: false, error: { code: "dashboard_widget_coordination_hold" },
    });
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("pins client, callbacks, CREATE and real readback through a mutated users.me", async () => {
    const expectedId = fixtureUuid("pinned-writer");
    const immutableName = widget.name;
    const requestIntent = { ...widget };
    const other = {
      users: { me: vi.fn(async () => authenticatedBot) },
      views: {
        create: vi.fn(async () => ({ id: fixtureUuid("wrong-writer") })),
        retrieve: vi.fn(async () => ({ id: fixtureUuid("wrong-readback") })),
      },
    };
    const wrongCreate = vi.fn(async () => fixtureUuid("wrong-writer"));
    const wrongVerify = vi.fn(async () => true);
    let options!: GuardedWidgetCreate<typeof widget>;
    const bound = {
      users: { me: vi.fn(async () => {
        // A concurrent caller may change every option while users.me yields.
        options.client = other as unknown as Client;
        options.create = wrongCreate;
        options.verify = wrongVerify;
        requestIntent.name = "Mutated after authentication began";
        return authenticatedBot;
      }) },
      views: {
        create: vi.fn(async () => ({ id: expectedId })),
        retrieve: vi.fn(async () => ({ id: expectedId })),
      },
    };
    const observed: Client[] = [];
    const originalCreate = vi.fn(async (client: Client, snapshot: Readonly<typeof widget>) => {
      observed.push(client);
      expect(snapshot.name).toBe(immutableName);
      return (await client.views.create(
        snapshot as Parameters<Client["views"]["create"]>[0]
      )).id;
    });
    const originalVerify = vi.fn(async (
      client: Client, id: string, snapshot: Readonly<typeof widget>
    ) => {
      observed.push(client);
      expect(snapshot.name).toBe(immutableName);
      const readback = await client.views.retrieve({ view_id: id });
      return readback.id.replace(/-/g, "").toLowerCase() === id;
    });
    options = {
      client: bound as unknown as Client,
      ledger: fixture.ledger,
      intent: requestIntent,
      create: originalCreate,
      verify: originalVerify,
    };
    const result = await guardedDashboardWidgetCreate(options);
    expect(result).toMatchObject({
      kind: "verified", providerId: expectedId.replace(/-/g, "").toLowerCase(),
    });
    expect(observed).toEqual([bound, bound]);
    expect(originalCreate).toHaveBeenCalledOnce();
    expect(originalVerify).toHaveBeenCalledOnce();
    expect(bound.views.create).toHaveBeenCalledOnce();
    expect(bound.views.retrieve).toHaveBeenCalledOnce();
    expect(other.users.me).not.toHaveBeenCalled();
    expect(other.views.create).not.toHaveBeenCalled();
    expect(other.views.retrieve).not.toHaveBeenCalled();
    expect(wrongCreate).not.toHaveBeenCalled();
    expect(wrongVerify).not.toHaveBeenCalled();
  });
});

describe("create_view Dashboard widgets", () => {
  it("creates a widget using view_id and placement, not database_id", async () => {
    stub.views.retrieve.mockResolvedValue(dashboard([1]));
    stub.dataSources.retrieve.mockResolvedValue({
      id: fixtureUuid("source-1"), properties: { Status: { id: "status-id", type: "status" } },
    });
    stub.views.create.mockResolvedValue({
      id: fixtureUuid("widget-1"), name: "Open Items", type: "table", dashboard_view_id: fixtureUuid("dash-1"),
    });
    const result = await dispatch("create_view", {
      ...widget,
      placement: { type: "existing_row", row_index: 0 },
      where: { Status: "Open" },
    });
    expect(result.ok).toBe(true);
    expect(result).toMatchObject({
      data: { id: fixtureUuid("widget-1"), dashboard_view_id: fixtureUuid("dash-1") },
    });
    expect(stub.views.create).toHaveBeenCalledWith(expect.objectContaining({
      view_id: fixtureUuid("dash-1"),
      data_source_id: fixtureUuid("source-1"),
      placement: { type: "existing_row", row_index: 0 },
    }));
    expect(stub.views.create.mock.calls[0][0]).not.toHaveProperty("database_id");
    expect(stub.views.create.mock.calls[0][0]).toMatchObject({
      filter: { property: "Status", status: { equals: "Open" } },
    });
    expect(stub.dataSources.retrieve).toHaveBeenCalledExactlyOnceWith({ data_source_id: fixtureUuid("source-1") });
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
    stub.views.retrieve.mockResolvedValue({ object: "view", id: fixtureUuid("dash-1"), type: "table" });
    const result = await dispatch("create_view", widget);
    expect(result).toMatchObject({ ok: false, error: { code: "not_dashboard" } });
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("fails closed if the Dashboard layout cannot be inspected", async () => {
    stub.views.retrieve.mockResolvedValue({ object: "view", id: fixtureUuid("dash-1"), type: "dashboard" });
    const result = await dispatch("create_view", widget);
    expect(result).toMatchObject({
      ok: false, error: { code: "dashboard_layout_unavailable" },
    });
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
    stub.views.retrieve.mockResolvedValue(dashboard([4, 4, 4]));
    const result = await dispatch("create_view", widget);
    expect(result).toMatchObject({ ok: false, error: { code: "dashboard_full" } });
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
      return { id: fixtureUuid("last-slot"), type: "table", name: "Open Items" };
    });

    const first = dispatch("create_view", widget);
    await entered;
    const second = dispatch("create_view", { ...widget, name: "Another Item" });
    await Promise.resolve();
    expect(stub.views.create).toHaveBeenCalledTimes(1);
    releaseCreate();
    const [one, two] = await Promise.all([first, second]);
    expect(one.ok).toBe(true);
    expect(two).toMatchObject({ ok: false, error: { code: "dashboard_full" } });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });

  it("compiles unhinted Dashboard where using its declared status type", async () => {
    stub.views.retrieve.mockResolvedValue(dashboard([]));
    stub.dataSources.retrieve.mockResolvedValue({
      id: fixtureUuid("source-1"),
      properties: { Status: { id: "%3DV%5BM", type: "status" } },
    });
    stub.views.create.mockResolvedValue({
      id: fixtureUuid("status-widget"), name: "Open Items", type: "table", dashboard_view_id: fixtureUuid("dash-1"),
    });
    const result = await dispatch("create_view", { ...widget, where: { Status: "Open" } });
    expect(result.ok).toBe(true);
    expect(stub.views.create).toHaveBeenCalledWith(expect.objectContaining({
      filter: { property: "Status", status: { equals: "Open" } },
    }));
  });

  it("fails closed on an unavailable property schema for typed creation", async () => {
    stub.views.retrieve.mockResolvedValue(dashboard([]));
    stub.dataSources.retrieve.mockResolvedValue({ id: fixtureUuid("source-1") });
    const result = await dispatch("create_view", { ...widget, where: { Status: "Open" } });
    expect(result).toMatchObject({
      ok: false, error: { code: "view_filter_schema_unavailable" },
    });
    expect(stub.views.create).not.toHaveBeenCalled();
    expect(stub.dataSources.retrieve).toHaveBeenCalledExactlyOnceWith({ data_source_id: fixtureUuid("source-1") });
  });

  it("preserves raw null and rejects where combined with raw null", async () => {
    stub.views.retrieve.mockResolvedValue(dashboard([]));
    stub.views.create.mockResolvedValue({ id: fixtureUuid("raw-null"), type: "table", name: "Open Items" });
    const raw = await dispatch("create_view", { ...widget, filter: null });
    expect(raw.ok).toBe(true);
    expect(stub.views.create).toHaveBeenCalledWith(expect.objectContaining({ filter: null }));
    expect(stub.dataSources.retrieve).not.toHaveBeenCalled();
    stub.views.create.mockClear();
    const both = await dispatch("create_view", {
      ...widget, where: { Status: "Open" }, filter: null,
    });
    expect(both).toMatchObject({ ok: false, error: { code: "filter_conflict" } });
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("compiles a compound AND with status and number using the schema", async () => {
    stub.views.retrieve.mockResolvedValue(dashboard([]));
    stub.dataSources.retrieve.mockResolvedValue({
      id: fixtureUuid("source-1"), properties: {
        Status: { id: "id-status", type: "status" },
        Count: { id: "id-count", type: "number" },
      },
    });
    stub.views.create.mockResolvedValue({ id: fixtureUuid("compound-view"), name: "Open Items", type: "table" });
    const result = await dispatch("create_view", {
      ...widget, where: { AND: [{ Status: "Open" }, { Count: { gte: 2 } }] },
    });
    expect(result.ok).toBe(true);
    expect(stub.views.create).toHaveBeenCalledWith(expect.objectContaining({
      filter: { and: [
        { property: "Status", status: { equals: "Open" } },
        { property: "Count", number: { greater_than_or_equal_to: 2 } },
      ] },
    }));
    expect(stub.dataSources.retrieve).toHaveBeenCalledExactlyOnceWith({ data_source_id: fixtureUuid("source-1") });
  });

  it("compiles nested OR/NOT status filters with the declared schema type", async () => {
    stub.views.retrieve.mockResolvedValue(dashboard([]));
    stub.dataSources.retrieve.mockResolvedValue({
      id: fixtureUuid("source-1"), properties: {
        Status: { id: "status-id", type: "status" },
        Count: { id: "count-id", type: "number" },
      },
    });
    stub.views.create.mockResolvedValue({ id: fixtureUuid("v-nested"), name: "Open Items", type: "table" });
    const result = await dispatch("create_view", {
      ...widget, where: { OR: [{ NOT: { Status: "Open" } }, { Count: { gt: 5 } }] },
    });
    expect(result.ok).toBe(true);
    expect(stub.views.create).toHaveBeenCalledWith(expect.objectContaining({
      filter: { or: [
        { property: "Status", status: { does_not_equal: "Open" } },
        { property: "Count", number: { greater_than: 5 } },
      ] },
    }));
  });

  it("allows a new row when the Dashboard has capacity", async () => {
    stub.views.retrieve.mockResolvedValue(dashboard([4]));
    stub.views.create.mockResolvedValue({
      id: fixtureUuid("v"), name: "Open Items", type: "list", dashboard_view_id: fixtureUuid("dash-1"),
    });
    const result = await dispatch("create_view", {
      ...widget, type: "list", placement: { type: "new_row", row_index: 1 },
    });
    expect(result.ok).toBe(true);
    expect(stub.views.create).toHaveBeenCalledWith(expect.objectContaining({
      placement: { type: "new_row", row_index: 1 },
    }));
  });
});

describe("ensure_dashboard_widget", () => {
  const request = { ...widget, dry_run: false };

  it("reuses an exact widget without creating a duplicate", async () => {
    const existing = {
      id: "w-1",
      name: "Open Items",
      type: "table",
      data_source_id: fixtureUuid("source-1"),
      filter: null,
      dashboard_view_id: fixtureUuid("dash-1"),
    };
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === fixtureUuid("dash-1")
        ? { ...dashboard(), configuration: { rows: [{ widgets: [{ view_id: "w-1" }] }] } }
        : existing
    );
    const result = await dispatch("ensure_dashboard_widget", request);
    expect(result).toMatchObject({
      ok: true,
      data: { action: "existing", verified: true, widget: { id: "w-1" } },
    });
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("equates requested property names with saved encoded property IDs", async () => {
    stub.dataSources.retrieve.mockResolvedValue({
      id: fixtureUuid("source-1"),
      properties: { Status: { id: "%3DV%5BM", type: "select" } },
    });
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === fixtureUuid("dash-1")
        ? { ...dashboard(), configuration: { rows: [{ widgets: [{ view_id: "w-1" }] }] } }
        : {
            id: "w-1",
            name: "Open Items",
            type: "table",
            data_source_id: fixtureUuid("source-1"),
            dashboard_view_id: fixtureUuid("dash-1"),
            filter: { property: "=V[M", select: { equals: "Open" } },
          }
    );
    const result = await dispatch("ensure_dashboard_widget", {
      ...request,
      filter: { property: "Status", select: { equals: "Open" } },
    });
    expect(result).toMatchObject({
      ok: true, data: { action: "existing", widget: { id: "w-1" } },
    });
    expect(stub.dataSources.retrieve).toHaveBeenCalledWith({
      data_source_id: fixtureUuid("source-1"),
    });
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("reuses equivalent pinned quick filters under normalized property IDs", async () => {
    stub.dataSources.retrieve.mockResolvedValue({
      id: fixtureUuid("source-1"), properties: { Status: { id: "%3DV%5BM", type: "status" } },
    });
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === fixtureUuid("dash-1")
        ? { ...dashboard(), configuration: { rows: [{ widgets: [{ view_id: "w-1" }] }] } }
        : {
            id: "w-1", name: "Open Items", type: "table", data_source_id: fixtureUuid("source-1"),
            filter: null,
            quick_filters: { "=V[M": { status: { equals: "Open" } } },
          }
    );
    const input = { ...request, quick_filters: { Status: { status: { equals: "Open" } } } };
    const result = await dispatch("ensure_dashboard_widget", input);
    expect(result).toMatchObject({ ok: true, data: { action: "existing" } });
    const mismatch = await dispatch("ensure_dashboard_widget", {
      ...request, quick_filters: { Status: { status: { equals: "Closed" } } },
    });
    expect(mismatch).toMatchObject({ ok: false, error: { code: "dashboard_widget_conflict" } });
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("creates a pinned quick-filter widget without weakening write serialization", async () => {
    stub.views.retrieve.mockResolvedValue(dashboard([]));
    stub.views.create.mockResolvedValue({
      id: fixtureUuid("new-pinned"), name: "Pinned Items", type: "table", dashboard_view_id: fixtureUuid("dash-1"),
    });
    const quick_filters = { Status: { status: { equals: "Open" } } };
    const res = await dispatch("ensure_dashboard_widget", { ...request, name: "Pinned Items", quick_filters });
    expect(res).toMatchObject({ ok: true, data: { action: "created" } });
    expect(stub.views.create).toHaveBeenCalledWith(expect.objectContaining({ quick_filters }));
  });

  it("holds created widgets with missing or malformed saved quick filters", async () => {
    for (const [suffix, savedQuickFilters] of [["missing", undefined], ["malformed", []]] as const) {
      const dashId = fixtureUuid("dash-quick-" + suffix);
      const childId = fixtureUuid("child-quick-" + suffix);
      const name = "Quick " + suffix;
      const created = { id: childId, name, type: "table", data_source_id: fixtureUuid("source-1"), dashboard_view_id: dashId };
      stub.views.retrieve.mockResolvedValueOnce({ ...dashboard([]), id: dashId })
        .mockResolvedValueOnce({ ...created, quick_filters: savedQuickFilters })
        .mockResolvedValueOnce({ ...dashboard(), id: dashId, configuration: { rows: [{ widgets: [{ view_id: childId }] }] } });
      stub.dataSources.retrieve.mockResolvedValue({ id: fixtureUuid("source-1"), properties: { Status: { id: "status", type: "status" } } });
      stub.views.create.mockResolvedValue(created);
      const result = await dispatch("ensure_dashboard_widget", {
        ...request, view_id: dashId, name, quick_filters: { Status: { status: { equals: "Open" } } },
      });
      expect(result).toMatchObject({ ok: true, data: { action: "created", verified: false, verification_required: true } });
    }
  });

  it("creates a new raw-filter widget without a property lookup or altering pinned filters", async () => {
    // Raw API filters are passed through; schema mapping is required only for typed where
    // and for comparing an existing widget's encoded property IDs.
    const filter = { property: "Status", status: { equals: "Open" } };
    const quick_filters = { Status: { status: { equals: "Open" } } };
    stub.views.retrieve.mockResolvedValue(dashboard([]));
    stub.views.create.mockResolvedValue({
      id: fixtureUuid("raw-filter-created"), name: "New Raw Widget", type: "table",
      dashboard_view_id: fixtureUuid("dash-1"), filter, quick_filters,
    });
    const result = await dispatch("ensure_dashboard_widget", {
      ...request, name: "New Raw Widget", filter, quick_filters,
    });
    expect(result).toMatchObject({ ok: true, data: { action: "created" } });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
    expect(stub.views.create).toHaveBeenCalledWith(expect.objectContaining({
      filter, quick_filters,
    }));
    expect(stub.views.create.mock.invocationCallOrder[0]).toBeLessThan(stub.dataSources.retrieve.mock.invocationCallOrder[0] ?? Infinity);
  });

  it("rejects duplicate same-name widgets before property lookup or create", async () => {
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === fixtureUuid("dash-1")
        ? { ...dashboard(), configuration: {
            rows: [{ widgets: [{ view_id: "d-1" }, { view_id: "d-2" }] }],
          } }
        : { id: view_id, name: "Ambiguous Widget", type: "table",
            data_source_id: fixtureUuid("source-1") }
    );
    const result = await dispatch("ensure_dashboard_widget", {
      ...request, name: "Ambiguous Widget",
      filter: { property: "Status", status: { equals: "Open" } },
    });
    expect(result).toMatchObject({
      ok: false, error: { code: "dashboard_widget_conflict" },
    });
    expect(stub.views.create).not.toHaveBeenCalled();
    expect(stub.dataSources.retrieve).not.toHaveBeenCalled();
  });

  it("reuses status widgets for equivalent hinted and unhinted where", async () => {
    stub.dataSources.retrieve.mockResolvedValue({
      id: fixtureUuid("source-1"),
      properties: { Status: { id: "%3DV%5BM", type: "status" } },
    });
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === fixtureUuid("dash-1")
        ? { ...dashboard(), configuration: { rows: [{ widgets: [{ view_id: "w-1" }] }] } }
        : {
            id: "w-1", name: "Open Items", type: "table",
            data_source_id: fixtureUuid("source-1"),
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
    expect(stub.dataSources.retrieve).toHaveBeenCalledWith({ data_source_id: fixtureUuid("source-1") });
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("fails closed for unhinted ensure when the data-source schema is empty", async () => {
    stub.views.retrieve.mockResolvedValue(dashboard([]));
    stub.dataSources.retrieve.mockResolvedValue({ id: fixtureUuid("source-1"), properties: {} });
    const result = await dispatch("ensure_dashboard_widget", {
      ...request, where: { Status: "Open" },
    });
    expect(result).toMatchObject({
      ok: false, error: { code: "view_filter_schema_unavailable" },
    });
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("preserves unknown-property errors rather than false widget conflict", async () => {
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === fixtureUuid("dash-1")
        ? { ...dashboard(), configuration: { rows: [{ widgets: [{ view_id: "w-1" }] }] } }
        : {
            id: "w-1", name: "Open Items", type: "table",
            data_source_id: fixtureUuid("source-1"),
            filter: { property: "known", status: { equals: "Open" } },
          }
    );
    stub.dataSources.retrieve.mockResolvedValue({
      id: fixtureUuid("source-1"), properties: { Known: { id: "known", type: "status" } },
    });
    const result = await dispatch("ensure_dashboard_widget", {
      ...request, where: { NotAProperty: "Open" },
    });
    expect(result).toMatchObject({ ok: false, error: { code: "where_compile_error" } });
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("rejects same-name wrong type and duplicate widgets without schema reads", async () => {
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === fixtureUuid("dash-1")
        ? { ...dashboard(), configuration: { rows: [{ widgets: [{ view_id: "w-1" }] }] } }
        : { id: "w-1", name: "Open Items", type: "list", data_source_id: fixtureUuid("source-1") }
    );
    const wrongType = await dispatch("ensure_dashboard_widget", {
      ...request, where: { Status: "Open" },
    });
    expect(wrongType).toMatchObject({ ok: false, error: { code: "dashboard_widget_conflict" } });
    expect(stub.dataSources.retrieve).not.toHaveBeenCalled();
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === fixtureUuid("dash-1")
        ? { ...dashboard(), configuration: { rows: [{ widgets: [{ view_id: "w-1" }, { view_id: "w-2" }] }] } }
        : { id: view_id, name: "Open Items", type: "table", data_source_id: fixtureUuid("source-1") }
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
      view_id === fixtureUuid("dash-1")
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
    stub.dataSources.retrieve.mockResolvedValue({
      id: fixtureUuid("source-1"),
      properties: { Status: { id: "%3DV%5BM", type: "select" } },
    });
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === fixtureUuid("dash-1")
        ? { ...dashboard(), configuration: { rows: [{ widgets: [{ view_id: "w-1" }] }] } }
        : {
            id: "w-1",
            name: "Open Items",
            type: "table",
            data_source_id: fixtureUuid("source-1"),
            filter: { property: "=V[M", select: { equals: "Closed" } },
          }
    );
    const result = await dispatch("ensure_dashboard_widget", {
      ...request,
      filter: { property: "Status", select: { equals: "Open" } },
    });
    expect(result).toMatchObject({
      ok: false, error: { code: "dashboard_widget_conflict" },
    });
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
    let dashboardReads = 0;
    stub.views.retrieve.mockImplementation(async ({ view_id }) => {
      if (view_id !== fixtureUuid("dash-1")) {
        return {
          id: fixtureUuid("new-widget"),
          name: "Open Items",
          type: "table",
          data_source_id: fixtureUuid("source-1"),
          dashboard_view_id: fixtureUuid("dash-1"),
        };
      }
      dashboardReads++;
      return dashboardReads === 1
        ? dashboard([])
        : {
            ...dashboard(),
            configuration: { rows: [{ widgets: [{ view_id: fixtureUuid("new-widget") }] }] },
          };
    });
    stub.views.create.mockResolvedValue({
      id: fixtureUuid("new-widget"), name: "Open Items", type: "table", dashboard_view_id: fixtureUuid("dash-1"),
    });
    const result = await dispatch("ensure_dashboard_widget", request);
    expect(result).toMatchObject({
      ok: true, data: { action: "created", verified: true },
    });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });

  it("serializes simultaneous ensures without creating duplicate widgets", async () => {
    let releaseCreate!: () => void;
    let signalEntered!: () => void;
    const gate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
    let visible = false;
    const created = {
      id: fixtureUuid("serial-widget"), name: "Open Items", type: "table",
      data_source_id: fixtureUuid("source-1"), dashboard_view_id: fixtureUuid("dash-1"), filter: null,
    };
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === fixtureUuid("dash-1")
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
    const pendingRequest = { ...request, view_id: fixtureUuid("dash-pending") };
    stub.views.retrieve.mockResolvedValue({ ...dashboard([]), id: fixtureUuid("dash-pending") });
    stub.views.create.mockResolvedValue({
      id: fixtureUuid("pending-widget"), name: "Open Items",
      type: "table", dashboard_view_id: fixtureUuid("dash-pending"),
    });
    const first = await dispatch("ensure_dashboard_widget", pendingRequest);
    expect(first).toMatchObject({
      ok: true, data: { action: "created", verified: false, verification_required: true },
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
      view_id === fixtureUuid("dash-pending")
        ? { ...dashboard(), id: fixtureUuid("dash-pending"),
            configuration: { rows: [{ widgets: [{ view_id: fixtureUuid("pending-widget") }] }] } }
        : { id: fixtureUuid("pending-widget"), name: "Open Items", type: "table",
            data_source_id: fixtureUuid("source-1"), filter: null, dashboard_view_id: fixtureUuid("dash-pending") }
    );
    const third = await dispatch("ensure_dashboard_widget", pendingRequest);
    expect(third).toMatchObject({ ok: true, data: { action: "existing" } });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });

  it("does not verify a created widget with drifted saved configuration", async () => {
    const dashId = fixtureUuid("dash-post-create-drift");
    const created = {
      id: fixtureUuid("drift-widget"), name: "Open Items", type: "table",
      data_source_id: fixtureUuid("source-1"), dashboard_view_id: dashId, filter: null,
      sorts: [{ property: "Status", direction: "descending" }],
    };
    stub.dataSources.retrieve.mockResolvedValue({
      id: fixtureUuid("source-1"), properties: { Status: { id: "status-id", type: "status" } },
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
      ok: true, data: { action: "created", widget: { id: created.id }, verified: false, verification_required: true },
    });
    const second = await dispatch("ensure_dashboard_widget", input);
    expect(second).toMatchObject({ ok: false, error: { code: "dashboard_widget_conflict" } });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });

  it("does not clear a pending creation for a different matching widget ID", async () => {
    const dashId = fixtureUuid("dash-pending-other");
    const input = { ...request, view_id: dashId };
    stub.views.retrieve.mockResolvedValue({ ...dashboard([]), id: dashId });
    stub.views.create.mockResolvedValue({ id: fixtureUuid("original-widget"), name: "Open Items", type: "table" });
    expect(await dispatch("ensure_dashboard_widget", input)).toMatchObject({
      ok: true, data: { action: "created", verified: false },
    });
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === dashId
        ? { ...dashboard([]), id: dashId, configuration: { rows: [{ widgets: [{ view_id: fixtureUuid("other-widget") }] }] } }
        : { id: fixtureUuid("other-widget"), name: "Open Items", type: "table", data_source_id: fixtureUuid("source-1"), filter: null, dashboard_view_id: dashId }
    );
    expect(await dispatch("ensure_dashboard_widget", input)).toMatchObject({
      ok: false, error: { code: "dashboard_widget_verification_pending" },
    });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });

  it("rejects ambiguous name/ID aliases regardless of schema enumeration order", async () => {
    const dashId = fixtureUuid("dash-alias-collision");
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === dashId
        ? { ...dashboard([]), id: dashId, configuration: { rows: [{ widgets: [{ view_id: fixtureUuid("alias-widget") }] }] } }
        : { id: fixtureUuid("alias-widget"), name: "Open Items", type: "table", data_source_id: fixtureUuid("source-1"),
            filter: { property: "second-id", status: { equals: "Open" } } }
    );
    for (const properties of [
      { collision: { id: "first-id", type: "status" }, Other: { id: "collision", type: "status" }, Second: { id: "second-id", type: "status" } },
      { Other: { id: "collision", type: "status" }, collision: { id: "first-id", type: "status" }, Second: { id: "second-id", type: "status" } },
    ]) {
      stub.dataSources.retrieve.mockResolvedValue({ id: fixtureUuid("source-1"), properties });
      const result = await dispatch("ensure_dashboard_widget", {
        ...request, view_id: dashId, filter: { property: "collision", status: { equals: "Open" } },
      });
      expect(result).toMatchObject({ ok: false, error: { code: "dashboard_widget_property_alias_ambiguous" } });
    }
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("preserves the created ID when immediate readback is unavailable", async () => {
    const dashId = fixtureUuid("dash-readback-unavailable");
    stub.views.retrieve.mockResolvedValueOnce({ ...dashboard([]), id: dashId })
      .mockRejectedValue(new Error("temporarily unavailable"));
    stub.views.create.mockResolvedValue({
      id: fixtureUuid("new-widget"), name: "Open Items", type: "table",
    });
    const result = await dispatch("ensure_dashboard_widget", { ...request, view_id: dashId });
    expect(result).toMatchObject({
      ok: true,
      data: {
        action: "created", verified: false, verification_required: true,
        widget: { id: fixtureUuid("new-widget") },
      },
    });
  });

  it("reuses a widget when sorts and configuration match across encoded/raw property IDs, and detects configuration/sort drift", async () => {
    stub.dataSources.retrieve.mockResolvedValue({
      id: fixtureUuid("source-1"),
      properties: {
        Status: { id: "%3DV%5BM", type: "status" },
        Due: { id: "due_id", type: "date" },
      },
    });
    const savedWidget = {
      id: fixtureUuid("w-cfg"),
      name: "Open Items",
      type: "calendar",
      data_source_id: fixtureUuid("source-1"),
      filter: null,
      sorts: [{ property: "=V[M", direction: "ascending" }],
      configuration: {
        type: "calendar",
        date_property_id: "due_id",
        date_property_name: "Due",
        view_range: "month",
      },
      dashboard_view_id: fixtureUuid("dash-1"),
    };
    stub.views.retrieve.mockImplementation(async ({ view_id }) =>
      view_id === fixtureUuid("dash-1")
        ? { ...dashboard(), configuration: { rows: [{ widgets: [{ view_id: fixtureUuid("w-cfg") }] }] } }
        : savedWidget
    );

    const matched = await dispatch("ensure_dashboard_widget", {
      view_id: fixtureUuid("dash-1"),
      data_source_id: fixtureUuid("source-1"),
      name: "Open Items",
      type: "calendar",
      sorts: [{ property: "Status", direction: "ascending" }],
      configuration: { type: "calendar", date_property_id: "Due", view_range: "month" },
      dry_run: false,
    });
    expect(matched).toMatchObject({ ok: true, data: { action: "existing", widget: { id: fixtureUuid("w-cfg") } } });

    const configDrift = await dispatch("ensure_dashboard_widget", {
      view_id: fixtureUuid("dash-1"),
      data_source_id: fixtureUuid("source-1"),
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
      view_id: fixtureUuid("dash-1"),
      data_source_id: fixtureUuid("source-1"),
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
      view_id === fixtureUuid("dash-1")
        ? { ...dashboard(), configuration: { rows: [{ widgets: [{ view_id: "w-chart" }] }] } }
        : {
            id: "w-chart",
            name: "Metrics",
            type: "chart",
            data_source_id: fixtureUuid("source-1"),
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
      view_id: fixtureUuid("dash-1"),
      data_source_id: fixtureUuid("source-1"),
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
      view_id === fixtureUuid("dash-1")
        ? { ...dashboard(), configuration: { rows: [{ widgets: [{ view_id: "w-chart" }] }] } }
        : {
            id: "w-chart", name: "Metrics", type: "chart", data_source_id: fixtureUuid("source-1"),
            filter: null, sorts: { property: "Status", direction: "ascending" },
            configuration: {
              type: "chart", chart_type: "column",
              reference_lines: [{ id: "srv-1", value: 10, label: "Target", color: "green", dash_style: "dash" }],
            },
          }
    );
    const malformedSortReadback = await dispatch("ensure_dashboard_widget", {
      view_id: fixtureUuid("dash-1"), data_source_id: fixtureUuid("source-1"), name: "Metrics", type: "chart",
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
