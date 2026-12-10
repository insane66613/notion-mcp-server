import { randomUUID } from "node:crypto";
import type { Client } from "../utils/notion-sdk-runtime.js";
import { withSingleAttemptNotionWrite } from "../services/notion.js";
import type { DashboardWidgetReceipts } from "./dashboard-widget-receipts.js";
import { getApprovedDashboardWidgetLedger } from "./protected-widget-ledger.js";
import { executeWidgetCreate, type WidgetCreateResult } from "./widget-create-protocol.js";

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
  client: Client;
  ledger: DashboardWidgetReceipts | undefined;
  intent: T;
  // Supply the same authenticated Client explicitly to both provider callbacks.
  // A callback must use this client; never capture a separate Notion account.
  create: (client: Client, intent: Readonly<T>) => Awaitable<unknown>;
  onProviderAck?: (providerId: string, intent: Readonly<T>) => Awaitable<void>;
  verify: (client: Client, providerId: string, intent: Readonly<T>) => Awaitable<boolean>;
  timeoutMs?: number;
};

// Trusted internal operations only. This is NOT a hard capability sandbox:
// callback closures can reference a different SDK client, regardless of their
// argument types. Only reviewed entrypoints in views.ts may supply callbacks;
// those entrypoints must use the injected client for every provider call.
// Guard-owned operations are required before extending this as a public API.
// The production ledger remains unavailable pending independent attestation.
export async function guardedDashboardWidgetCreate<T>(
  options: GuardedWidgetCreate<T>
): Promise<WidgetCreateResult> {
  // Capture dependencies and CLONE the compiled intent before any await.
  // A caller mutating its options or original intent during users.me must not
  // change the authenticated client, callbacks or admitted operation.
  const { client, ledger, intent, create, onProviderAck, verify, timeoutMs } = options;
  if (!ledger) return { kind: "hold", reason: "ledger_unavailable" };
  let intentSnapshot: T;
  try { intentSnapshot = structuredClone(intent); }
  catch { return { kind: "hold", reason: "invalid_input" }; }
  let authenticatedIdentity: unknown;
  try {
    authenticatedIdentity = await client.users.me({});
  } catch {
    // Safe and non-sensitive: a missing/outage/rejected identity is not a
    // malformed caller input. Never attempt CREATE after this failure.
    return { kind: "hold", reason: "identity_unavailable" };
  }
  return executeWidgetCreate({
    ledger,
    authenticatedIdentity,
    intent: intentSnapshot,
    owner: randomUUID(),
    timeoutMs: timeoutMs ?? 20_000,
    create: snapshot => withSingleAttemptNotionWrite(() => Promise.resolve(create(client, snapshot))),
    ...(onProviderAck ? { onProviderAck } : {}),
    verify: (providerId, snapshot) => verify(client, providerId, snapshot),
  });
}
