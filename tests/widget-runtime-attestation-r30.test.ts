import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DashboardWidgetReceipts } from "../src/coordination/dashboard-widget-receipts.js";
import { fingerprintWidgetIntent, parseWidgetReceiptScope } from "../src/coordination/widget-identity.js";
import { createMutationHandler } from "../src/protected-mutation-service/service.js";
import { MUTATION_OPERATION } from "../src/protected-mutation-service/protocol.js";
import { describe, expect, it, vi } from "vitest";
import {
  getProtectedDashboardWidgetLedger,
  guardedDashboardWidgetCreate,
} from "../src/coordination/widget-runtime-attestation.js";

describe("R30 protected widget runtime admission", () => {
  it("never treats an arbitrary environment path as a trusted durable ledger", () => {
    const prior = process.env.NOTION_WIDGET_LEDGER_PATH;
    try {
      process.env.NOTION_WIDGET_LEDGER_PATH = "C:/Users/untrusted/widget.sqlite";
      expect(getProtectedDashboardWidgetLedger()).toBeUndefined();
    } finally {
      if (prior === undefined) delete process.env.NOTION_WIDGET_LEDGER_PATH;
      else process.env.NOTION_WIDGET_LEDGER_PATH = prior;
    }
  });

  it("does not let an in-flight identity lookup retarget a write", async () => {
    const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "widget-guard-")));
    const databasePath = path.join(dir, "receipts.sqlite");
    const principal = { object: "user", type: "bot", id: randomUUID(),
      bot: { workspace_id: randomUUID() } };
    const scope = parseWidgetReceiptScope(principal);
    const opened = DashboardWidgetReceipts.open({
      databasePath, mode: "initialize",
      verifyLocalPath: exact => exact === databasePath,
      verifyScope: actual => actual.workspaceId === scope.workspaceId && actual.principalId === scope.principalId,
    });
    try {
      if (opened.kind !== "opened") throw new Error("fixture ledger failed to open");
      const widgetId = randomUUID().replace(/-/g, "");
      let resolve!: (value: typeof principal) => void;
      const me = vi.fn(() => new Promise<typeof principal>(done => { resolve = done; }));
      const create = vi.fn(async (_intent?: unknown) => widgetId);
      const verify = vi.fn(async () => true);
      const replacement = vi.fn(async (_intent?: unknown) => randomUUID());
      const initial = { view_id: randomUUID().replace(/-/g, ""),
        data_source_id: randomUUID().replace(/-/g, ""), type: "table" as const,
        name: "Original", filter: { property: "Status", status: { equals: "Open" } } };
      const original = structuredClone(initial);
      const fingerprint = fingerprintWidgetIntent(original).fingerprint.sha256;
      const peer = { transport: "windows_named_pipe" as const, remote: false,
        sid: "S-1-5-80-100-200-300-400-500" };
      const provider = { identity: me, createWidget: create, verifyWidget: verify };
      const worker = createMutationHandler({ ledger: opened.ledger, provider,
        policy: { gatewaySid: peer.sid, workspaceId: scope.workspaceId,
          principalId: scope.principalId, dashboardId: original.view_id,
          dataSourceId: original.data_source_id, approvedIntentFingerprints: [fingerprint] } });
      const frame = Buffer.from(JSON.stringify({ version: 1, operation: MUTATION_OPERATION,
        payload: initial, idempotency_key: fingerprint, correlation_id: randomUUID() }));
      const pending = worker(peer, frame);
      await vi.waitFor(() => expect(me).toHaveBeenCalledTimes(1));
      initial.name = "Retargeted";
      initial.filter.status.equals = "Closed";
      provider.createWidget = replacement;
      resolve(principal);
      expect(await pending).toMatchObject({ result: { kind: "verified", providerId: widgetId } });
      expect(create).toHaveBeenCalledExactlyOnceWith(original);
      expect(verify).toHaveBeenCalledTimes(1);
      expect(replacement).not.toHaveBeenCalled();
    } finally {
      if (opened.kind === "opened") opened.ledger.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed before identity lookup or creation without an independently attested ledger", async () => {
    const me = vi.fn();
    const create = vi.fn();
    const verify = vi.fn();
    const result = await guardedDashboardWidgetCreate({
      client: { users: { me } } as never,
      ledger: getProtectedDashboardWidgetLedger(),
      intent: { view_id: "unknown", name: "unsafe" },
      create,
      verify,
    });
    expect(result).toEqual({ kind: "hold", reason: "ledger_unavailable" });
    expect(me).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });
});
