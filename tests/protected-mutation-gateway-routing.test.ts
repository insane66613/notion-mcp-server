import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initOperations } from "../src/operations/index.js";
import { dispatch } from "../src/dispatch/index.js";
import { getOperation } from "../src/operations/registry.js";
import {
  createProtectedMutationClient, sanitizeProtectedMutationPayload,
  type ProtectedMutationRequest,
} from "../src/coordination/protected-mutation-client.js";
import { guardedDashboardWidgetCreate, getProtectedDashboardWidgetLedger } from "../src/coordination/widget-runtime-attestation.js";

const h = vi.hoisted(() => ({
  route: vi.fn(),
  transport: vi.fn(),
  getClient: vi.fn(),
  create: vi.fn(),
  retrieve: vi.fn(),
}));
vi.mock("../src/coordination/protected-mutation-client.js", async original => ({
  ...await original<typeof import("../src/coordination/protected-mutation-client.js")>(),
  gatewayProtectedMutationClient: h.route,
}));
vi.mock("../src/services/notion.js", () => ({ getClient: h.getClient }));

const dashboard = "11111111-1111-4111-8111-111111111111";
const source = "22222222-2222-4222-8222-222222222222";
const widgetId = "33333333-3333-4333-8333-333333333333";
const receipt = "44444444-4444-4444-8444-444444444444";
const key = "stable-widget-1";
const widget = { view_id: dashboard, data_source_id: source, name: "Example", type: "table" };
const manifest = {
  dashboard_id: "sample", title: "Sample", target_page_id: dashboard,
  visuals: [],
  native_views: [{ id: "v1", name: "Example", mode: "dashboard_widget", dashboard_view_id: dashboard,
    data_source_id: source, type: "table" }],
};
const reply = (request: ProtectedMutationRequest, result: unknown) => ({
  version: 1, operation: request.operation, idempotency_key: request.idempotency_key,
  correlation_id: request.correlation_id, state: "settled", receipt_id: receipt, result,
});
const originalStatePath = process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH;
beforeAll(async () => { await initOperations(); });
beforeEach(() => {
  delete process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH;
  vi.resetAllMocks();
  h.route.mockImplementation(createProtectedMutationClient());
  h.getClient.mockResolvedValue({ views: { create: h.create, retrieve: h.retrieve } });
});
afterEach(() => {
  if (originalStatePath === undefined) delete process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH;
  else process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH = originalStatePath;
});

describe("protected worker gateway routing", () => {
  it.each([
    ["create_view", widget],
    ["ensure_dashboard_widget", widget],
    ["create_view", { database_id: dashboard, data_source_id: source, name: "Dashboard", type: "dashboard" }],
    ["apply_dashboard_manifest", { manifest }],
    ["apply_dashboard_manifest", { manifest: { ...manifest, native_views: [
      { id: "v1", name: "Linked", mode: "linked_database", data_source_id: source, type: "table" },
    ], banner_callout: { text: "No partial write" } } }],
  ])("holds %s with no local provider when service unavailable", async (operation, payload) => {
    expect(await dispatch(operation, { ...payload, idempotency_key: key })).toMatchObject({
      ok: false, error: { code: "protected_mutation_worker_unavailable", send_state: "not_sent" },
    });
    expect(h.getClient).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });
  it("routes mixed batch once, never runs local handlers or rollback", async () => {
    h.route.mockImplementation(createProtectedMutationClient(h.transport));
    h.transport.mockImplementation(async (request: ProtectedMutationRequest) => reply(request, {
      ok: true, summary: { total: 2, succeeded: 2, failed: 0 },
      results: [{ index: 0, ok: true, data: { id: widgetId } }, { index: 1, ok: true, data: { id: widgetId } }],
    }));
    const result = await dispatch("create_view", {
      items: [widget, { data_source_id: source, database_id: dashboard, name: "Ordinary", type: "table" }],
      atomic: true, idempotency_key: key,
    });
    expect(result).toMatchObject({ ok: true, summary: { total: 2, succeeded: 2 } });
    expect(h.transport).toHaveBeenCalledTimes(1);
    expect(h.transport.mock.calls[0][0]).toMatchObject({
      version: 1, operation: "create_view", idempotency_key: key, payload: { atomic: true, items: expect.any(Array) },
      correlation_id: expect.any(String),
    });
    expect(h.getClient).not.toHaveBeenCalled();
  });
  it("strips caller authority metadata and binds the service response to its request", async () => {
    h.route.mockImplementation(createProtectedMutationClient(h.transport));
    h.transport.mockImplementation(async (request: ProtectedMutationRequest) => reply(request, { ok: true, data: { id: widgetId } }));
    expect(await dispatch("create_view", { ...widget, idempotency_key: key,
      principal: "claimed", credential: "claimed", provider_ack: "claimed", correlation_id: "claimed" })).toMatchObject({
      ok: true, data: { id: widgetId },
    });
    const request = h.transport.mock.calls[0][0] as ProtectedMutationRequest;
    expect(Object.keys(request).sort()).toEqual(["correlation_id", "idempotency_key", "operation", "payload", "version"]);
    expect(request.correlation_id).not.toBe("claimed");
    expect(request.payload).toEqual(widget);
    expect(h.getClient).not.toHaveBeenCalled();
  });
  it("rejects missing/inherited/accessor keys and fake dry_run on create_view", async () => {
    const accessor = { ...widget, get idempotency_key() { throw new Error("getter must not run"); } };
    const inherited = Object.assign(Object.create({ idempotency_key: key }), widget);
    for (const value of [{ ...widget, dry_run: true }, accessor, inherited]) {
      expect(await dispatch("create_view", value)).toMatchObject({ ok: false });
    }
    expect(h.route).not.toHaveBeenCalled();
    expect(h.getClient).not.toHaveBeenCalled();
  });
  it("blocks direct handler and old callback adapter without provider reads or CREATE", async () => {
    for (const [operation, payload] of [["create_view", widget], ["ensure_dashboard_widget", widget],
      ["apply_dashboard_manifest", { manifest }]] as const) {
      const def = getOperation(operation)!;
      expect(await def.handler(def.schema.parse(payload))).toMatchObject({
        ok: false, error: { code: "protected_mutation_worker_required", send_state: "not_sent" },
      });
    }
    const callback = vi.fn();
    const provider = { users: { me: vi.fn() } };
    expect(getProtectedDashboardWidgetLedger(dashboard)).toBeUndefined();
    expect(await guardedDashboardWidgetCreate({
      client: provider as never, ledger: {} as never, intent: widget,
      create: callback, verify: callback, onProviderAck: callback,
    })).toEqual({ kind: "hold", reason: "ledger_unavailable" });
    expect(provider.users.me).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
    expect(h.getClient).not.toHaveBeenCalled();
  });
  it("preserves dry-run compiler inspection without invoking the service", async () => {
    expect(await dispatch("apply_dashboard_manifest", { manifest, dry_run: true })).toMatchObject({
      ok: true, data: { dry_run: true },
    });
    expect(h.route).not.toHaveBeenCalled();
    expect(h.getClient).not.toHaveBeenCalled();
  });
  it("protects ordinary create_view in protected runtime and refuses atomic linked creates", async () => {
    process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH = "TEST-ONLY-NOT-OPENED";
    expect(await dispatch("create_view", {
      database_id: dashboard, data_source_id: source, name: "Ordinary", type: "table", idempotency_key: key,
    })).toMatchObject({ ok: false, error: { code: "protected_mutation_worker_unavailable" } });
    expect(await dispatch("create_view", { items: [{
      data_source_id: source, name: "Linked", type: "table", create_database: { parent: { type: "page_id", page_id: dashboard } },
    }], atomic: true, idempotency_key: key })).toMatchObject({ ok: false, error: { code: "atomic_linked_database_unsupported" } });
    expect(h.getClient).not.toHaveBeenCalled();
  });
});

describe("protected mutation transport", () => {
  it.each(["wrong-correlation", "wrong-key", "wrong-operation", "no-receipt", "hold", "ack-only", "throw"])(
    "does not replay or accept %s", async mode => {
      const transport = vi.fn(async (request: ProtectedMutationRequest) => {
        const response = reply(request, { ok: true, data: { id: widgetId } });
        if (mode === "throw") throw new Error("transport lost");
        if (mode === "wrong-correlation") return { ...response, correlation_id: "different" };
        if (mode === "wrong-key") return { ...response, idempotency_key: "different" };
        if (mode === "wrong-operation") return { ...response, operation: "ensure_dashboard_widget" };
        if (mode === "no-receipt") return { ...response, receipt_id: undefined };
        if (mode === "hold") return { ...response, state: "hold" };
        return { ...response, result: { ok: true, data: { provider_ack: true } } };
      });
      const result = await createProtectedMutationClient(transport)("create_view", widget, key);
      expect(result).toMatchObject({ ok: false, error: { code: "protected_mutation_outcome_unknown",
        send_state: "sent_outcome_unknown", retryable: false } });
      expect(transport).toHaveBeenCalledTimes(1);
    });
  it("times out conservatively without retry", async () => {
    const transport = vi.fn(() => new Promise(() => {}));
    expect(await createProtectedMutationClient(transport, 5)("create_view", widget, key)).toMatchObject({
      ok: false, error: { send_state: "sent_outcome_unknown" },
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it.each(["settled", "refused", "hold"])("holds contradictory or unbound pending metadata (%s)", async state => {
    const transport = vi.fn(async (request: ProtectedMutationRequest) => {
      if (state === "settled") return { ...reply(request, { ok: true, data: { id: widgetId } }), pending_provider_id: widgetId };
      if (state === "refused") return { version: 1, operation: request.operation, idempotency_key: request.idempotency_key,
        correlation_id: request.correlation_id, state, refusal_code: "not_dashboard", pending_provider_id: widgetId };
      return { version: 1, operation: request.operation, idempotency_key: request.idempotency_key,
        correlation_id: request.correlation_id, state, pending_provider_id: widgetId, receipt_fingerprint: "0".repeat(64) };
    });
    expect(await createProtectedMutationClient(transport)("create_view", widget, key)).toMatchObject({
      ok: false, error: { code: "protected_mutation_outcome_unknown", send_state: "sent_outcome_unknown", retryable: false },
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("rejects accessor, prototype and oversized payloads before transport", async () => {
    const getter = vi.fn(() => "bad");
    const invalid = [Object.defineProperty({}, "x", { get: getter, enumerable: true }),
      Object.create({ inherited: true }), { x: "a".repeat(300000) }];
    for (const input of invalid) {
      expect(() => sanitizeProtectedMutationPayload(input)).toThrow();
      expect(await createProtectedMutationClient(h.transport)("create_view", input, key)).toMatchObject({
        ok: false, error: { send_state: "not_sent" },
      });
    }
    expect(getter).not.toHaveBeenCalled();
    expect(h.transport).not.toHaveBeenCalled();
  });
});

