import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardWidgetReceipts, type LedgerOptions } from "../src/coordination/dashboard-widget-receipts.js";
import { fingerprintWidgetIntent, parseWidgetReceiptScope } from "../src/coordination/widget-identity.js";
import { canonicalId, MAX_MUTATION_FRAME_BYTES, MUTATION_OPERATION, parseMutationFrame, type WidgetIntent } from "../src/protected-mutation-service/protocol.js";
import { createMutationHandler, type AuthenticatedPipePeer, type ServiceProvider } from "../src/protected-mutation-service/service.js";
import { createServiceOwnedNotionProvider } from "../src/protected-mutation-service/notion-provider.js";

const uid = () => canonicalId(randomUUID())!;
const workspace = uid(), principal = uid(), dashboard = uid(), source = uid(), providerId = uid();
const identity = { object: "user", type: "bot", id: principal, bot: { workspace_id: workspace } };
const scope = parseWidgetReceiptScope(identity);
const peer: AuthenticatedPipePeer = { transport: "windows_named_pipe", remote: false, sid: "S-1-5-80-100-200-300-400-500" };
const payload: WidgetIntent = { view_id: dashboard, data_source_id: source, name: "Approved table", type: "table" };
const fingerprint = (intent: WidgetIntent) => fingerprintWidgetIntent(intent).fingerprint.sha256;
const envelope = (intent = payload) => ({ version: 1, operation: MUTATION_OPERATION,
  payload: intent, idempotency_key: fingerprint(intent), correlation_id: uid() });
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8");
const policy = () => ({ gatewaySid: peer.sid, workspaceId: workspace, principalId: principal,
  dashboardId: dashboard, dataSourceId: source, approvedIntentFingerprints: [fingerprint(payload)] });
const fake = (overrides: Partial<ServiceProvider> = {}) => ({ identity: vi.fn(async () => identity),
  createWidget: vi.fn(async () => providerId), verifyWidget: vi.fn(async () => true), ...overrides });

describe("protected mutation service", () => {
  let dir: string, config: LedgerOptions;
  const ledgers: DashboardWidgetReceipts[] = [];
  beforeEach(() => {
    dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "protected-service-")));
    config = { databasePath: path.join(dir, "receipt.sqlite"), verifyLocalPath: file => path.dirname(file) === dir,
      verifyScope: s => s.workspaceId === scope.workspaceId && s.principalId === scope.principalId };
  });
  afterEach(() => {
    for (const ledger of ledgers.splice(0)) ledger.close();
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks(); vi.unstubAllGlobals();
  });
  function open(initialize = false) {
    const r = DashboardWidgetReceipts.open({ ...config, mode: initialize ? "initialize" : "open" });
    if (r.kind !== "opened") throw Error("ledger open failed");
    ledgers.push(r.ledger); return r.ledger;
  }
  function handler(ledger: DashboardWidgetReceipts, provider: ServiceProvider) {
    return createMutationHandler({ policy: policy(), ledger, provider, timeoutMs: 1000 });
  }
  it("strictly rejects unknown/duplicate keys, malformed UTF-8, oversize, and mismatched key", () => {
    const req = envelope();
    expect(parseMutationFrame(bytes(req))).toEqual(req);
    for (const item of [{ ...req, version: 2 }, { ...req, provider_ack: providerId },
      { ...req, principal_id: principal }, { ...req, credential: "fake" }, { ...req, callback: "fake" },
      { ...req, idempotency_key: "a".repeat(64) }, { ...req, correlation_id: "0".repeat(32) },
      { ...req, payload: { ...payload, filter: {} } }, { ...req, payload: { ...payload, type: "dashboard" } }]) {
      expect(parseMutationFrame(bytes(item))).toBeUndefined();
    }
    expect(parseMutationFrame(Buffer.from(JSON.stringify(req).replace('"version":1', '"version":1,"version":1')))).toBeUndefined();
    expect(parseMutationFrame(Buffer.from(" " + JSON.stringify(req)))).toBeUndefined();
    expect(parseMutationFrame(Buffer.from([255]))).toBeUndefined();
    expect(parseMutationFrame(Buffer.alloc(MAX_MUTATION_FRAME_BYTES + 1))).toBeUndefined();
  });
  it("rejects missing, remote, wrong-SID and wrong-transport peers before any provider call", async () => {
    const provider = fake(), run = handler(open(true), provider);
    for (const p of [undefined, { ...peer, remote: true }, { ...peer, sid: "S-1-5-80-1-2-3-4-5" },
      { ...peer, transport: "tcp" } as unknown as AuthenticatedPipePeer]) {
      expect((await run(p, bytes(envelope()))).result).toEqual({ kind: "hold", reason: "unauthorized_peer" });
    }
    expect(provider.identity).not.toHaveBeenCalled();
    expect(provider.createWidget).not.toHaveBeenCalled();
  });
  it("rejects unapproved target, source and exact intent before provider access", async () => {
    const provider = fake(), run = handler(open(true), provider);
    for (const intent of [{ ...payload, view_id: uid() }, { ...payload, data_source_id: uid() }, { ...payload, name: "Other" }])
      expect((await run(peer, bytes(envelope(intent)))).result).toEqual({ kind: "hold", reason: "policy_denied" });
    expect(provider.identity).not.toHaveBeenCalled();
  });
  it("requires actual provider identity, not wire assertions", async () => {
    const provider = fake({ identity: vi.fn(async () => ({ ...identity, id: uid() })) });
    expect((await handler(open(true), provider)(peer, bytes(envelope()))).result).toEqual({ kind: "hold", reason: "identity_mismatch" });
    expect(provider.createWidget).not.toHaveBeenCalled();
  });
  it("bounds identity outage and late identity resolution cannot trigger a CREATE", async () => {
    let finish!: (value: unknown) => void;
    const provider = fake({ identity: vi.fn(() => new Promise<unknown>(resolve => { finish = resolve; })) });
    const run = createMutationHandler({ policy: policy(), ledger: open(true), provider, timeoutMs: 20 });
    expect((await run(peer, bytes(envelope()))).result).toEqual({ kind: "hold", reason: "identity_unavailable" });
    finish(identity);
    await Promise.resolve();
    expect(provider.createWidget).not.toHaveBeenCalled();
  });
  it("rejects unavailable ledger before provider access", async () => {
    const provider = fake();
    const run = createMutationHandler({ policy: policy(), ledger: undefined as unknown as DashboardWidgetReceipts, provider });
    expect((await run(peer, bytes(envelope()))).result).toEqual({ kind: "hold", reason: "service_unavailable" });
    expect(provider.identity).not.toHaveBeenCalled();
  });
  it("fences concurrent service requests across independent ledger connections", async () => {
    let entered!: () => void, finish!: (id: string) => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const provider = fake({ createWidget: vi.fn(() => new Promise<string>(resolve => { finish = resolve; entered(); })) });
    const first = handler(open(true), provider)(peer, bytes(envelope()));
    await started;
    expect((await handler(open(), provider)(peer, bytes(envelope()))).result).toMatchObject({ kind: "hold", state: "CALL_STARTED" });
    finish(providerId);
    expect((await first).result).toMatchObject({ kind: "verified" });
    expect(provider.createWidget).toHaveBeenCalledTimes(1);
  });
  it("calls service-owned provider; a new correlation cannot replay after reopening the ledger", async () => {
    const provider = fake(), first = open(true), req = envelope();
    expect(await handler(first, provider)(peer, bytes(req))).toEqual({
      correlation_id: req.correlation_id, result: { kind: "verified", state: "VERIFIED", providerId } });
    expect(provider.createWidget).toHaveBeenCalledExactlyOnceWith(payload);
    expect(provider.verifyWidget).toHaveBeenCalledExactlyOnceWith(providerId, payload);
    first.close(); ledgers.splice(ledgers.indexOf(first), 1);
    expect((await handler(open(), provider)(peer, bytes(envelope()))).result).toMatchObject({ kind: "hold", state: "VERIFIED", providerId });
    expect(provider.createWidget).toHaveBeenCalledTimes(1);
  });
  it("persists unknown outcome without replay or leaking raw provider error", async () => {
    const provider = fake({ createWidget: vi.fn(async () => { throw Error("private provider error"); }) });
    const first = open(true);
    const r = await handler(first, provider)(peer, bytes(envelope()));
    expect(r.result).toMatchObject({ kind: "hold", state: "AMBIGUOUS" });
    expect(JSON.stringify(r)).not.toContain("private provider");
    first.close(); ledgers.splice(ledgers.indexOf(first), 1);
    expect((await handler(open(), provider)(peer, bytes(envelope()))).result).toMatchObject({ kind: "hold", state: "AMBIGUOUS" });
    expect(provider.createWidget).toHaveBeenCalledTimes(1);
  });
  it("keeps ACK with pending verification without another CREATE", async () => {
    const provider = fake({ verifyWidget: vi.fn(async () => false) });
    const run = handler(open(true), provider);
    for (let i=0;i<2;i++) expect((await run(peer, bytes(envelope()))).result).toMatchObject({ kind: "verification_pending", providerId });
    expect(provider.createWidget).toHaveBeenCalledTimes(1);
  });
  it("exercises actual SDK adapter against fake HTTPS transport only", async () => {
    const calls: Array<{ method?: string; redirect?: RequestRedirect }> = [];
    let created = false;
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string, init?: RequestInit) => {
      const route = new URL(input).pathname; calls.push({ method: init?.method, redirect: init?.redirect });
      let data: unknown;
      if (route === "/v1/users/me") data = identity;
      else if (route === "/v1/views" && init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual(payload); created = true; data = { id: providerId };
      } else if (route === "/v1/views/" + providerId) data = { id: providerId, dashboard_view_id: dashboard,
        data_source_id: source, name: payload.name, type: payload.type };
      else if (route === "/v1/views/" + dashboard) data = { id: dashboard, type: "dashboard",
        configuration: { rows: created ? [{ widgets: [{ view_id: providerId }] }] : [] } };
      else throw Error("unexpected fake route");
      return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
    }));
    const r = await handler(open(true), createServiceOwnedNotionProvider("fake-not-live"))(peer, bytes(envelope()));
    expect(r.result).toEqual({ kind: "verified", state: "VERIFIED", providerId });
    expect(calls.filter(c => c.method === "POST")).toHaveLength(1);
    expect(calls.every(c => c.redirect === "error")).toBe(true);
  });
  it("SDK 500 response is HOLD, with one fake POST and no retries", async () => {
    let posts=0;
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string, init?: RequestInit) => {
      if (new URL(input).pathname === "/v1/users/me") return new Response(JSON.stringify(identity), { status: 200 });
      if (new URL(input).pathname === "/v1/views/" + dashboard) return new Response(JSON.stringify({ id: dashboard, type: "dashboard", configuration: { rows: [] } }), { status: 200 });
      if (init?.method === "POST") { posts++; return new Response(JSON.stringify({ object: "error", code: "internal_server_error", message: "fake" }), { status: 500 }); }
      throw Error("unexpected fake route");
    }));
    const run = handler(open(true), createServiceOwnedNotionProvider("fake-not-live"));
    for (let i=0;i<2;i++) expect((await run(peer, bytes(envelope()))).result).toMatchObject({ kind: "hold", state: "AMBIGUOUS" });
    expect(posts).toBe(1);
  });
});
