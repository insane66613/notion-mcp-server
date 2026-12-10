import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CallerKeyBindings, DashboardWidgetReceipts, type LedgerOptions } from "../src/coordination/dashboard-widget-receipts.js";
import { fingerprintWidgetIntent } from "../src/coordination/widget-identity.js";
import { createProtectedMutationClient } from "../src/coordination/protected-mutation-client.js";
import { createMutationHandler } from "../src/protected-mutation-service/service.js";
import { createGatewayFrameHandler } from "../src/protected-mutation-service/gateway-wire.js";

const uid = () => randomUUID().replace(/-/g, "");
const workspaceId = uid(), principalId = uid(), dashboard = uid(), source = uid(), id = randomUUID();
const scope = { workspaceId, principalId };
const intent = { view_id: dashboard, data_source_id: source, name: "Caller key table", type: "table" as const };
const alternate = { ...intent, name: "Another table" };
const fp = fingerprintWidgetIntent(intent).fingerprint.sha256;
const fp2 = fingerprintWidgetIntent(alternate).fingerprint.sha256;
const peer = { transport: "windows_named_pipe" as const, remote: false, sid: "S-1-5-80-100-200-300-400-500" };
const identity = { object: "user", type: "bot", id: principalId, bot: { workspace_id: workspaceId } };
function setup() {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "caller-binding-")));
  const options = (name: string, mode: LedgerOptions["mode"] = "open"): LedgerOptions => ({ databasePath: path.join(dir, name), mode,
    verifyLocalPath: file => path.dirname(file) === dir, verifyScope: s => s.workspaceId === workspaceId && s.principalId === principalId });
  const handles: Array<{ close(): void }> = [];
  const bindings = (mode: LedgerOptions["mode"] = "open") => {
    const r = CallerKeyBindings.open(options("caller.sqlite", mode)); if (r.kind !== "opened") throw Error("binding open failed"); handles.push(r.store); return r.store;
  };
  const receipts = DashboardWidgetReceipts.open(options("receipt.sqlite", "initialize")); if (receipts.kind !== "opened") throw Error("receipt open failed"); handles.push(receipts.ledger);
  const create = vi.fn(async () => id);
  const identityRead = vi.fn(async () => identity);
  const client = (callerKeys: CallerKeyBindings, authorized = true) => {
    const handler = createMutationHandler({ policy: { gatewaySid: peer.sid, workspaceId, principalId, dashboardId: dashboard, dataSourceId: source,
      approvedIntentFingerprints: [fp, fp2] }, ledger: receipts.ledger, callerKeys, provider: { identity: identityRead, createWidget: create, verifyWidget: async () => true }, timeoutMs: 1000 });
    const frame = createGatewayFrameHandler(handler);
    return createProtectedMutationClient(request => frame(authorized ? peer : undefined, Buffer.from(JSON.stringify(request))), 2000);
  };
  return { options, bindings, create, identityRead, client, dispose() { for (const h of handles.reverse()) h.close(); rmSync(dir, { recursive: true, force: true }); } };
}

describe("durable caller-key binding", () => {
  it("retains the original operation and fingerprint across reopen; does not persist raw keys", () => {
    const f = setup(); try {
      const key = "caller-key-" + randomUUID();
      let store = f.bindings("initialize");
      expect(store.bind(scope, key, "create_view", fp)).toBe("bound"); store.close();
      store = f.bindings();
      expect(store.bind(scope, key, "create_view", fp)).toBe("bound");
      expect(store.bind(scope, key, "ensure_dashboard_widget", fp)).toBe("conflict");
      expect(store.bind(scope, key, "create_view", fp2)).toBe("conflict");
      expect(store.bind({ ...scope, principalId: uid() }, key, "create_view", fp)).toBe("unavailable");
      expect(store.bind(scope, "bad\u0000key", "create_view", fp)).toBe("unavailable");
      expect(store.bind(scope, key, "create_view", fp)).toBe("bound");
      const bytes = requireBytes(f.options("caller.sqlite").databasePath);
      expect(bytes.includes(Buffer.from(key))).toBe(false);
    } finally { f.dispose(); }
  });
  it("does not initialize a missing runtime store and refuses a receipt database as a binding store", () => {
    const f = setup(); try {
      expect(CallerKeyBindings.open(f.options("caller.sqlite"))).toMatchObject({ kind: "refused" });
      expect(existsSync(f.options("caller.sqlite").databasePath)).toBe(false);
      expect(CallerKeyBindings.open(f.options("receipt.sqlite"))).toMatchObject({ kind: "refused" });
    } finally { f.dispose(); }
  });
  it("binds arbitrary keys before CREATE, refuses retargeting and never replays after reopen", async () => {
    const f = setup(); try {
      let store = f.bindings("initialize");
      expect(await f.client(store)("ensure_dashboard_widget", intent, "legacy-key-1")).toMatchObject({ ok: true, data: { verified: true, widget: { id } } });
      store.close(); store = f.bindings();
      expect(await f.client(store)("ensure_dashboard_widget", alternate, "legacy-key-1")).toMatchObject({ ok: false, error: { send_state: "not_sent" } });
      expect(await f.client(store)("create_view", intent, "legacy-key-1")).toMatchObject({ ok: false, error: { send_state: "not_sent" } });
      expect(await f.client(store)("ensure_dashboard_widget", intent, "legacy-key-1")).toMatchObject({ ok: false, error: { send_state: "sent_outcome_unknown" } });
      expect(await f.client(store)("ensure_dashboard_widget", intent, "legacy-key-2")).toMatchObject({ ok: false, error: { send_state: "sent_outcome_unknown" } });
      expect(f.create).toHaveBeenCalledTimes(1);
    } finally { f.dispose(); }
  });
  it("denies missing binding authority and unauthorized peers before CREATE", async () => {
    const f = setup(); try {
      const store = f.bindings("initialize");
      expect(await f.client(store, false)("create_view", intent, "legacy-key-3")).toMatchObject({ ok: false });
      expect(f.identityRead).not.toHaveBeenCalled();
      store.close();
      expect(await f.client(store)("create_view", intent, "legacy-key-3")).toMatchObject({ ok: false, error: { send_state: "not_sent" } });
      expect(f.create).not.toHaveBeenCalled();
    } finally { f.dispose(); }
  });
  it("refuses a different caller key without the binding witness", async () => {
    const client = createProtectedMutationClient(async request => ({ version: 1, operation: request.operation, idempotency_key: request.idempotency_key,
      correlation_id: request.correlation_id, state: "settled", receipt_fingerprint: fp, result: { ok: true, data: { id, name: intent.name, type: "table", dashboard_view_id: dashboard, data_source_id: source } } }));
    expect(await client("create_view", intent, "legacy-key-4")).toMatchObject({ ok: false, error: { send_state: "sent_outcome_unknown" } });
  });
});
import { readFileSync as requireBytes } from "node:fs";