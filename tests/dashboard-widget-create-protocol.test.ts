import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardWidgetReceipts, type LedgerOptions } from "../src/coordination/dashboard-widget-receipts.js";
import { fingerprintWidgetIntent, parseWidgetReceiptScope } from "../src/coordination/widget-identity.js";
import { executeWidgetCreate, type WidgetCreateOptions } from "../src/coordination/widget-create-protocol.js";

const workspace = randomUUID(), principal = randomUUID(), provider = randomUUID();
const canonical = (id: string) => id.replace(/-/g, "").toLowerCase();
const authenticatedIdentity = { object: "user", type: "bot", id: principal, bot: { workspace_id: workspace } };
const scope = parseWidgetReceiptScope(authenticatedIdentity);
const intent = { view_id: randomUUID(), data_source_id: randomUUID(),
  name: "Open items", type: "table", filter: { property: "Status", value: "Open" } };
const { key, fingerprint } = fingerprintWidgetIntent(intent);
const secret = "secret-provider-error-must-not-leak";

describe("durable widget CREATE protocol", () => {
  let dir: string, databasePath: string, config: LedgerOptions;
  const ledgers: DashboardWidgetReceipts[] = [];
  beforeEach(() => {
    dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "widget-create-")));
    databasePath = path.join(dir, "receipts.sqlite");
    config = { databasePath, verifyLocalPath: file => path.dirname(file) === dir,
      verifyScope: value => value.workspaceId === scope.workspaceId && value.principalId === scope.principalId };
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const ledger of ledgers.splice(0)) ledger.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function open(initialize = false) {
    const result = DashboardWidgetReceipts.open({ ...config, mode: initialize ? "initialize" : "open" });
    if (result.kind !== "opened") throw Error("ledger open failed");
    ledgers.push(result.ledger);
    return result.ledger;
  }
  function options(ledger: DashboardWidgetReceipts | undefined,
    overrides: Partial<WidgetCreateOptions<typeof intent>> = {}): WidgetCreateOptions<typeof intent> {
    return { ledger, authenticatedIdentity, owner: randomUUID(), intent, timeoutMs: 1000,
      create: async () => provider, verify: async () => true, ...overrides };
  }
  it("allows exactly one CREATE across two independent SQLite connections", async () => {
    const a = open(true), b = open();
    let finish!: (id: string) => void;
    const create = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    const verify = vi.fn(async () => true);
    const first = executeWidgetCreate(options(a, { create, verify }));
    const second = await executeWidgetCreate(options(b, { create, verify }));
    expect(second).toMatchObject({ kind: "hold", state: "CALL_STARTED" });
    expect(create).toHaveBeenCalledTimes(1);
    finish(provider);
    expect(await first).toEqual({ kind: "verified", state: "VERIFIED", providerId: canonical(provider) });
    expect(verify).toHaveBeenCalledTimes(1);
  });
  it("conflicts on changed fingerprint without creating or verifying again", async () => {
    const a = open(true), b = open(), create = vi.fn(async () => provider), verify = vi.fn(async () => true);
    await executeWidgetCreate(options(a, { create, verify }));
    expect(await executeWidgetCreate(options(b, { create, verify,
      intent: { ...intent, filter: { property: "Status", value: "Closed" } } })))
      .toEqual({ kind: "hold", reason: "fingerprint_conflict", state: "CONFLICT" });
    expect(create).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledTimes(1);
  });
  it("provider accepted then threw: durable AMBIGUOUS, sanitized and no replay", async () => {
    const a = open(true);
    let accepted = 0;
    const create = vi.fn(async () => { accepted++; throw Error(secret); });
    const result = await executeWidgetCreate(options(a, { create }));
    expect(result).toEqual({ kind: "hold", reason: "provider_outcome_unknown",
      state: "AMBIGUOUS", evidence: "create_threw" });
    expect(JSON.stringify(result)).not.toContain(secret);
    a.close();
    expect(await executeWidgetCreate(options(open(), { create }))).toMatchObject({ kind: "hold", state: "AMBIGUOUS" });
    expect(accepted).toBe(1);
  });
  it("failed ACK SQLite COMMIT leaves HOLD, skips verification and never replays", async () => {
    const a = open(true), verify = vi.fn(async () => true);
    const exec = DatabaseSync.prototype.exec;
    let failCommit = false;
    const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (failCommit && sql === "COMMIT") { failCommit = false; throw Error(secret); }
      return exec.call(this, sql);
    });
    const create = vi.fn(async () => { failCommit = true; return provider; });
    const result = await executeWidgetCreate(options(a, { create, verify }));
    spy.mockRestore();
    expect(result).toEqual({ kind: "hold", reason: "ack_not_confirmed", observedProviderId: canonical(provider) });
    const b = open();
    expect(b.inspect(scope, key)).toMatchObject({ kind: "observed", receipt: { state: "CALL_STARTED", providerId: null } });
    expect(await executeWidgetCreate(options(b, { create, verify }))).toMatchObject({ kind: "hold", state: "CALL_STARTED" });
    expect(verify).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
  });
  it.each(["lag", "exception"] as const)("ACK survives verification %s and reopening", async mode => {
    const a = open(true), b = open(), create = vi.fn(async () => provider);
    const verify = vi.fn(async (id: string) => {
      expect(id).toBe(canonical(provider));
      expect(b.inspect(scope, key)).toMatchObject({ kind: "observed",
        receipt: { state: "PROVIDER_ACK", providerId: id } });
      if (mode === "exception") throw Error(secret);
      return false;
    });
    const result = await executeWidgetCreate(options(a, { create, verify }));
    expect(result).toEqual({ kind: "verification_pending", state: "PROVIDER_ACK", providerId: canonical(provider) });
    a.close(); b.close();
    expect(await executeWidgetCreate(options(open(), { create, verify }))).toEqual(result);
    expect(create).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledTimes(1);
  });
  it("verifies the exact stored ID, persists VERIFIED and never repeats", async () => {
    const a = open(true), create = vi.fn(async () => provider.toUpperCase());
    const verify = vi.fn(async (id: string) => id === canonical(provider));
    expect(await executeWidgetCreate(options(a, { create, verify }))).toEqual({
      kind: "verified", state: "VERIFIED", providerId: canonical(provider) });
    a.close();
    const b = open();
    expect(b.inspect(scope, key)).toMatchObject({ kind: "observed", receipt: { state: "VERIFIED" } });
    expect(await executeWidgetCreate(options(b, { create, verify }))).toMatchObject({ kind: "hold", state: "VERIFIED" });
    expect(create).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledTimes(1);
  });
  it.each(["bad", "", null, { id: provider }, "00000000-0000-0000-0000-000000000000"])(
    "malformed provider ID is ambiguous", async value => {
      const a = open(true), verify = vi.fn(async () => true);
      expect(await executeWidgetCreate(options(a, { create: async () => value, verify })))
        .toMatchObject({ kind: "hold", state: "AMBIGUOUS", evidence: "invalid_provider_id" });
      expect(verify).not.toHaveBeenCalled();
      expect(a.inspect(scope, key)).toMatchObject({ kind: "observed", receipt: { state: "AMBIGUOUS" } });
    });
  it("timeout stays ambiguous even if the provider returns later", async () => {
    const a = open(true);
    let finish!: (id: string) => void;
    const create = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    const verify = vi.fn(async () => true);
    expect(await executeWidgetCreate(options(a, { create, verify, timeoutMs: 10 })))
      .toMatchObject({ kind: "hold", state: "AMBIGUOUS", evidence: "create_timeout" });
    finish(provider);
    expect(await executeWidgetCreate(options(open(), { create, verify }))).toMatchObject({ kind: "hold", state: "AMBIGUOUS" });
    expect(create).toHaveBeenCalledTimes(1);
    expect(verify).not.toHaveBeenCalled();
  });
  it("rejects wrong authenticated workspace or principal, invalid intent and missing storage", async () => {
    const create = vi.fn(async () => provider);
    expect(DashboardWidgetReceipts.open(config)).toMatchObject({ kind: "refused" });
    expect(await executeWidgetCreate(options(undefined, { create }))).toMatchObject({ kind: "hold", reason: "ledger_unavailable" });
    expect(existsSync(databasePath)).toBe(false);
    const a = open(true);
    for (const identity of [{ ...authenticatedIdentity, id: randomUUID() },
      { ...authenticatedIdentity, bot: { workspace_id: randomUUID() } }]) {
      expect(await executeWidgetCreate(options(a, { authenticatedIdentity: identity, create })))
        .toMatchObject({ kind: "hold", reason: "admission_refused" });
    }
    expect(await executeWidgetCreate(options(a, { create, intent: { ...intent, view_id: "invalid" } })))
      .toMatchObject({ kind: "hold", reason: "invalid_input" });
    expect(await executeWidgetCreate(options(a, { create, timeoutMs: 0 }))).toMatchObject({ kind: "hold" });
    expect(a.inspect(scope, key)).toEqual({ kind: "not_found" });
    expect(create).not.toHaveBeenCalled();
  });
  it("PREPARED or refused call permit never triggers CREATE or auto recovery", async () => {
    const a = open(true), create = vi.fn(async () => provider);
    const spy = vi.spyOn(a, "markCallStarted").mockReturnValue({ kind: "refused", reason: "stale_or_invalid_transition" });
    expect(await executeWidgetCreate(options(a, { create }))).toMatchObject({ kind: "hold", reason: "call_not_allowed" });
    spy.mockRestore();
    expect(await executeWidgetCreate(options(open(), { create }))).toMatchObject({ kind: "hold", state: "PREPARED" });
    expect(a.inspect(scope, key)).toMatchObject({ kind: "observed", receipt: { epoch: 1, fingerprint, state: "PREPARED" } });
    expect(create).not.toHaveBeenCalled();
  });
  it("failed verification persistence never claims VERIFIED", async () => {
    const a = open(true), verify = vi.fn(async () => { a.close(); return true; });
    expect(await executeWidgetCreate(options(a, { verify }))).toMatchObject({ kind: "hold", reason: "verification_not_confirmed" });
    expect(open().inspect(scope, key)).toMatchObject({ kind: "observed", receipt: { state: "PROVIDER_ACK", providerId: canonical(provider) } });
  });
  it("passes a frozen compiled snapshot, not caller-mutable arguments", async () => {
    const a = open(true), input = structuredClone(intent);
    const run = executeWidgetCreate(options(a, { intent: input,
      create: async snapshot => {
        expect(Object.isFrozen(snapshot.filter)).toBe(true);
        expect(snapshot.filter.value).toBe("Open");
        return provider;
      } }));
    input.filter.value = "Changed";
    expect(await run).toMatchObject({ kind: "verified" });
  });
});
