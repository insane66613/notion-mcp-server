// Separate Node process, deliberately no Vitest dependency or provider calls.
import { DashboardWidgetReceipts, type Fingerprint, type ReceiptScope, type WidgetKey } from "../src/coordination/dashboard-widget-receipts.ts";

type Fixture = {
  databasePath: string; scope: ReceiptScope; key: WidgetKey; fp: Fingerprint;
  owner: string; providerId: string; action: "admit" | "started" | "ack" | "unsupported";
};
const canonical = (s: string) => s.replace(/-/g, "").toLowerCase();
process.once("message", (fixture: Fixture) => {
  const { databasePath, scope, key, fp, owner, providerId, action } = fixture;
  const result = DashboardWidgetReceipts.open({
    databasePath, verifyLocalPath: file => file === databasePath,
    verifyScope: s => s.workspaceId === canonical(scope.workspaceId) && s.principalId === canonical(scope.principalId),
  });
  if (action === "unsupported") {
    process.send!(result.kind === "refused" ? result : { kind: "unexpected_open" }, () => process.exit(0));
    return;
  }
  if (result.kind !== "opened") throw Error(JSON.stringify(result));
  const ledger = result.ledger;
  process.once("message", () => {
    const admitted = ledger.admit(scope, key, fp, owner);
    if (action === "admit") {
      ledger.close();
      process.send!(admitted.kind, () => process.exit(0));
      return;
    }
    if (admitted.kind !== "prepared") throw Error(JSON.stringify(admitted));
    const started = ledger.markCallStarted(scope, key, fp, admitted.lease);
    if (started.kind !== "call_allowed") throw Error(JSON.stringify(started));
    if (action === "ack") {
      const ack = ledger.recordProviderSuccess(scope, key, fp, admitted.lease, providerId);
      if (ack.kind !== "updated") throw Error(JSON.stringify(ack));
    }
    // No ledger.close(): simulate loss of execution owner immediately after
    // the durable boundary, rather than a graceful application shutdown.
    process.send!(admitted.lease.epoch, () => process.exit(0));
  });
  process.send!("ready");
});
