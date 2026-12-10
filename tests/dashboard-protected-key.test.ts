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
vi.mock("../src/services/notion.js", () => ({
  getClient: async () => activeClient,
  withPinnedNotionCredential: async (action: () => Promise<unknown>) => action(),
  currentPinnedNotionToken: async () => "isolated-mocked-dashboard-account",
}));

const request = {
  view_id: "b0a9162d-c4f7-4e9d-b539-83622b732c0c",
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
    id: "2a3b24cd-ab11-48f2-a668-0f1cb6546b2a", name: request.name, type: request.type,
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

  it("rejects unkeyed ordinary views, linked databases and fake dry_run before handler access", async () => {
    const { view_id: _dashboardId, ...ordinary } = request;
    const linked = { ...ordinary, create_database: {
      parent: { type: "page_id", page_id: "3ab5030f-c6e5-801e-b170-cd93167dd607" },
    } };
    for (const payload of [ordinary, linked, { ...ordinary, dry_run: true }]) {
      expect(await dispatch("create_view", payload)).toMatchObject({
        ok: false, error: { code: "dashboard_idempotency_key_required" },
      });
    }
    expect(await dispatch("create_view", { items: [ordinary, linked] })).toMatchObject({
      ok: false, error: { code: "dashboard_idempotency_key_required" },
    });
    expect(stub.dataSources.retrieve).not.toHaveBeenCalled();
    expect(stub.views.create).not.toHaveBeenCalled();
    expect(stub.blocks.children.append).not.toHaveBeenCalled();
  });

  it("rejects inherited and accessor keys before any protected provider access", async () => {
    const { view_id: _dashboardId, ...ordinary } = request;
    const linked = { ...ordinary, create_database: {
      parent: { type: "page_id", page_id: "3ab5030f-c6e5-801e-b170-cd93167dd607" },
    } };
    for (const value of [request, ordinary, linked, { ...ordinary, dry_run: true }]) {
      const inherited = Object.assign(
        Object.create({ idempotency_key: "inherited-key-not-durable" }), value,
      );
      expect(await dispatch("create_view", inherited)).toMatchObject({
        ok: false, error: { code: "protected_mutation_invalid_payload", send_state: "not_sent" },
      });
    }
    const getter = { ...request };
    Object.defineProperty(getter, "idempotency_key", {
      enumerable: true, get() { throw new Error("unsafe-key-getter"); },
    });
    expect(await dispatch("create_view", getter)).toMatchObject({
      ok: false, error: { code: "protected_mutation_invalid_payload", send_state: "not_sent" },
    });
    // The gateway no longer manufactures a local durable HOLD: that is now
    // exclusively the worker's responsibility (see protected-mutation-service tests).
    const own = await dispatch("create_view", { ...request, idempotency_key: "own-durable-key" });
    expect(own).toMatchObject({
      ok: false, error: { code: "protected_mutation_worker_unavailable", send_state: "not_sent" },
    });
    expect(own).not.toHaveProperty("idempotency_receipt");
    expect(stub.dataSources.retrieve).not.toHaveBeenCalled();
    expect(stub.views.create).not.toHaveBeenCalled();
    expect(stub.blocks.children.append).not.toHaveBeenCalled();
  });

  it.each([true, false])("refuses single-write resume_pending:%s without an implicit retry", async (resume_pending) => {
    const result = await dispatch("create_view", {
      ...request, idempotency_key: "single-resume-prohibited", resume_pending,
    });
    expect(result).toMatchObject({
      ok: false, error: { code: "single_resume_pending_unsupported" },
    });
    expect(stub.views.create).not.toHaveBeenCalled();
    expect(stub.views.retrieve).not.toHaveBeenCalled();
  });

  it("does not complete an unresolved started item or deduplicate its unknown outcome", async () => {
    const { completeIdempotentRequest } = await import("../src/dispatch/protected-idempotency.js");
    const payload = { items: [request], idempotency_key: "item-started-must-stay-pending" };
    const admission = await beginIdempotentRequest("create_view", payload, payload.idempotency_key);
    if (admission.action !== "execute") throw new Error("expected initial durable admission");
    await markDownstreamAttempt(admission.context, 0, request);
    await expect(completeIdempotentRequest(admission.context, { ok: true })).rejects.toMatchObject({
      code: "idempotency_completion_unsettled",
    });
    const later = await beginIdempotentRequest("create_view", payload, payload.idempotency_key);
    expect(later.action).toBe("indeterminate");
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("does not terminally complete an unverified Dashboard provider ACK", async () => {
    const { completeIdempotentRequest, withProtectedMutationPhases,
      beginProtectedMutationPhase, acknowledgeProtectedDashboardMutationPhase,
    } = await import("../src/dispatch/protected-idempotency.js");
    const payload = { items: [request], idempotency_key: "dashboard-ack-not-final" };
    const admission = await beginIdempotentRequest("create_view", payload, payload.idempotency_key);
    if (admission.action !== "execute") throw new Error("expected initial durable admission");
    await withProtectedMutationPhases(admission.context, async () => {
      const sequence = await beginProtectedMutationPhase("dashboard.widget_create");
      await acknowledgeProtectedDashboardMutationPhase(sequence, "2a3b24cd-ab11-48f2-a668-0f1cb6546b2a");
    });
    await expect(completeIdempotentRequest(admission.context, { ok: true })).rejects.toMatchObject({
      code: "idempotency_completion_unsettled",
    });
    expect(stub.views.create).not.toHaveBeenCalled();
  });

  it("cannot terminally complete a batch missing declared durable items", async () => {
    const { recordItemOutcome, completeIdempotentRequest } =
      await import("../src/dispatch/protected-idempotency.js");
    const items = [request, { ...request, name: "B" }, { ...request, name: "C" }];
    const payload = { items, idempotency_key: "incomplete-batch-never-success" };
    const admission = await beginIdempotentRequest("create_view", payload, payload.idempotency_key);
    if (admission.action !== "execute") throw Error("expected initial admission");
    await markDownstreamAttempt(admission.context, 0, items[0]);
    const first = { index: 0, ok: true as const, data: { id: "recorded" } };
    await recordItemOutcome(admission.context, 0, first);
    await expect(completeIdempotentRequest(admission.context, {
      ok: true, summary: { total: 3, succeeded: 3, failed: 0 },
      results: [first],
    })).rejects.toMatchObject({ code: "idempotency_completion_unsettled" });
  });

  it("cannot report final success over a durable negative item outcome", async () => {
    const { recordItemOutcome, completeIdempotentRequest } =
      await import("../src/dispatch/protected-idempotency.js");
    const payload = { items: [request], idempotency_key: "negative-item-never-success" };
    const admission = await beginIdempotentRequest("create_view", payload, payload.idempotency_key);
    if (admission.action !== "execute") throw Error("expected initial admission");
    await markDownstreamAttempt(admission.context, 0, request);
    const negative = { index: 0, ok: false as const, error: {
      code: "provider_rejected", message: "definitive no-write", fix: "correct request",
      send_state: "not_sent" as const,
    } };
    await recordItemOutcome(admission.context, 0, negative);
    await expect(completeIdempotentRequest(admission.context, {
      ok: true, summary: { total: 1, succeeded: 1, failed: 0 },
      results: [negative],
    })).rejects.toMatchObject({ code: "idempotency_completion_unsettled" });
    const receipt = await completeIdempotentRequest(admission.context, {
      ok: false, summary: { total: 1, succeeded: 0, failed: 1 }, results: [negative],
    });
    expect(receipt).toMatchObject({ decision: "accepted", durable: true,
      operation_result_ok: false });
  });

  it("denies a keyed Dashboard CREATE without operator approval and durably deduplicates the HOLD", async () => {
    const payload = { ...request, idempotency_key: "protected-dashboard-create-1" };
    const first = await dispatch("create_view", payload);
    expect(first).toMatchObject({
      ok: false, error: { code: "dashboard_widget_coordination_hold" },
      idempotency_receipt: { decision: "accepted", durable: true },
    });
    const again = await dispatch("create_view", payload);
    expect(again).toMatchObject({
      ok: false, idempotency_receipt: { decision: "deduplicated", durable: true },
    });
    expect(stub.views.create).not.toHaveBeenCalled();
    const { readFile } = await import("node:fs/promises");
    const state = JSON.parse(await readFile(process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH!, "utf8"));
    const phases = Object.values((Object.values(state.entries)[0] as any).phase_progress ?? {}) as any[];
    expect(phases).toEqual([]);
  });

  it("denies ensure_dashboard_widget before the native CREATE phase when operator approval is missing", async () => {
    const result = await dispatch("ensure_dashboard_widget", {
      ...request, idempotency_key: "R45-ensure-create",
    });
    expect(result).toMatchObject({
      ok: false, error: { code: "dashboard_widget_coordination_hold" },
      idempotency_receipt: { decision: "accepted", durable: true },
    });
    expect(stub.views.create).not.toHaveBeenCalled();
    const { readFile } = await import("node:fs/promises");
    const ledger = JSON.parse(await readFile(process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH!, "utf8"));
    const entry = Object.values(ledger.entries)[0] as any;
    expect(entry.phase_progress ?? {}).toEqual({});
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
describe("R43 existing-ledger cross-key target fence", () => {
  const PAGE = "3ab5030f-c6e5-801e-b170-cd93167dd607";
  const original = {
    component_type: "kpi_card",
    props: { component_id: "case-overview", cards: [{ label: "Value", value: 1 }] },
    attach_to_page_id: PAGE,
  };
  const packet = (visual: unknown, key: string) => ({ items: [visual], idempotency_key: key });
  async function completeRecordedVisual(context: any) {
    const { recordItemOutcome, completeIdempotentRequest } =
      await import("../src/dispatch/protected-idempotency.js");
    const item = { index: 0, ok: true as const, data: { action: "created" } };
    await markDownstreamAttempt(context, 0, original);
    await recordItemOutcome(context, 0, item);
    await completeIdempotentRequest(context, {
      ok: true, summary: { total: 1, succeeded: 1, failed: 0 }, results: [item],
    });
  }

  it("atomically refuses another key for the same normalized visual identity before any SDK call", async () => {
    const first = await beginIdempotentRequest("render_visual_component", packet(original, "R43-alpha"), "R43-alpha");
    expect(first.action).toBe("execute");
    const colliding = { ...original, attach_to_page_id: PAGE.replace(/-/g, ""),
      props: { ...original.props, cards: [{ label: "Value", value: 2 }] } };
    const second = await beginIdempotentRequest("render_visual_component",
      packet(colliding, "R43-beta"), "R43-beta");
    expect(second).toMatchObject({
      action: "rejected", error: { code: "target_reconciliation_required" },
      receipt: { decision: "rejected", downstream_write_attempted: false },
    });
    expect(stub.fileUploads.create).not.toHaveBeenCalled();
    expect(stub.blocks.children.append).not.toHaveBeenCalled();
  });

  it("normalizes an approved Notion Share-link to the same UUID target claim", async () => {
    const first = await beginIdempotentRequest("render_visual_component", packet(original, "R43-link-original"), "R43-link-original");
    expect(first.action).toBe("execute");
    const pageLink = "https://www.notion.so/Case-" + PAGE.replace(/-/g, "") + "?pvs=4";
    const second = await beginIdempotentRequest("render_visual_component",
      packet({ ...original, attach_to_page_id: pageLink }, "R43-link-variant"), "R43-link-variant");
    expect(second).toMatchObject({ action: "rejected",
      error: { code: "target_reconciliation_required" } });
  });
  it("preserves an accepted target claim after completion so changing the key cannot duplicate", async () => {
    const first = await beginIdempotentRequest("render_visual_component", packet(original, "R43-done"), "R43-done");
    expect(first.action).toBe("execute");
    if (first.action !== "execute") throw Error("Expected target owner");
    await completeRecordedVisual(first.context);
    const replay = await beginIdempotentRequest("render_visual_component", packet(original, "R43-other"), "R43-other");
    expect(replay).toMatchObject({
      action: "rejected", error: { code: "target_reconciliation_required" },
    });
    expect(stub.fileUploads.create).not.toHaveBeenCalled();
  });

  it("admits distinct components on the same page without false target collisions", async () => {
    const first = await beginIdempotentRequest("render_visual_component", packet(original, "R43-one"), "R43-one");
    const other = { ...original, props: { ...original.props, component_id: "separate-metric" } };
    const second = await beginIdempotentRequest("render_visual_component", packet(other, "R43-two"), "R43-two");
    expect(first.action).toBe("execute");
    expect(second.action).toBe("execute");
  });

  it("fences an overlapping dashboard manifest against a previous component claim", async () => {
    const first = await beginIdempotentRequest("render_visual_component", packet(original, "R43-visual"), "R43-visual");
    expect(first.action).toBe("execute");
    const manifest = {
      dashboard_id: "case-dashboard", target_page_id: PAGE,
      visuals: [{ component_id: "case-overview", component_type: "kpi_card" }],
      native_views: [],
    };
    const second = await beginIdempotentRequest("reconcile_dashboard", packet({ manifest }, "R43-manifest"), "R43-manifest");
    expect(second).toMatchObject({ action: "rejected",
      error: { code: "target_reconciliation_required" } });
  });

  it("fences different keys for a shared Dashboard view target", async () => {
    const first = await beginIdempotentRequest("create_view", packet(request, "R43-view-a"), "R43-view-a");
    expect(first.action).toBe("execute");
    const second = await beginIdempotentRequest("ensure_dashboard_widget",
      packet({ ...request }, "R43-view-b"), "R43-view-b");
    expect(second).toMatchObject({ action: "rejected",
      error: { code: "target_reconciliation_required" } });
  });

  it("permits independent widget names on one Dashboard while fencing the same name", async () => {
    const first = await beginIdempotentRequest("create_view", packet(request, "R45-widget-alpha"), "R45-widget-alpha");
    const different = await beginIdempotentRequest("ensure_dashboard_widget",
      packet({ ...request, name: "Different Widget" }, "R45-widget-beta"), "R45-widget-beta");
    const sameName = await beginIdempotentRequest("ensure_dashboard_widget",
      packet(request, "R45-widget-duplicate"), "R45-widget-duplicate");
    expect(first.action).toBe("execute");
    expect(different.action).toBe("execute");
    expect(sameName).toMatchObject({ action: "rejected",
      error: { code: "target_reconciliation_required" } });
  });

  it("preserves punctuation of logical component identity in durable target claims", async () => {
    const owner = await beginIdempotentRequest("render_visual_component",
      packet(original, "R45-case-dash"), "R45-case-dash");
    const distinct = await beginIdempotentRequest("render_visual_component", packet({
      ...original, props: { ...original.props, component_id: "caseoverview" },
    }, "R45-caseplain"), "R45-caseplain");
    expect(owner.action).toBe("execute");
    expect(distinct.action).toBe("execute");
  });

  it("refuses malformed logical identity before reserving any target claim", async () => {
    const { readFile } = await import("node:fs/promises");
    await expect(beginIdempotentRequest("render_visual_component", packet({
      ...original, props: { ...original.props, component_id: "forbidden/name" },
    }, "R45-invalid"), "R45-invalid")).rejects.toMatchObject({
      code: "target_claim_invalid",
    });
    const raw = await readFile(process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH!, "utf8")
      .catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") return null;
        throw cause;
      });
    if (raw !== null) {
      const state = JSON.parse(raw);
      expect(Object.keys(state.target_claims)).toHaveLength(0);
    }
  });

  it("does not TTL-prune the only evidence for a protected target claim", async () => {
    const { readFile, writeFile } = await import("node:fs/promises");
    const first = await beginIdempotentRequest("render_visual_component", packet(original, "R43-ttl-owner"), "R43-ttl-owner");
    expect(first.action).toBe("execute");
    if (first.action !== "execute") throw Error("missing target owner");
    await completeRecordedVisual(first.context);
    const path = process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH!;
    const ledger = JSON.parse(await readFile(path, "utf8"));
    const owner = Object.values(ledger.target_claims)[0] as string;
    ledger.entries[owner].completed_at = "2000-01-01T00:00:00.000Z";
    ledger.entries[owner].updated_at = "2000-01-01T00:00:00.000Z";
    await writeFile(path, JSON.stringify(ledger));
    vi.stubEnv("NOTION_MCP_IDEMPOTENCY_TTL_MS", "1");
    const unrelated = { ...original, props: { ...original.props, component_id: "new-component" } };
    expect((await beginIdempotentRequest("render_visual_component", packet(unrelated, "R43-unrelated"), "R43-unrelated")).action)
      .toBe("execute");
    const persisted = JSON.parse(await readFile(path, "utf8"));
    expect(persisted.entries[owner]).toBeDefined();
    expect((await beginIdempotentRequest("render_visual_component", packet(original, "R43-ttl-owner"), "R43-ttl-owner")).action)
      .toBe("deduplicated");
  });
  it("persists only hashed target claims inside the incumbent ledger", async () => {
    const { readFile } = await import("node:fs/promises");
    const first = await beginIdempotentRequest("render_visual_component", packet(original, "R43-hash"), "R43-hash");
    expect(first.action).toBe("execute");
    const file = process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH!;
    const raw = await readFile(file, "utf8");
    const ledger = JSON.parse(raw);
    expect(Object.keys(ledger.target_claims)).toHaveLength(1);
    expect(Object.keys(ledger.target_claims)[0]).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(Object.values(ledger.target_claims)[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(raw).not.toContain("case-overview");
    expect(raw).not.toContain(PAGE);
  });
});
describe("R43 HTML multi-step protected checkpoint recovery", () => {
  const PAGE = "3ab5030f-c6e5-801e-b170-cd93167dd607";
  const visual = {
    component_type: "kpi_card",
    props: { component_id: "phase-kpi", cards: [{ label: "Verified", value: 3 }] },
    attach_to_page_id: PAGE,
  };
  const FILE_ID = "77ceffb9-98b2-44e9-a4b3-4078eb30fd35";
  const BLOCK_ID = "b18bd0fd-236e-49cc-8a7f-2cc9b2d712dd";

  it("fsyncs create, send and embed-append responses in the incumbent ledger", async () => {
    vi.stubEnv("NOTION_ALLOW_HTML_EMBEDS", "true");
    stub.fileUploads.create.mockReset().mockResolvedValue({ id: FILE_ID, status: "pending" });
    stub.fileUploads.send.mockReset().mockResolvedValue({ id: FILE_ID, status: "uploaded", content_type: "text/html" });
    stub.blocks.children.append.mockReset().mockResolvedValue({ results: [{ id: BLOCK_ID, type: "embed" }] });
    const result = await dispatch("render_visual_component", {
      ...visual, idempotency_key: "R43-phases-ok",
    });
    expect(result).toMatchObject({
      ok: true, idempotency_receipt: { decision: "accepted", durable: true },
    });
    const { readFile } = await import("node:fs/promises");
    const ledger = JSON.parse(await readFile(process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH!, "utf8"));
    const entries = Object.values(ledger.entries) as any[];
    expect(entries).toHaveLength(1);
    const phases = Object.values(entries[0].phase_progress) as any[];
    expect(phases.map(p => [p.phase, p.status])).toEqual([
      ["file_upload.create", "response_verified"],
      ["file_upload.send", "response_verified"],
      ["file_upload.embed_append", "response_verified"],
    ]);
    expect(phases[0].file_upload_id).toBe(FILE_ID);
    expect(phases[2].block_id).toBe(BLOCK_ID);
    expect(stub.fileUploads.create).toHaveBeenCalledTimes(1);
    expect(stub.blocks.children.append).toHaveBeenCalledTimes(1);
  });

  it("keeps a lost send response STARTED and prevents a new-key bypass/replay", async () => {
    vi.stubEnv("NOTIONNOW_RESUME_DEPLOYMENT_SHA256", "a".repeat(64));
    vi.stubEnv("NOTION_ALLOW_HTML_EMBEDS", "true");
    stub.fileUploads.create.mockReset().mockResolvedValue({ id: FILE_ID, status: "pending" });
    stub.fileUploads.send.mockReset().mockRejectedValueOnce(new Error("lost provider response"));
    stub.blocks.children.append.mockReset();
    const first = await dispatch("render_visual_component", {
      ...visual, idempotency_key: "R43-phases-lost",
    });
    expect(first).toMatchObject({
      ok: false, error: { code: "upload_outcome_unknown" },
      idempotency_receipt: { decision: "indeterminate", durable: false },
    });
    const { getReceiptById } = await import("../src/dispatch/protected-idempotency.js");
    const receipt = await getReceiptById((first as any).idempotency_receipt.receipt_id);
    expect(receipt).toMatchObject({ ok: true, data: { recovery: {
      classification: "native_reconciliation_required",
      unresolved_provider_phase_indices: [2],
      observed_provider_response_phase_indices: [1],
    } } });
    const second = await dispatch("render_visual_component", {
      ...visual, idempotency_key: "R43-phases-bypass",
    });
    expect(second).toMatchObject({ ok: false, error: {
      code: "target_reconciliation_required",
    } });
    expect(stub.fileUploads.create).toHaveBeenCalledTimes(1);
    expect(stub.fileUploads.send).toHaveBeenCalledTimes(1);
    expect(stub.blocks.children.append).not.toHaveBeenCalled();
  });
});