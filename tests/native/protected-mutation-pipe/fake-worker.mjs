import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DashboardWidgetReceipts } from "../../../build/coordination/dashboard-widget-receipts.js";
import { fingerprintWidgetIntent } from "../../../build/coordination/widget-identity.js";
import { createMutationHandler } from "../../../build/protected-mutation-service/service.js";
import { createGatewayFrameHandler } from "../../../build/protected-mutation-service/gateway-wire.js";
import { runTrustedStdioWorker } from "../../../build/protected-mutation-service/trusted-stdio.js";

// Fixture only: fixed synthetic identity and fake provider. NEVER provisioned as a service.
const workspace = "11111111111111111111111111111111", principal = "22222222222222222222222222222222";
const intent = { view_id: "33333333333333333333333333333333", data_source_id: "44444444444444444444444444444444", name: "Native fixture", type: "table" };
const key = fingerprintWidgetIntent(intent).fingerprint.sha256;
// The native fixture sends a fixed approved service-shaped SID to the child
// only after asserting its actual current-user peer separately. This does not
// constitute native cross-account authorization evidence.
const sid = "S-1-5-80-100-200-300-400-500";
const dir = realpathSync.native(mkdtempSync(path.join(process.cwd(), "qa-integration-native-worker-")));
const opened = DashboardWidgetReceipts.open({ databasePath: path.join(dir, "receipt.sqlite"), mode: "initialize",
  verifyLocalPath: f => path.dirname(f) === dir, verifyScope: s => s.workspaceId === workspace && s.principalId === principal });
if (opened.kind !== "opened") throw Error("fixture ledger failed");
let calls = 0;
try {
  const handler = createMutationHandler({ ledger: opened.ledger, policy: { gatewaySid: sid, workspaceId: workspace, principalId: principal,
    dashboardId: intent.view_id, dataSourceId: intent.data_source_id, approvedIntentFingerprints: [key] }, provider: {
    identity: async () => ({ object: "user", type: "bot", id: principal, bot: { workspace_id: workspace } }),
    createWidget: async () => { if (++calls !== 1) throw Error("duplicate provider invocation"); return "55555555555555555555555555555555"; },
    verifyWidget: async () => true }, timeoutMs: 1000 });
  await runTrustedStdioWorker(process.stdin, process.stdout, createGatewayFrameHandler(handler));
} finally { opened.ledger.close(); writeFileSync(path.join(dir, "fixture-receipt.json"), JSON.stringify({ calls, pid: process.pid }), { flag: "wx" }); }