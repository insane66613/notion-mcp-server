import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CallerKeyBindings, DashboardWidgetReceipts } from "../src/coordination/dashboard-widget-receipts.js";
import { fingerprintWidgetIntent } from "../src/coordination/widget-identity.js";
import { createProtectedMutationClient } from "../src/coordination/protected-mutation-client.js";
import { canonicalGatewayWidgetIntent, canonicalTypedGatewayWidgetRequest, type WidgetIntent } from "../src/protected-mutation-service/protocol.js";
import { createMutationHandler } from "../src/protected-mutation-service/service.js";
import { createGatewayFrameHandler } from "./fixtures/pr39-legacy-gateway-wire.js";
import { createServiceOwnedNotionProvider } from "../src/protected-mutation-service/notion-provider.js";
import { inspectDashboardLayout, widgetSettingsMatch } from "../src/protected-mutation-service/legacy-widget-readback.js";

const uid = () => randomUUID().replace(/-/g, "");
const workspaceId = uid(), principalId = uid(), dashboardId = uid(), dataSourceId = uid(), providerId = uid();
const peer = { transport: "windows_named_pipe" as const, remote: false, sid: "S-1-5-80-100-200-300-400-500" };
const identity = { object: "user", type: "bot", id: principalId, bot: { workspace_id: workspaceId } };
const base: WidgetIntent = { view_id: dashboardId, data_source_id: dataSourceId, name: "Legacy table", type: "table" };
const advanced: WidgetIntent = { ...base, placement: { type: "new_row", row_index: 0 },
  filter: { property: "Status", status: { equals: "Open" } }, sorts: [{ property: "Status", direction: "ascending" }],
  quick_filters: { Status: { status: { equals: "Open" } } }, configuration: { type: "table", properties: [{ property_id: "Status", visible: true }] } };
const props = { Status: { id: "s%3A1", type: "status" } };
const response = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
const parent = (rows: string[][]) => ({ id: dashboardId, type: "dashboard", configuration: { rows: rows.map(row => ({ widgets: row.map(view_id => ({ view_id })) })) } });
const saved = (intent: WidgetIntent, changes: Record<string, unknown> = {}) => ({ id: providerId, dashboard_view_id: dashboardId, data_source_id: dataSourceId, name: intent.name, type: intent.type,
  ...(intent.filter !== undefined ? { filter: { property: "s:1", status: { equals: "Open" } } } : {}),
  ...(intent.sorts !== undefined ? { sorts: [{ property: "s:1", direction: "ascending" }] } : {}),
  ...(intent.quick_filters !== undefined ? { quick_filters: { "s:1": { status: { equals: "Open" } } } } : {}),
  ...(intent.configuration !== undefined ? { configuration: { type: "table", properties: [{ property_id: "s:1", visible: true, property_name: "Status" }] } } : {}), ...changes });

afterEach(() => vi.unstubAllGlobals());
function fixture(intent: WidgetIntent, opts: { layout?: unknown; member?: unknown; after?: unknown; drift?: Record<string, unknown>; source?: unknown; delay?: Promise<unknown>; timeout?: number; typed?: boolean; schemaDrift?: boolean } = {}) {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "legacy-worker-")));
  const opened = DashboardWidgetReceipts.open({ databasePath: path.join(dir, "receipt.sqlite"), mode: "initialize", verifyLocalPath: f => path.dirname(f) === dir, verifyScope: s => s.workspaceId === workspaceId && s.principalId === principalId });
  if (opened.kind !== "opened") throw Error("ledger open failed");
  const binding = opts.typed ? CallerKeyBindings.open({ databasePath: path.join(dir, "caller.sqlite"), mode: "initialize", verifyLocalPath: f => path.dirname(f) === dir, verifyScope: s => s.workspaceId === workspaceId && s.principalId === principalId }) : undefined;
  if (binding && binding.kind !== "opened") throw Error("binding open failed");
  let posts = 0, sourceReads = 0, drift = opts.drift ?? {};
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: URL | string, init?: RequestInit) => {
    const route = new URL(input).pathname;
    expect(init?.redirect).toBe("error");
    if (route === "/v1/users/me") return response(identity);
    if (route === "/v1/views" && init?.method === "POST") { posts++; sent.push(JSON.parse(String(init.body))); return response({ id: providerId }); }
    if (route === "/v1/views/" + dashboardId) {
      if (!posts && opts.delay) return response(await opts.delay);
      return response(posts ? opts.after ?? parent([[providerId]]) : opts.layout ?? parent([]));
    }
    if (route === "/v1/data_sources/" + dataSourceId) {
      sourceReads++;
      return response(opts.source ?? { id: dataSourceId, properties: opts.schemaDrift && sourceReads > 1 ? { Status: { id: "s%3A1", type: "select" } } : props });
    }
    if (route === "/v1/views/" + providerId) return response(saved(intent, drift));
    if (route.startsWith("/v1/views/")) return response(opts.member);
    throw Error("unexpected fake route");
  }));
  const fingerprint = fingerprintWidgetIntent(intent).fingerprint.sha256;
  const handler = createMutationHandler({ policy: { gatewaySid: peer.sid, workspaceId, principalId, dashboardId, dataSourceId, approvedIntentFingerprints: [fingerprint] }, ledger: opened.ledger, callerKeys: binding?.kind === "opened" ? binding.store : undefined, provider: createServiceOwnedNotionProvider("fake-not-live"), timeoutMs: opts.timeout ?? 2000 });
  const frame = createGatewayFrameHandler(handler);
  const client = createProtectedMutationClient(r => frame(peer, Buffer.from(JSON.stringify(r))), 5000);
  return { run: () => client("ensure_dashboard_widget", intent, fingerprint), runCreate: () => client("create_view", intent, fingerprint), runTyped: (raw: unknown, key = "legacy-typed-key") => client("ensure_dashboard_widget", raw, key), posts: () => posts, sent, setDrift: (d: Record<string, unknown>) => { drift = d; }, inspect: () => opened.ledger.inspect({ workspaceId, principalId }, fingerprintWidgetIntent(intent).key), dispose() { if (binding?.kind === "opened") binding.store.close(); opened.ledger.close(); rmSync(dir, { recursive: true, force: true }); } };
}

describe("worker-owned resolved legacy Dashboard contracts", () => {
  it("adopts a fully verified existing Dashboard widget without any CREATE, then reuses its durable receipt", async () => {
    const f = fixture(base, { layout: parent([[providerId]]), member: saved(base) });
    try {
      expect(await f.run()).toMatchObject({ ok: true, data: { action: "existing", verified: true } });
      expect(f.posts()).toBe(0);
      expect(f.inspect()).toMatchObject({ kind: "observed", receipt: { state: "VERIFIED", providerId } });
      expect(await f.run()).toMatchObject({ ok: true, data: { action: "existing", verified: true } });
      expect(f.posts()).toBe(0);
    } finally { f.dispose(); }
  });
  it("never adopts drifted same-name widgets or converts create_view into an implicit ensure", async () => {
    const bad = fixture(base, { layout: parent([[providerId]]), drift: { data_source_id: uid() } });
    try {
      expect(await bad.run()).toMatchObject({ ok: false, error: { code: "dashboard_widget_conflict", send_state: "not_sent" } });
      expect(bad.inspect()).toMatchObject({ kind: "observed", receipt: { state: "PREPARED" } });
      expect(bad.posts()).toBe(0);
    } finally { bad.dispose(); }
    const create = fixture(base, { layout: parent([[providerId]]), member: saved(base) });
    try {
      expect(await create.runCreate()).toMatchObject({ ok: false, error: { code: "dashboard_widget_conflict", send_state: "not_sent" } });
      expect(create.posts()).toBe(0);
    } finally { create.dispose(); }
  });
  it("preserves placement, raw filters, sorts, quick filters and configuration, checks native aliases and reuses only verified receipts", async () => {
    const f = fixture(advanced); try {
      expect(await f.run()).toMatchObject({ ok: true, data: { action: "created", verified: true } });
      expect(f.sent).toEqual([advanced]);
      expect(await f.run()).toMatchObject({ ok: true, data: { action: "existing", verified: true } });
      expect(f.posts()).toBe(1);
      f.setDrift({ filter: { property: "s:1", status: { equals: "Closed" } } });
      expect(await f.run()).toMatchObject({ ok: false, error: { send_state: "sent_outcome_unknown" } });
      expect(f.posts()).toBe(1);
    } finally { f.dispose(); }
  });
  it("refuses full Dashboard and invalid/full row placement without a POST", async () => {
    const rows = Array.from({ length: 3 }, () => Array.from({ length: 4 }, uid));
    for (const [intent, layout, code] of [[base, parent(rows), "dashboard_full"], [{ ...base, placement: { type: "existing_row", row_index: 0 } }, parent([rows[0]]), "dashboard_row_full"], [{ ...base, placement: { type: "new_row", row_index: 2 } }, parent([]), "invalid_dashboard_row"]] as const) {
      const f = fixture(intent as WidgetIntent, { layout }); try {
        expect(await f.run()).toMatchObject({ ok: false, error: { code, send_state: "not_sent", retryable: false } });
        expect(f.inspect()).toMatchObject({ kind: "observed", receipt: { state: "PREPARED" } });
        expect(f.posts()).toBe(0);
      } finally { f.dispose(); }
    }
  });
  it("refuses same-name native widget without adopting or creating it", async () => {
    const other = uid(); const f = fixture(base, { layout: parent([[other]]), member: { id: other, dashboard_view_id: dashboardId, name: " LEGACY TABLE " } });
    try { expect(await f.run()).toMatchObject({ ok: false, error: { code: "dashboard_widget_conflict", send_state: "not_sent" } }); expect(f.posts()).toBe(0); }
    finally { f.dispose(); }
  });
  it("refuses unavailable or mismatched source schema before mutation", async () => {
    const f = fixture(advanced, { source: { id: uid(), properties: props } }); try {
      expect(await f.run()).toMatchObject({ ok: false, error: { code: "view_filter_schema_unavailable", send_state: "not_sent" } }); expect(f.posts()).toBe(0);
    } finally { f.dispose(); }
  });
  it("holds a wrong placement or drift after POST, never creating again", async () => {
    for (const opts of [{ after: parent([[], [providerId]]) }, { drift: { filter: { property: "s:1", status: { equals: "Closed" } } } }]) {
      const f = fixture(advanced, opts); try {
        for (let i=0;i<2;i++) expect(await f.run()).toMatchObject({ ok: false, error: { send_state: "sent_outcome_unknown" } });
        expect(f.inspect()).toMatchObject({ kind: "observed", receipt: { state: "PROVIDER_ACK" } }); expect(f.posts()).toBe(1);
      } finally { f.dispose(); }
    }
  });
  it("does not CREATE after a late preflight read", async () => {
    let resolve!: (v: unknown) => void; const delay = new Promise(r => { resolve = r; });
    const f = fixture(base, { delay, timeout: 35 }); try {
      expect(await f.run()).toMatchObject({ ok: false, error: { code: "dashboard_layout_unavailable", send_state: "not_sent" } });
      resolve(parent([])); await new Promise(r => setTimeout(r, 30)); expect(f.posts()).toBe(0);
      expect(f.inspect()).toMatchObject({ kind: "observed", receipt: { state: "PREPARED" } });
    } finally { f.dispose(); }
  });
  it("rejects malformed layout, duplicate membership and unsupported raw request fields", () => {
    expect(inspectDashboardLayout(parent([[providerId], [providerId]]), dashboardId)).toMatchObject({ ok: false });
    expect(inspectDashboardLayout({ id: dashboardId, type: "dashboard", configuration: { rows: [{}] } }, dashboardId)).toMatchObject({ ok: false });
    for (const intent of [{ ...base, filter: {} }, { ...base, placement: { type: "existing_row" } }, { ...base, type: "dashboard" }, { ...base, where: { Status: "Open" } }, { ...base, configuration: { type: "board" } }])
      expect(canonicalGatewayWidgetIntent("create_view", intent)).toBeUndefined();
    expect(widgetSettingsMatch({ filter: { property: "Status", status: { equals: "Closed" } } }, base)).toBe(false);
  });
});
describe("worker-owned typed filter resolution", () => {
  const { filter: _filter, ...rest } = advanced;
  const raw = { ...rest, where: { Status: "Open" } };
  it("compiles typed status with the actual source schema and binds raw/resolved fingerprints and caller key", async () => {
    const f = fixture(advanced, { typed: true }); try {
      expect(await f.runTyped(raw)).toMatchObject({ ok: true, data: { action: "created", verified: true } });
      expect(f.sent).toEqual([advanced]);
      expect(await f.runTyped(raw)).toMatchObject({ ok: true, data: { action: "existing", verified: true } });
      expect(await f.runTyped({ ...raw, where: { Status: "Closed" } })).toMatchObject({ ok: false, error: { send_state: "not_sent" } });
      expect(f.posts()).toBe(1);
    } finally { f.dispose(); }
  });
  it("fails closed if source schema changes between resolution and admission", async () => {
    const f = fixture(advanced, { typed: true, schemaDrift: true }); try {
      expect(await f.runTyped(raw)).toMatchObject({ ok: false, error: { code: "view_filter_schema_unavailable", send_state: "not_sent" } });
      expect(f.posts()).toBe(0);
      expect(f.inspect()).toMatchObject({ kind: "observed", receipt: { state: "PREPARED" } });
    } finally { f.dispose(); }
  });
  it("refuses unknown source properties, simultaneous raw filter and where, and missing binding authority", async () => {
    const f = fixture(advanced, { typed: true }); try {
      expect(await f.runTyped({ ...raw, where: { Missing: "Open" } })).toMatchObject({ ok: false, error: { send_state: "not_sent" } });
      expect(await f.runTyped({ ...raw, filter: null })).toMatchObject({ ok: false, error: { send_state: "not_sent" } });
      expect(f.posts()).toBe(0);
    } finally { f.dispose(); }
    const unavailable = fixture(advanced); try { expect(await unavailable.runTyped(raw)).toMatchObject({ ok: false }); expect(unavailable.posts()).toBe(0); }
    finally { unavailable.dispose(); }
  });
  it("rejects retargeted raw fingerprint witness and legacy receipt-only success", async () => {
    const request = canonicalTypedGatewayWidgetRequest("ensure_dashboard_widget", raw)!;
    for (const extra of [{ receipt_id: randomUUID() }, { request_fingerprint: "f".repeat(64), resolved_intent: advanced, receipt_fingerprint: fingerprintWidgetIntent(advanced).fingerprint.sha256, caller_key_bound: true },
      { request_fingerprint: request.requestFingerprint, resolved_intent: { ...advanced, view_id: uid() }, receipt_fingerprint: fingerprintWidgetIntent(advanced).fingerprint.sha256, caller_key_bound: true }]) {
      const client = createProtectedMutationClient(async r => ({ version: 1, operation: r.operation, correlation_id: r.correlation_id, idempotency_key: r.idempotency_key, state: "settled", ...extra,
        result: { ok: true, data: { action: "created", verified: true, widget: { id: randomUUID(), name: advanced.name, type: advanced.type, dashboard_view_id: dashboardId, data_source_id: dataSourceId } } } }));
      expect(await client("ensure_dashboard_widget", raw, "typed-test-key")).toMatchObject({ ok: false, error: { send_state: "sent_outcome_unknown" } });
    }
  });
});