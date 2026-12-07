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
};
vi.mock("../src/services/notion.js", () => ({ getClient: async () => stub }));

const request = {
  view_id: "dash-protected-key",
  data_source_id: "source-protected-key",
  name: "Keyed Widget",
  type: "table" as const,
};

let ledgerDir: string | undefined;

beforeAll(async () => { await initOperations(); });
beforeEach(async () => {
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