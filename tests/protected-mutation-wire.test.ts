import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DashboardWidgetReceipts } from "../src/coordination/dashboard-widget-receipts.js";
import { fingerprintWidgetIntent } from "../src/coordination/widget-identity.js";
import { createProtectedMutationClient } from "../src/coordination/protected-mutation-client.js";
import { canonicalId } from "../src/protected-mutation-service/protocol.js";
import { createMutationHandler } from "../src/protected-mutation-service/service.js";
import { createGatewayFrameHandler } from "../src/protected-mutation-service/gateway-wire.js";

const uid = () => canonicalId(randomUUID())!;
const workspace = uid(), principal = uid(), dashboard = uid(), source = uid(), id = randomUUID();
const intent = { view_id: dashboard, data_source_id: source, name: "Approved table", type: "table" as const };
const key = fingerprintWidgetIntent(intent).fingerprint.sha256;
const peer = { transport: "windows_named_pipe" as const, remote: false, sid: "S-1-5-80-100-200-300-400-500" };
const identity = { object: "user", type: "bot", id: principal, bot: { workspace_id: workspace } };
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));

describe("minimal widget gateway-to-service contract", () => {
  async function fixture(run: (client: ReturnType<typeof createProtectedMutationClient>, create: ReturnType<typeof vi.fn>, frame: ReturnType<typeof createGatewayFrameHandler>) => Promise<void>, authorized = true) {
    const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "widget-wire-")));
    const result = DashboardWidgetReceipts.open({ databasePath: path.join(dir, "receipts.sqlite"), mode: "initialize",
      verifyLocalPath: file => path.dirname(file) === dir,
      verifyScope: scope => scope.workspaceId === workspace && scope.principalId === principal });
    if (result.kind !== "opened") throw Error("ledger open failed");
    const create = vi.fn(async () => id);
    try {
      const handler = createMutationHandler({ policy: { gatewaySid: peer.sid, workspaceId: workspace, principalId: principal,
        dashboardId: dashboard, dataSourceId: source, approvedIntentFingerprints: [key] }, ledger: result.ledger,
        provider: { identity: async () => identity, createWidget: create, verifyWidget: async () => true }, timeoutMs: 1000 });
      const frame = createGatewayFrameHandler(handler);
      const client = createProtectedMutationClient(request => frame(authorized ? peer : undefined, bytes(request)), 2000);
      await run(client, create, frame);
    } finally { result.ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  }
  it("uses the real service ledger and correlates verified provider effects; never replays", async () => {
    await fixture(async (client, create) => {
      expect(await client("ensure_dashboard_widget", intent, key)).toMatchObject({ ok: true, data: { action: "created", verified: true, widget: { id } } });
      expect(await client("ensure_dashboard_widget", intent, key)).toMatchObject({ ok: false, error: { send_state: "sent_outcome_unknown", retryable: false } });
      expect(create).toHaveBeenCalledTimes(1);
    });
  });
  it("rejects unknown operations, extras, arbitrary keys and batches before provider access", async () => {
    await fixture(async (client, create) => {
      for (const [op, payload, k] of [["create_view", { ...intent, filter: {} }, key], ["create_view", intent, "arbitrary"],
        ["apply_dashboard_manifest", intent, key], ["create_view", { items: [intent] }, key]] as const) {
        expect(await client(op, payload, k)).toMatchObject({ ok: false, error: { send_state: "not_sent" } });
      }
      expect(create).not.toHaveBeenCalled();
    });
  });
  it("rejects duplicate wire fields and unauthenticated peers without creating", async () => {
    await fixture(async (client, create, frame) => {
      const raw = JSON.stringify({ version: 1, operation: "create_view", payload: intent, idempotency_key: key, correlation_id: randomUUID() });
      expect(await frame(peer, Buffer.from(raw.replace('"version":1', '"version":1,"version":1')))).toBeUndefined();
      expect(await client("create_view", intent, key)).toMatchObject({ ok: false });
      expect(create).not.toHaveBeenCalled();
    }, false);
  });
  it("refuses a matching fingerprint with a retargeted provider result", async () => {
    const client = createProtectedMutationClient(async request => ({ version: 1, operation: request.operation,
      correlation_id: request.correlation_id, idempotency_key: request.idempotency_key, state: "settled",
      receipt_fingerprint: key, result: { ok: true, data: { id, name: intent.name, type: intent.type,
        dashboard_view_id: uid(), data_source_id: intent.data_source_id } } }));
    expect(await client("create_view", intent, key)).toMatchObject({ ok: false, error: { send_state: "sent_outcome_unknown" } });
  });
  it("refuses a forged or mismatched fingerprint witness", async () => {
    const client = createProtectedMutationClient(async request => ({ version: 1, operation: request.operation,
      correlation_id: request.correlation_id, idempotency_key: request.idempotency_key, state: "settled",
      receipt_fingerprint: "b".repeat(64), result: { ok: true, data: { id } } }));
    expect(await client("create_view", intent, key)).toMatchObject({ ok: false, error: { send_state: "sent_outcome_unknown" } });
  });
});