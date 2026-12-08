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
  client: Pick<Client, "users">;
  ledger: DashboardWidgetReceipts | undefined;
  intent: T;
  create: (intent: Readonly<T>) => Awaitable<unknown>;
  verify: (providerId: string, intent: Readonly<T>) => Awaitable<boolean>;
  timeoutMs?: number;
};

// Both Dashboard mutation entrypoints MUST use this one admission boundary.
// users.me executes on the same authenticated client instance that will
// perform CREATE. The adapter must separately prove CREATE retry suppression.
export async function guardedDashboardWidgetCreate<T>(
  options: GuardedWidgetCreate<T>
): Promise<WidgetCreateResult> {
  if (!options.ledger) return { kind: "hold", reason: "ledger_unavailable" };
  let authenticatedIdentity: unknown;
  try {
    authenticatedIdentity = await options.client.users.me({});
  } catch {
    return { kind: "hold", reason: "invalid_input" };
  }
  return executeWidgetCreate({
    ledger: options.ledger,
    authenticatedIdentity,
    intent: options.intent,
    owner: randomUUID(),
    timeoutMs: options.timeoutMs ?? 20_000,
    create: intent => withSingleAttemptNotionWrite(() => Promise.resolve(options.create(intent))),
    verify: options.verify,
  });
}
