import { randomUUID } from "node:crypto";
import type { Client } from "../utils/notion-sdk-runtime.js";
import { withSingleAttemptNotionWrite } from "../services/notion.js";
import type { DashboardWidgetReceipts } from "./dashboard-widget-receipts.js";
import { executeWidgetCreate, type WidgetCreateResult } from "./widget-create-protocol.js";

// Runtime integration contract. Neither env vars nor a caller-supplied path
// establish Windows local-volume, effective-token ACL, protected directory,
// fixed ledger identity, or credential-scope trust. No production ledger is
// made available until those independent attestations are implemented.
export function getProtectedDashboardWidgetLedger(): DashboardWidgetReceipts | undefined {
  return undefined;
}

type Awaitable<T> = T | PromiseLike<T>;
export type GuardedWidgetCreate<T> = {
  client: Client;
  ledger: DashboardWidgetReceipts | undefined;
  intent: T;
  // Supply the same authenticated Client explicitly to both provider callbacks.
  // A callback must use this client; never capture a separate Notion account.
  create: (client: Client, intent: Readonly<T>) => Awaitable<unknown>;
  verify: (client: Client, providerId: string, intent: Readonly<T>) => Awaitable<boolean>;
  timeoutMs?: number;
};

// Both Dashboard mutation entrypoints MUST use this one admission boundary.
// users.me executes on the same authenticated client instance that will
// perform CREATE. The adapter must separately prove CREATE retry suppression.
export async function guardedDashboardWidgetCreate<T>(
  options: GuardedWidgetCreate<T>
): Promise<WidgetCreateResult> {
  // Snapshot caller-selected dependencies before any asynchronous identity read.
  // A caller changing its options object during users.me cannot swap the
  // authenticated client, ledger, callbacks, or intended operation.
  const { client, ledger, intent, create, verify, timeoutMs } = options;
  if (!ledger) return { kind: "hold", reason: "ledger_unavailable" };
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
    intent,
    owner: randomUUID(),
    timeoutMs: timeoutMs ?? 20_000,
    create: snapshot => withSingleAttemptNotionWrite(() => Promise.resolve(create(client, snapshot))),
    verify: (providerId, snapshot) => verify(client, providerId, snapshot),
  });
}
