import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardWidgetReceipts } from "../src/coordination/dashboard-widget-receipts.js";
import { fingerprintWidgetIntent, parseWidgetReceiptScope } from "../src/coordination/widget-identity.js";
import { initOperations } from "../src/operations/index.js";
import { dispatch } from "../src/dispatch/index.js";

// Real SQLite protocol and real guarded adapter. Only the operator's Windows
// activation lookup and provider transport are replaced with disposable fakes.
// These tests cannot grant production approval, credentials or bypass the gate.
const h = vi.hoisted(() => ({ client: null as any, ledger: null as any,
  failJsonAck: false, failJsonSettle: false }));
vi.mock("../src/dispatch/protected-idempotency.js", async (original) => {
  const actual = await original<typeof import("../src/dispatch/protected-idempotency.js")>();
  return { ...actual,
    acknowledgeProtectedDashboardMutationPhase: async (...args: Parameters<typeof actual.acknowledgeProtectedDashboardMutationPhase>) => {
      if (h.failJsonAck) throw Object.assign(new Error("synthetic JSON checkpoint unavailable"),
        { code: "idempotency_json_ack_failed" });
      return actual.acknowledgeProtectedDashboardMutationPhase(...args);
    },
    settleProtectedMutationPhase: async (...args: Parameters<typeof actual.settleProtectedMutationPhase>) => {
      if (h.failJsonSettle) throw Object.assign(new Error("synthetic final JSON checkpoint unavailable"),
        { code: "idempotency_json_settle_failed" });
      return actual.settleProtectedMutationPhase(...args);
    },
  };
});
vi.mock("../src/services/notion.js", () => ({
  getClient: async () => h.client,
  withPinnedNotionCredential: async (action: () => Promise<unknown>) => action(),
  currentPinnedNotionToken: async () => "isolated-integration-credential",
  withSingleAttemptNotionWrite: async (action: () => Promise<unknown>) => action(),
}));
vi.mock("../src/coordination/widget-runtime-attestation.js", async (original) => {
  const actual = await original<typeof import("../src/coordination/widget-runtime-attestation.js")>();
  return { ...actual, getProtectedDashboardWidgetLedger: () => h.ledger };
});

type Mode = "verified" | "child_error" | "parent_timeout" |
  "wrong_parent" | "wrong_filter" | "mark_verified_failure" | "ack_failure";
const canonical = (s: string) => s.replace(/-/g, "").toLowerCase();
let viewId = randomUUID(), sourceId = randomUUID(), providerId = randomUUID();
const principalId = randomUUID(), workspaceId = randomUUID();
const identity = { object: "user", type: "bot", id: principalId,
  bot: { workspace_id: workspaceId } };
const scope = parseWidgetReceiptScope(identity);
let request = { view_id: viewId, data_source_id: sourceId,
  name: "Verification QA", type: "table" as const };
let { key } = fingerprintWidgetIntent(request);
let temp: string, jsonPath: string, mode: Mode, created = false;
let parentReads = 0;
let opened: DashboardWidgetReceipts;
const api = {
  users: { me: vi.fn() },
  views: { retrieve: vi.fn(), create: vi.fn() },
  dataSources: { retrieve: vi.fn() },
};

beforeAll(async () => { await initOperations(); });
beforeEach(async () => {
  // Per-case exact target identity prevents retained in-memory pending-ID
  // partitions from a prior synthetic test becoming the current owner.
  viewId = randomUUID(); sourceId = randomUUID(); providerId = randomUUID();
  request = { view_id: viewId, data_source_id: sourceId,
    name: "Verification QA", type: "table" };
  ({ key } = fingerprintWidgetIntent(request));
  temp = realpathSync.native(await mkdtemp(path.join(tmpdir(), "dual-ledger-widget-")));
  jsonPath = path.join(temp, "json-ledger.json");
  vi.stubEnv("NOTION_MCP_IDEMPOTENCY_STATE_PATH", jsonPath);
  const databasePath = path.join(temp, "widget-ledger.sqlite");
  const result = DashboardWidgetReceipts.open({
    databasePath, mode: "initialize",
    verifyLocalPath: current => current === databasePath,
    verifyScope: candidate => candidate.workspaceId === scope.workspaceId &&
      candidate.principalId === scope.principalId,
  });
  if (result.kind !== "opened") throw new Error("Cannot initialize disposable SQLite receipts");
  opened = result.ledger;
  h.ledger = opened;
  h.client = api;
  mode = "verified"; created = false; parentReads = 0;
  h.failJsonAck = false; h.failJsonSettle = false;
  api.users.me.mockReset().mockResolvedValue(identity);
  api.views.retrieve.mockReset().mockImplementation(async ({ view_id }: {view_id:string}) => {
    if (canonical(view_id) === canonical(viewId)) {
      parentReads++;
      if (created && mode === "parent_timeout")
        throw Object.assign(new Error("synthetic provider timeout"), { code: "ETIMEDOUT" });
      return { id: viewId, type: "dashboard", object: "view",
        configuration: { rows: created && mode !== "wrong_parent" ?
          [{ widgets: [{ view_id: providerId }] }] : [] } };
    }
    if (canonical(view_id) === canonical(providerId)) {
      if (mode === "child_error") throw new Error("synthetic native child read failure");
      return { id: providerId, name: request.name, type: request.type,
        data_source_id: sourceId, dashboard_view_id: viewId,
        filter: mode === "wrong_filter" ?
          { property: "Status", status: { equals: "Drift" } } : null };
    }
    throw new Error("unexpected native view id");
  });
  api.views.create.mockReset().mockImplementation(async () => {
    created = true;
    return { id: providerId, name: request.name, type: request.type,
      data_source_id: sourceId, dashboard_view_id: viewId, filter: null };
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  h.ledger = null; h.client = null;
  try { opened?.close(); } catch {}
  if (temp) await rm(temp, { recursive: true, force: true });
});

async function jsonPhase() {
  const body = JSON.parse(await readFile(jsonPath, "utf8"));
  const entry: any = Object.values(body.entries)[0];
  return { entry, phase: (Object.values(entry.phase_progress ?? {}) as any[])[0] };
}
async function invoke(operation: "create_view" | "ensure_dashboard_widget", idempotency_key: string) {
  return dispatch(operation, { ...request, idempotency_key });
}

describe.each(["create_view", "ensure_dashboard_widget"] as const)(
  "real guarded dual-ledger native verification: %s", operation => {
    it("only emits success after native VERIFIED and JSON phase response_verified", async () => {
      const result = await invoke(operation, "fully-verified-"+randomUUID());
      expect(result.ok).toBe(true);
      expect(api.views.create).toHaveBeenCalledTimes(1);
      expect(opened.inspect(scope, key)).toMatchObject({
        kind: "observed", receipt: { state: "VERIFIED", providerId: canonical(providerId) },
      });
      const { entry, phase } = await jsonPhase();
      expect(entry.operation_result_ok).toBe(true);
      expect(phase).toMatchObject({
        phase: "dashboard.widget_create", status: "response_verified",
        block_id: canonical(providerId),
      });
    });
    it.each(["child_error", "parent_timeout", "wrong_parent", "wrong_filter"] as const)(
      "keeps %s in PROVIDER_ACK, never returns success and never reissues CREATE", async failure => {
        mode = failure;
        const durableKey = "native-verification-"+failure+"-"+randomUUID();
        const result = await invoke(operation, durableKey);
        expect(result).toMatchObject({
          ok: false, error: { code: "dashboard_widget_verification_pending" },
        });
        expect(opened.inspect(scope, key)).toMatchObject({
          kind: "observed", receipt: {
            state: "PROVIDER_ACK", providerId: canonical(providerId),
          },
        });
        const { entry, phase } = await jsonPhase();
        expect(entry.state).toBe("pending");
       expect(entry.operation_result_ok).toBeUndefined();
        expect(phase).toMatchObject({
          status: "provider_acknowledged", block_id: canonical(providerId),
        });
        const same = await invoke(operation, durableKey);
        expect(same).toMatchObject({ ok: false,
          idempotency_receipt: { decision: "indeterminate", durable: true } });
        await invoke(operation, "another-key-"+randomUUID());
        expect(api.views.create).toHaveBeenCalledTimes(1);
      });
    it("marks incomplete verification after SQLite markVerified persistence failure", async () => {
      const spy = vi.spyOn(opened, "markVerified").mockImplementation(() =>
        ({ kind: "refused", reason: "backend_unavailable" }) as any);
      const result = await invoke(operation, "mark-failure-"+randomUUID());
      expect(result).toMatchObject({ ok: false,
        error: { code: "dashboard_widget_coordination_hold" } });
      expect(spy).toHaveBeenCalledTimes(1);
      const { entry, phase } = await jsonPhase();
      expect(entry.state).toBe("pending");
       expect(entry.operation_result_ok).toBeUndefined();
      expect(phase.status).toBe("provider_acknowledged");
      expect(phase.block_id).toBe(canonical(providerId));
      expect(api.views.create).toHaveBeenCalledTimes(1);
    });
    it("holds a lost SQLite ACK without fabricating final JSON verification", async () => {
      vi.spyOn(opened, "recordProviderSuccess").mockImplementation(() =>
        ({ kind: "refused", reason: "backend_unavailable" }) as any);
      const result = await invoke(operation, "ack-failure-"+randomUUID());
      expect(result).toMatchObject({ ok: false,
        error: { code: "dashboard_widget_coordination_hold" } });
      const { entry, phase } = await jsonPhase();
      expect(entry.state).toBe("pending");
       expect(entry.operation_result_ok).toBeUndefined();
      expect(phase.status).toBe("started");
      expect(canonical(phase.block_id)).toBe(canonical(viewId));
      expect(api.views.create).toHaveBeenCalledTimes(1);
    });
  }
);

describe.each(["create_view", "ensure_dashboard_widget"] as const)(
  "durable provider UUID survives JSON acknowledgment failures: %s", operation => {
    it("fails JSON provider-ack checkpoint after native UUID without losing SQLite ACK or replay", async () => {
      h.failJsonAck = true;
      const originalKey = "json-ack-error-" + randomUUID();
      const result = await invoke(operation, originalKey);
      expect(result).toMatchObject({
        ok: false, error: { code: "dashboard_widget_checkpoint_pending" },
      });
      expect(opened.inspect(scope, key)).toMatchObject({
        kind: "observed", receipt: { state: "PROVIDER_ACK", providerId: canonical(providerId) },
      });
      const { entry, phase } = await jsonPhase();
      expect(entry.state).toBe("pending");
       expect(entry.operation_result_ok).toBeUndefined();
      expect(phase.status).toBe("started");
      expect(canonical(phase.block_id)).toBe(canonical(viewId));
      expect(result.error?.code).not.toBe("dashboard_widget_verification_pending");
      const exact = await invoke(operation, originalKey);
      expect(exact).toMatchObject({ ok: false,
        idempotency_receipt: { decision: "indeterminate", durable: true } });
      const different = await invoke(operation, "new-durable-key-" + randomUUID());
      expect(different.ok).toBe(false);
      expect(opened.inspect(scope, key)).toMatchObject({
        kind: "observed", receipt: { state: "PROVIDER_ACK", providerId: canonical(providerId) },
      });
      expect(api.views.create).toHaveBeenCalledTimes(1);
    });
    it("holds final JSON settle failure after real SQLite VERIFIED with known UUID and no replay", async () => {
      h.failJsonSettle = true;
      const originalKey = "json-final-settle-" + randomUUID();
      const result = await invoke(operation, originalKey);
      expect(result).toMatchObject({ ok: false,
        error: { code: "dashboard_widget_verification_pending" } });
      expect(opened.inspect(scope, key)).toMatchObject({
        kind: "observed", receipt: { state: "VERIFIED", providerId: canonical(providerId) },
      });
      const { entry, phase } = await jsonPhase();
      expect(entry.state).toBe("pending");
       expect(entry.operation_result_ok).toBeUndefined();
      expect(phase).toMatchObject({
        status: "provider_acknowledged", block_id: canonical(providerId),
      });
      const same = await invoke(operation, originalKey);
      expect(same).toMatchObject({ ok: false,
        idempotency_receipt: { decision: "indeterminate", durable: true } });
      await invoke(operation, "new-key-after-final-settle-" + randomUUID());
      expect(api.views.create).toHaveBeenCalledTimes(1);
    });
  }
);
