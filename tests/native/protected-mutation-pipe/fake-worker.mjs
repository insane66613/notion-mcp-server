import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DashboardWidgetReceipts, CallerKeyBindings, CompositeMutationReceipts, UnifiedMutationAdmission } from "../../../build/coordination/dashboard-widget-receipts.js";
import { fingerprintWidgetIntent } from "../../../build/coordination/widget-identity.js";
import { createMutationHandler } from "../../../build/protected-mutation-service/service.js";
import { createCompositeVisualHandler } from "../../../build/protected-mutation-service/composite-visual.js";
import { createUnifiedGatewayFrameHandler } from "../../../build/protected-mutation-service/gateway-wire.js";
import { runTrustedStdioWorker } from "../../../build/protected-mutation-service/trusted-stdio.js";

// Synthetic test identity/ledger and fake provider ONLY; not a provisionable
// production service. It exercises the production strict frame and stdio path.
const workspace = "11111111111111111111111111111111", principal = "22222222222222222222222222222222";
const intent = { view_id: "33333333333333333333333333333333", data_source_id: "44444444444444444444444444444444", name: "Native fixture", type: "table" };
const key = fingerprintWidgetIntent(intent).fingerprint.sha256;
const sid = "S-1-5-80-100-200-300-400-500";
const dir = realpathSync.native(mkdtempSync(path.join(process.cwd(), "qa-integration-native-worker-")));
const options = (name, mode = "open") => ({ databasePath:path.join(dir,name),mode,
  verifyLocalPath:f => path.dirname(f)===dir,
  verifyScope:s => s.workspaceId===workspace&&s.principalId===principal });
const widget = DashboardWidgetReceipts.open(options("widget.sqlite","initialize"));
const keys = CallerKeyBindings.open(options("keys.sqlite","initialize"));
const composites = CompositeMutationReceipts.open(options("composite.sqlite","initialize"));
if(widget.kind!=="opened"||keys.kind!=="opened"||composites.kind!=="opened")throw Error("fixture stores missing");
const salt="fixture-native-123456789012345678901234567890";
const historicalKey=createHmac("sha256",salt).update("historical-fixture-only").digest("hex");
const legacy={version:1,hash_salt:salt,entries:{[historicalKey]:{
  key_hash:historicalKey,operation:"ensure_dashboard_widget",state:"completed",downstream_write_attempted:true,
  downstream_write_count:1,operation_result_ok:true,updated_at:"2026-12-10T00:00:00Z",
  attempts:[{receipt_id:"77777777777777777777777777777777"}],submitted_attempt_count:1,
  effect_identifiers:["88888888888888888888888888888888"],phase_progress:{"1":{status:"response_verified"}}
}},target_claims:{}};
const raw=Buffer.from(JSON.stringify(legacy,null,2)+"\n");
const legacyPath=path.join(dir,"legacy.json");writeFileSync(legacyPath,raw,{flag:"wx"});
const proof={databasePath:legacyPath,sha256:createHash("sha256").update(raw).digest("hex"),count:1,
  verifyLocalPath:options("legacy.json").verifyLocalPath,verifyComplete:()=>true};
const gate=UnifiedMutationAdmission.open(options("unified.sqlite","initialize"),{
  widgets:widget.ledger,keys:keys.store,composites:composites.store,legacy:proof
});
if(gate.kind!=="opened")throw Error("fixture unified gate unavailable");
let calls=0;
try {
  const handler=createMutationHandler({ledger:widget.ledger,callerKeys:keys.store,unifiedAdmission:gate.admission,
    policy:{gatewaySid:sid,workspaceId:workspace,principalId:principal,dashboardId:intent.view_id,
      dataSourceId:intent.data_source_id,approvedIntentFingerprints:[key]},
    provider:{identity:async()=>({object:"user",type:"bot",id:principal,bot:{workspace_id:workspace}}),
      createWidget:async()=>{if(++calls!==1)throw Error("duplicate fake provider invocation");return "55555555555555555555555555555555";},
      verifyWidget:async()=>true},timeoutMs:1000});
  const composite=createCompositeVisualHandler({store:composites.store,unifiedAdmission:gate.admission,
    policy:{gatewaySid:sid,workspaceId:workspace,principalId:principal,pageId:"66666666666666666666666666666666",
      allowTrustedHtml:true,approvedRequestFingerprints:["a".repeat(64)],approvedPrimitives:["upload_file","append_blocks"]},
    credential:"synthetic-fixture-only",timeoutMs:1000});
  const transport=createUnifiedGatewayFrameHandler(handler,composite);
  const bootstrap = Object.freeze({gatewaySid:sid,sourceSha:"1".repeat(40),
    ledgerSha256:"2".repeat(64),credentialReceiptSha256:"3".repeat(64),
    startupEpoch:"4".repeat(32),exclusiveNativeWorker:true});
  await runTrustedStdioWorker(process.stdin,process.stdout,transport,async()=>bootstrap);
} finally {
  gate.admission.close();composites.store.close();keys.store.close();widget.ledger.close();
  writeFileSync(path.join(dir,"fixture-receipt.json"),JSON.stringify({calls,pid:process.pid,unified:true}),{flag:"wx"});
}