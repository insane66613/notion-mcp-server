import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initOperations } from "../src/operations/index.js";
import { dispatch } from "../src/dispatch/index.js";
import { beginIdempotentRequest, markDownstreamAttempt } from "../src/dispatch/protected-idempotency.js";

const stub = {
  dataSources: { retrieve: vi.fn() },
  views: { retrieve: vi.fn(), create: vi.fn() },
  fileUploads: { create: vi.fn(), send: vi.fn(), complete: vi.fn() },
  blocks: { children: { append: vi.fn(), list: vi.fn() } },
  pages: { retrieve: vi.fn() },
};
let activeClient = { ...stub };
vi.mock("../src/services/notion.js", () => ({ getClient: async () => activeClient }));

const request = {
  view_id: "dash-protected-key",
  data_source_id: "source-protected-key",
  name: "Keyed Widget",
  type: "table" as const,
};

let ledgerDir: string | undefined;

beforeAll(async () => { await initOperations(); });
beforeEach(async () => {
  activeClient = { ...stub };
  ledgerDir = await mkdtemp(join(tmpdir(), "notion-dashboard-protected-"));
  vi.stubEnv("NOTION_MCP_IDEMPOTENCY_STATE_PATH", join(ledgerDir, "ledger.json"));
  stub.views.create.mockReset();
  stub.views.retrieve.mockReset();
  stub.dataSources.retrieve.mockReset();
  stub.views.retrieve.mockResolvedValue({
    type: "dashboard", id: request.view_id, configuration: { rows: [] },
  });
  stub.views.create.mockResolvedValue({
    id: "widget-first", name: request.name, type: request.type,
    data_source_id: request.data_source_id, dashboard_view_id: request.view_id,
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  if (ledgerDir) await rm(ledgerDir, { recursive: true, force: true });
  ledgerDir = undefined;
});

describe("protected Dashboard create idempotency", () => {
  it("rejects unkeyed single and batch mutations before any SDK request", async () => {
    const unkeyed = await dispatch("create_view", request);
    expect(unkeyed).toMatchObject({
      ok: false, error: { code: "dashboard_idempotency_key_required" },
    });
    const ensure = await dispatch("ensure_dashboard_widget", request);
    expect(ensure).toMatchObject({
      ok: false, error: { code: "dashboard_idempotency_key_required" },
    });
    const batch = await dispatch("create_view", { items: [request] });
    expect(batch).toMatchObject({
      ok: false, error: { code: "dashboard_idempotency_key_required" },
    });
    expect(stub.views.create).not.toHaveBeenCalled();
    expect(stub.views.retrieve).not.toHaveBeenCalled();
  });

  it("persists keyed Dashboard creation and deduplicates identical re-submissions", async () => {
    const payload = { ...request, idempotency_key: "protected-dashboard-create-1" };
    const first = await dispatch("create_view", payload);
    expect(first).toMatchObject({
      ok: true, idempotency_receipt: { decision: "accepted", durable: true },
    });
    const again = await dispatch("create_view", payload);
    expect(again).toMatchObject({
      idempotency_receipt: { decision: "deduplicated", durable: true },
    });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });

  it("rejects mixed unkeyed batches and item-level keys before SDK access", async () => {
    const ordinary = { data_source_id: request.data_source_id, name: "Ordinary", type: "table" };
    const mixed = await dispatch("create_view", { items: [ordinary, request] });
    expect(mixed).toMatchObject({
      ok: false, error: { code: "dashboard_idempotency_key_required" },
    });
    const itemOnly = await dispatch("create_view", {
      items: [{ ...request, idempotency_key: "inside-item-not-envelope" }],
    });
    expect(itemOnly).toMatchObject({
      ok: false, error: { code: "dashboard_idempotency_key_required" },
    });
    const ensureMixed = await dispatch("ensure_dashboard_widget", {
      items: [{ ...request, dry_run: true }, request],
    });
    expect(ensureMixed).toMatchObject({
      ok: false, error: { code: "dashboard_idempotency_key_required" },
    });
    expect(stub.views.create).not.toHaveBeenCalled();
    expect(stub.views.retrieve).not.toHaveBeenCalled();
  });

  it.each([null, " ", 0])("rejects missing or unusable dashboard key %s", async (idempotency_key) => {
    const result = await dispatch("create_view", { ...request, idempotency_key });
    expect(result).toMatchObject({ ok: false, error: {
      code: "dashboard_idempotency_key_required",
    } });
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("allows dry_run inspection without a durable key", async () => {
    const result = await dispatch("ensure_dashboard_widget", { ...request, dry_run: true });
    expect(result).toMatchObject({ ok: true, data: { action: "would_create" } });
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("keeps a reserved, attempted mutation indeterminate after the response is lost", async () => {
    const payload = { items: [request], idempotency_key: "protected-dashboard-crash" };
    const first = await beginIdempotentRequest("create_view", payload, payload.idempotency_key);
    expect(first.action).toBe("execute");
    if (first.action !== "execute") throw new Error("expected durable reservation");
    await markDownstreamAttempt(first.context);
    const restarted = await beginIdempotentRequest("create_view", payload, payload.idempotency_key);
    expect(restarted).toMatchObject({
      action: "indeterminate", error: { code: "idempotency_indeterminate" },
    });
    expect(stub.views.create).not.toHaveBeenCalled();
  });
});
describe("R42 protected visual publication reuses the incumbent ledger", () => {
  const PAGE = "3ab5030f-c6e5-801e-b170-cd93167dd607";
  const visual = {
    component_type: "kpi_card",
    props: { component_id: "protected-kpi", cards: [{ label: "Verified", value: 1 }] },
    attach_to_page_id: PAGE,
  };
  const manifest = {
    dashboard_id: "test-protected", title: "Protected", target_page_id: PAGE,
    banner_callout: { text: "Create" }, visuals: [], native_views: [],
  };

  it("refuses unkeyed protected visual and dashboard mutation before provider access", async () => {
    expect(await dispatch("render_visual_component", visual)).toMatchObject({
      ok: false, error: { code: "dashboard_idempotency_key_required" },
    });
    expect(await dispatch("apply_dashboard_manifest", { manifest })).toMatchObject({
      ok: false, error: { code: "dashboard_idempotency_key_required" },
    });
    expect(await dispatch("reconcile_dashboard", { manifest: {
      ...manifest, visuals: [{ component_id: "protected-kpi", component_type: "kpi_card",
        version: "1.0.0", props: { cards: [{ label: "Verified", value: 1 }] } }],
    } })).toMatchObject({
      ok: false, error: { code: "dashboard_idempotency_key_required" },
    });
    expect(stub.fileUploads.create).not.toHaveBeenCalled();
    expect(stub.views.create).not.toHaveBeenCalled();
    expect(stub.blocks.children.append).not.toHaveBeenCalled();
  });

  it("permits a server-renderer preview without an idempotency key", async () => {
    const result = await dispatch("render_visual_component", {
      component_type: visual.component_type, props: visual.props,
    });
    expect(result).toMatchObject({ ok: true });
    expect(stub.fileUploads.create).not.toHaveBeenCalled();
  });

  it("executes keyed trusted publication once and durably deduplicates a repeat", async () => {
    vi.stubEnv("NOTION_ALLOW_HTML_EMBEDS", "true");
    stub.fileUploads.create.mockReset().mockResolvedValue({
      id: "77ceffb9-98b2-44e9-a4b3-4078eb30fd35", status: "pending",
    });
    stub.fileUploads.send.mockReset().mockResolvedValue({
      id: "77ceffb9-98b2-44e9-a4b3-4078eb30fd35", status: "uploaded", content_type: "text/html",
    });
    stub.blocks.children.append.mockReset().mockResolvedValue({
      results: [{ id: "b18bd0fd-236e-49cc-8a7f-2cc9b2d712dd", type: "embed" }],
    });
    const payload = { ...visual, idempotency_key: "protected-r42-kpi-1" };
    const first = await dispatch("render_visual_component", payload);

    expect(first).toMatchObject({
      ok: true, idempotency_receipt: { decision: "accepted", durable: true },
    });
    const again = await dispatch("render_visual_component", payload);
    expect(again).toMatchObject({
      idempotency_receipt: { decision: "deduplicated", durable: true },
    });
    expect(stub.fileUploads.create).toHaveBeenCalledTimes(1);
    expect(stub.fileUploads.send).toHaveBeenCalledTimes(1);
    expect(stub.blocks.children.append).toHaveBeenCalledTimes(1);
  });

  it("keeps a prior attempted visual publication indeterminate across reservations", async () => {
    const payload = { items: [visual], idempotency_key: "protected-r42-crash" };
    const first = await beginIdempotentRequest("render_visual_component", payload, payload.idempotency_key);
    expect(first.action).toBe("execute");
    if (first.action !== "execute") throw new Error("expected durable reservation");
    await markDownstreamAttempt(first.context, 0, visual);
    const second = await beginIdempotentRequest("render_visual_component", payload, payload.idempotency_key);
    expect(second).toMatchObject({
      action: "indeterminate", error: { code: "idempotency_indeterminate" },
    });
    expect(stub.fileUploads.create).not.toHaveBeenCalled();
  });
});