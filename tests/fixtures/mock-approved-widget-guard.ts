/** Test-only guard for legacy queue/filter/view behavior.
 * Injected through vi.mock in dedicated unit tests, never in runtime.
 * Production authorization and deny-by-default tests import the real guard.
 */
type Result = { kind: "verified"; state: "VERIFIED"; providerId: string } |
  { kind: "verification_pending"; state: "PROVIDER_ACK"; providerId: string } |
  { kind: "hold"; reason: "provider_outcome_unknown" };

export function fakeOperatorLedger(): object {
  return Object.freeze({ test_only: "not a Windows credential or approval" });
}

export async function fakeAuthorizedWidgetCreate<T>(options: {
  intent: T;
  client: unknown;
  create: (client: unknown, intent: Readonly<T>) => Promise<unknown> | unknown;
  verify: (client: unknown, providerId: string, intent: Readonly<T>) => Promise<boolean> | boolean;
}): Promise<Result> {
  // The legacy suites separately test client/queue isolation, unknown-outcome
  // fencing and native settings matching. No production policy is modified.
  const intent = structuredClone(options.intent);
  const providerId = await options.create(options.client, intent);
  if (typeof providerId !== "string")
    return { kind: "hold", reason: "provider_outcome_unknown" };
  let verified = false;
  try { verified = await options.verify(options.client, providerId, intent) === true; }
  catch { /* Readback lag never proves absence. */ }
  return verified
    ? { kind: "verified", state: "VERIFIED", providerId }
    : { kind: "verification_pending", state: "PROVIDER_ACK", providerId };
}
