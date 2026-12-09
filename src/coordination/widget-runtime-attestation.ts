import { randomUUID } from "node:crypto";
import type { Client } from "../utils/notion-sdk-runtime.js";
import { withSingleAttemptNotionWrite } from "../services/notion.js";
import type { DashboardWidgetReceipts } from "./dashboard-widget-receipts.js";
import { getApprovedDashboardWidgetLedger } from "./protected-widget-ledger.js";
import { executeWidgetCreate, type WidgetCreateResult } from "./widget-create-protocol.js";
import { fingerprintWidgetIntent } from "./widget-identity.js";

// No ledger is available without a pre-existing schema-v2 database, exact
// build hashes, an ACL-protected local approval, and live Windows attestation.
// The approval constrains the exact Dashboard and bot/workspace before CREATE.
export function getProtectedDashboardWidgetLedger(
  dashboardViewId?: string
): DashboardWidgetReceipts | undefined {
  return dashboardViewId ? getApprovedDashboardWidgetLedger(dashboardViewId) : undefined;
}

type Awaitable<T> = T | PromiseLike<T>;
export type GuardedWidgetCreate<T> = {
  client: Pick<Client, "users">;
  ledger: DashboardWidgetReceipts | undefined;
  intent: T;
  create: (intent: Readonly<T>) => Awaitable<unknown>;
  onProviderAck?: (providerId: string, intent: Readonly<T>) => Awaitable<void>;
  verify: (providerId: string, intent: Readonly<T>) => Awaitable<boolean>;
  timeoutMs?: number;
};

// Both production Dashboard CREATE operations use this operator-approved guard
// IN ADDITION to the incumbent protected JSON idempotency journal. No SQLite
// ledger is available until an independent Windows SID/ACL, module-hash,
// workspace/bot and Dashboard allowlist attestation succeeds; never initialize
// or migrate production storage from this request path. users.me executes on
// the same authenticated client instance used for CREATE and native readback.
export async function guardedDashboardWidgetCreate<T>(
  options: GuardedWidgetCreate<T>
): Promise<WidgetCreateResult> {
  const { client, ledger, create, onProviderAck, verify, timeoutMs } = options;
  if (!ledger) return { kind: "hold", reason: "ledger_unavailable" };
  let authenticatedIdentity: unknown;
  let intent: T;
  try {
    // Bind the exact resolved intent and callbacks before yielding to the
    // identity lookup. A caller changing its input during users.me must not
    // change the fingerprint, owner ledger or provider the guard admits.
    const original = options.intent;
    const before = fingerprintWidgetIntent(original);
    intent = structuredClone(original);
    const after = fingerprintWidgetIntent(intent);
    if (before.fingerprint.sha256 !== after.fingerprint.sha256)
      return { kind: "hold", reason: "invalid_input" };
    authenticatedIdentity = await client.users.me({});
  } catch {
    return { kind: "hold", reason: "invalid_input" };
  }
  return executeWidgetCreate({
    ledger,
    authenticatedIdentity,
    intent,
    owner: randomUUID(),
    timeoutMs: timeoutMs ?? 20_000,
    create: frozenIntent => withSingleAttemptNotionWrite(() => Promise.resolve(create(frozenIntent))),
    ...(onProviderAck ? { onProviderAck } : {}),
    verify,
  });
}
