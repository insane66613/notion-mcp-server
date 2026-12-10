
import type { Client } from "../utils/notion-sdk-runtime.js";

import type { DashboardWidgetReceipts } from "./dashboard-widget-receipts.js";

import type { WidgetCreateResult } from "./widget-create-protocol.js";

// Gateway code cannot obtain a mutation ledger. The separate service owns it.
export function getProtectedDashboardWidgetLedger(
  _dashboardViewId?: string
): DashboardWidgetReceipts | undefined { return undefined; }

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

// Compatibility export for existing callers; callbacks never confer mutation
// authority and are not invoked. Worker-owned code uses its own credential,
// ledger and native operation implementation, not this gateway adapter.
export async function guardedDashboardWidgetCreate<T>(
  _options: GuardedWidgetCreate<T>
): Promise<WidgetCreateResult> {
  return { kind: "hold", reason: "ledger_unavailable" };
}
