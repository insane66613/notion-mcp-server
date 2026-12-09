import { randomUUID, createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync, linkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardWidgetReceipts, type LedgerOptions, type ReceiptResult } from "../src/coordination/dashboard-widget-receipts.js";

const scope = { workspaceId: randomUUID(), principalId: randomUUID() };
const key = { dashboardId: randomUUID(), widgetName: "Open Items" };
const owner = randomUUID(), otherOwner = randomUUID(), providerId = randomUUID();
const canonical = (s: string) => s.replace(/-/g, "").toLowerCase();
const fp = { version: 1, sha256: createHash("sha256").update("test-request").digest("hex") };
const otherFp = { ...fp, version: 2 };
const unknownScope = { ...scope, principalId: randomUUID() };

function prepared(result: ReceiptResult) {
  if (result.kind !== "prepared") throw new Error("expected PREPARED, got " + JSON.stringify(result));
  return result.lease;
}
describe("durable dashboard widget receipts", () => {
  let dir: string, databasePath: string, options: LedgerOptions;
  const connections: DashboardWidgetReceipts[] = [];
  beforeEach(() => {
    dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "widget-receipts-")));
    databasePath = path.join(dir, "receipts.sqlite");
    options = { databasePath,
      verifyLocalPath: file => path.dirname(file) === dir,
      verifyScope: s => s.workspaceId === canonical(scope.workspaceId) &&
        [scope.principalId, unknownScope.principalId].map(canonical).includes(s.principalId) };
  });
  afterEach(() => {
    for (const c of connections.splice(0)) c.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function connect(initialize = false) {
    const result = DashboardWidgetReceipts.open({ ...options, mode: initialize ? "initialize" : "open" });
    if (result.kind !== "opened") throw new Error("ledger open refused: " + JSON.stringify(result));
    connections.push(result.ledger);
    return result.ledger;
  }

  it("serializes admission across connections and normalizes logical names", () => {
    const a = connect(true), b = connect();
    const held = prepared(a.admit(scope, key, fp, owner));
    expect(b.admit(scope, { ...key, widgetName: "  OPEN   ITEMS " }, fp, otherOwner)).toMatchObject({ kind: "hold", receipt: { state: "PREPARED" } });
    expect(b.admit(scope, key, fp, owner)).toMatchObject({ kind: "hold" });
    expect(a.markCallStarted(scope, key, fp, held)).toMatchObject({ kind: "call_allowed" });
    expect(b.markCallStarted(scope, key, fp, held)).toMatchObject({ kind: "refused" });
    expect(b.admit(scope, key, fp, otherOwner)).toMatchObject({ kind: "hold", receipt: { state: "CALL_STARTED" } });
  });

  function next(w: ChildProcess): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const exit = () => { cleanup(); reject(Error("worker exited before receipt")); };
      const error = (e: Error) => { cleanup(); reject(e); };
      const message = (value: unknown) => { cleanup(); resolve(value); };
      const cleanup = () => { w.off("message", message); w.off("error", error); w.off("exit", exit); };
      w.once("message", message); w.once("error", error); w.once("exit", exit);
    });
  }
  function worker(w: string, action: "admit" | "started" | "ack" | "unsupported",
    selectedKey: typeof key = key) {
    const child = fork(fileURLToPath(new URL("./dashboard-widget-receipts.worker.ts", import.meta.url)),
      [], { execArgv: action === "unsupported" ? ["--no-experimental-sqlite"] : [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const exited = new Promise<number | null>(resolve => child.once("exit", resolve));
    const ready = next(child);
    child.send({ databasePath, scope, key: selectedKey, fp, owner: w, providerId, action });
    return { child, ready, exited };
  }
  it("serializes truly concurrent same-key admission in independent Node processes", async () => {
    connect(true);
    const workers = [owner, otherOwner].map(w => worker(w, "admit"));
    try {
      expect(await Promise.all(workers.map(w => w.ready))).toEqual(["ready", "ready"]);
      const results = workers.map(w => next(w.child));
      workers.forEach(w => w.child.send("go"));
      expect((await Promise.all(results)).sort()).toEqual(["hold", "prepared"]);
      expect(await Promise.all(workers.map(w => w.exited))).toEqual([0, 0]);
    } finally { workers.forEach(w => { if (w.child.exitCode === null) w.child.kill(); }); }
  }, 15000);

  it("fences distinct widget names across independent Node processes", async () => {
    connect(true);
    const otherKey = { ...key, widgetName: "Second capacity slot" };
    const workers = [worker(owner, "admit", key), worker(otherOwner, "admit", otherKey)];
    try {
      expect(await Promise.all(workers.map(w => w.ready))).toEqual(["ready", "ready"]);
      const responses = workers.map(w => next(w.child));
      workers.forEach(w => w.child.send("go"));
      expect((await Promise.all(responses)).sort()).toEqual(["hold", "prepared"]);
      expect(await Promise.all(workers.map(w => w.exited))).toEqual([0, 0]);
    } finally { workers.forEach(w => { if (w.child.exitCode === null) w.child.kill(); }); }
  }, 15000);

  it.each(["started", "ack"] as const)("recovers after actual process exit at %s without replay", async action => {
    connect(true);
    const w = worker(owner, action);
    try {
      expect(await w.ready).toBe("ready");
      const result = next(w.child);
      w.child.send("go");
      expect(await result).toBe(1);
      expect(await w.exited).toBe(0);
      const b = connect();
      expect(b.admit(scope, key, fp, otherOwner)).toMatchObject({ kind: "hold" });
      const recovered = b.recover(scope, key, fp, 1, otherOwner);
      if (action === "started") expect(recovered).toMatchObject({ kind: "hold", receipt: { state: "AMBIGUOUS" } });
      else {
        expect(recovered).toMatchObject({ kind: "verify_only", receipt: { state: "PROVIDER_ACK", providerId: canonical(providerId) } });
        if (recovered.kind !== "verify_only") throw Error("expected verify-only");
        expect(b.markCallStarted(scope, key, fp, recovered.lease)).toMatchObject({ kind: "refused" });
        expect(b.markVerified(scope, key, fp, recovered.lease)).toMatchObject({ kind: "updated" });
      }
    } finally { if (w.child.exitCode === null) w.child.kill(); }
  }, 15000);

  it("blocks a new widget name until provider readback fully verifies the first", () => {
    const a = connect(true), b = connect();
    const nextKey = { ...key, widgetName: "Second capacity slot" };
    const held = prepared(a.admit(scope, key, fp, owner));
    expect(b.admit(scope, nextKey, otherFp, otherOwner))
      .toMatchObject({ kind: "hold", receipt: { state: "PREPARED" } });
    expect(a.markCallStarted(scope, key, fp, held)).toMatchObject({ kind: "call_allowed" });
    expect(b.admit(scope, nextKey, otherFp, otherOwner))
      .toMatchObject({ kind: "hold", receipt: { state: "CALL_STARTED" } });
    expect(a.recordProviderSuccess(scope, key, fp, held, providerId))
      .toMatchObject({ kind: "updated", receipt: { state: "PROVIDER_ACK" } });
    expect(b.admit(scope, nextKey, otherFp, otherOwner))
      .toMatchObject({ kind: "hold", receipt: { state: "CALL_STARTED" } });
    expect(a.markVerified(scope, key, fp, held))
      .toMatchObject({ kind: "updated", receipt: { state: "VERIFIED" } });
    const next = prepared(b.admit(scope, nextKey, otherFp, otherOwner));
    expect(next.epoch).toBe(held.epoch + 1);
    expect(a.admit(scope, key, fp, owner)).toMatchObject({ kind: "verified" });
    expect(a.markCallStarted(scope, nextKey, otherFp, next)).toMatchObject({ kind: "call_allowed" });
  });

  it("keeps every other Dashboard name blocked after unknown provider outcome", () => {
    const a = connect(true), nextKey = { ...key, widgetName: "Another slot" };
    const held = prepared(a.admit(scope, key, fp, owner));
    a.markCallStarted(scope, key, fp, held);
    expect(a.markAmbiguous(scope, key, fp, held)).toMatchObject({
      kind: "updated", receipt: { state: "AMBIGUOUS" },
    });
    a.close();
    const b = connect();
    expect(b.admit(scope, nextKey, otherFp, otherOwner))
      .toMatchObject({ kind: "hold", receipt: { state: "CALL_STARTED" } });
    expect(b.admit(scope, key, fp, otherOwner))
      .toMatchObject({ kind: "hold", receipt: { state: "AMBIGUOUS" } });
  });

  it("persists fingerprint conflicts without erasing original ownership or known ID", () => {
    const a = connect(true), b = connect();
    const held = prepared(a.admit(scope, key, fp, owner));
    expect(b.admit(scope, key, otherFp, otherOwner)).toMatchObject({ kind: "conflict", state: "CONFLICT" });
    expect(a.markCallStarted(scope, key, fp, held)).toMatchObject({ kind: "call_allowed" });
    expect(a.recordProviderSuccess(scope, key, fp, held, providerId)).toMatchObject({ kind: "updated", receipt: { state: "PROVIDER_ACK" } });
    expect(b.admit(scope, key, otherFp, otherOwner)).toMatchObject({ kind: "conflict", receipt: { providerId: canonical(providerId) } });
    const raw = new DatabaseSync(databasePath);
    try {
      expect(raw.prepare("SELECT count(*) AS n FROM widget_receipt_conflicts").get()?.n).toBe(1);
      expect(raw.prepare("SELECT token FROM widget_receipts").get()?.token).toBe(createHash("sha256").update(held.token).digest("hex"));
    }
    finally { raw.close(); }
  });

  it("holds concurrent CREATE from different principals in the same workspace", () => {
    const a = connect(true), b = connect();
    const altName = { ...key, widgetName: "Second bot, same Dashboard" };
    const held = prepared(a.admit(scope, key, fp, owner));
    expect(b.admit(unknownScope, altName, otherFp, otherOwner))
      .toMatchObject({ kind: "hold", receipt: { state: "PREPARED" } });
    a.markCallStarted(scope, key, fp, held);
    expect(b.admit(unknownScope, altName, otherFp, otherOwner))
      .toMatchObject({ kind: "hold", receipt: { state: "CALL_STARTED" } });
    a.recordProviderSuccess(scope, key, fp, held, providerId);
    a.markVerified(scope, key, fp, held);
    const other = prepared(b.admit(unknownScope, altName, otherFp, otherOwner));
    expect(b.markCallStarted(unknownScope, altName, otherFp, other)).toMatchObject({ kind: "call_allowed" });
  });

  it("isolates verified principals and refuses unknown or malformed scope", () => {
    const a = connect(true), b = connect();
    const held = prepared(a.admit(scope, key, fp, owner));
    const otherDashboard = { ...key, dashboardId: randomUUID() };
    expect(b.inspect(unknownScope, otherDashboard)).toEqual({ kind: "not_found" });
    const otherLease = prepared(b.admit(unknownScope, otherDashboard, fp, otherOwner));
    expect(b.markCallStarted(unknownScope, otherDashboard, fp, held)).toMatchObject({ kind: "refused" });
    expect(a.markCallStarted(scope, key, fp, otherLease)).toMatchObject({ kind: "refused" });
    expect(a.admit({ ...scope, principalId: randomUUID() }, key, fp, owner)).toMatchObject({ kind: "refused", reason: "invalid_input_or_scope" });
    expect(a.admit({ ...scope, principalId: "" }, key, fp, owner)).toMatchObject({ kind: "refused" });
    expect(a.admit({ ...scope, workspaceId: randomUUID() }, key, fp, owner)).toMatchObject({ kind: "refused" });
  });

  it("rotates a PREPARED lease, fences stale tokens and keeps principal identity stable", () => {
    const a = connect(true);
    const held = prepared(a.admit(scope, key, fp, owner));
    a.close();
    const b = connect();
    const sameScope = { workspaceId: canonical(scope.workspaceId).toUpperCase(), principalId: canonical(scope.principalId) };
    const recovered = prepared(b.recover(sameScope, key, fp, held.epoch, otherOwner));
    expect(recovered.epoch).toBe(held.epoch + 1);
    expect(recovered.token).not.toBe(held.token);
    expect(b.markCallStarted(scope, key, fp, held)).toMatchObject({ kind: "refused" });
    expect(b.recover(scope, key, fp, held.epoch, owner)).toMatchObject({ kind: "refused" });
    expect(b.markCallStarted(scope, key, fp, recovered)).toMatchObject({ kind: "call_allowed" });
  });

  it("recovers CALL_STARTED only to durable AMBIGUOUS, never another call", () => {
    const a = connect(true);
    const held = prepared(a.admit(scope, key, fp, owner));
    expect(a.markCallStarted(scope, key, fp, held)).toMatchObject({ kind: "call_allowed" });
    a.close();
    const b = connect();
    expect(b.recover(scope, key, fp, held.epoch, otherOwner)).toMatchObject({ kind: "hold", receipt: { state: "AMBIGUOUS" } });
    expect(b.recordProviderSuccess(scope, key, fp, held, providerId)).toMatchObject({ kind: "refused" });
    b.close();
    const c = connect();
    expect(c.admit(scope, key, fp, owner)).toMatchObject({ kind: "hold", receipt: { state: "AMBIGUOUS" } });
    expect(c.markCallStarted(scope, key, fp, held)).toMatchObject({ kind: "refused" });
  });

  it("persists an explicit ambiguous result with no expiry or replay", () => {
    const a = connect(true);
    const held = prepared(a.admit(scope, key, fp, owner));
    a.markCallStarted(scope, key, fp, held);
    expect(a.markAmbiguous(scope, key, fp, held)).toMatchObject({ kind: "updated", receipt: { state: "AMBIGUOUS" } });
    a.close();
    expect(connect().admit(scope, key, fp, otherOwner)).toMatchObject({ kind: "hold", receipt: { state: "AMBIGUOUS" } });
  });

  it("recovers after ACK only for verification of the exact known ID", () => {
    const a = connect(true);
    const held = prepared(a.admit(scope, key, fp, owner));
    expect(a.markVerified(scope, key, fp, held)).toMatchObject({ kind: "refused" });
    a.markCallStarted(scope, key, fp, held);
    expect(a.recordProviderSuccess(scope, key, fp, held, providerId)).toMatchObject({ kind: "updated" });
    a.close();
    const b = connect();
    const result = b.recover(scope, key, fp, held.epoch, otherOwner);
    if (result.kind !== "verify_only") throw Error(JSON.stringify(result));
    expect(result.receipt.providerId).toBe(canonical(providerId));
    expect(b.markCallStarted(scope, key, fp, result.lease)).toMatchObject({ kind: "refused" });
    expect(b.markVerified(scope, key, fp, held)).toMatchObject({ kind: "refused" });
    expect(b.markVerified(scope, key, fp, result.lease)).toMatchObject({ kind: "updated", receipt: { state: "VERIFIED" } });
    b.close();
    expect(connect().admit(scope, key, fp, owner)).toMatchObject({ kind: "verified", receipt: { providerId: canonical(providerId) } });
  });

  it("refuses missing, untrusted, relative, corrupt and wrong-schema backends", () => {
    expect(DashboardWidgetReceipts.open(options)).toMatchObject({ kind: "refused" });
    expect(existsSync(databasePath)).toBe(false);
    expect(DashboardWidgetReceipts.open({ ...options, databasePath: "relative.sqlite", mode: "initialize" })).toMatchObject({ kind: "refused" });
    expect(DashboardWidgetReceipts.open({ ...options, verifyLocalPath: () => false, mode: "initialize" })).toMatchObject({ kind: "refused" });
    expect(existsSync(databasePath)).toBe(false);
    writeFileSync(databasePath, "not SQLite");
    expect(DashboardWidgetReceipts.open(options)).toMatchObject({ kind: "refused" });
    expect(DashboardWidgetReceipts.open({ ...options, mode: "initialize" })).toMatchObject({ kind: "refused" });
    rmSync(databasePath);
    const wrong = new DatabaseSync(databasePath);
    wrong.exec("CREATE TABLE other(x)");
    wrong.close();
    expect(DashboardWidgetReceipts.open(options)).toMatchObject({ kind: "refused" });
  });

  it("refuses previous V1 schema instead of silently adopting unreserved legacy receipts", () => {
    const a = connect(true);
    a.close();
    const raw = new DatabaseSync(databasePath);
    raw.exec("PRAGMA user_version=1");
    raw.close();
    expect(DashboardWidgetReceipts.open(options)).toMatchObject({
      kind: "refused", reason: "backend_unavailable",
    });
  });

  it("refuses disabled native SQLite without creating a journal", async () => {
    const w = worker(owner, "unsupported");
    try {
      expect(await w.ready).toEqual({ kind: "refused", reason: "unsupported_runtime" });
      expect(await w.exited).toBe(0);
      expect(existsSync(databasePath)).toBe(false);
    } finally { if (w.child.exitCode === null) w.child.kill(); }
  }, 15000);

  it("holds a started call across simulated years and independently verified credential rotation", () => {
    let authenticated = true;
    const originalVerifier = options.verifyScope;
    options.verifyScope = s => authenticated && originalVerifier(s);
    const a = connect(true);
    const held = prepared(a.admit(scope, key, fp, owner));
    expect(a.markCallStarted(scope, key, fp, held)).toMatchObject({ kind: "call_allowed" });
    authenticated = false;
    expect(a.recordProviderSuccess(scope, key, fp, held, providerId)).toMatchObject({ kind: "refused", reason: "invalid_input_or_scope" });
    a.close();
    options.verifyScope = s => originalVerifier(s); // newly authenticated same principal
    const future = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 365 * 86400000);
    try {
      const b = connect();
      expect(b.admit(scope, key, fp, otherOwner)).toMatchObject({ kind: "hold", receipt: { state: "CALL_STARTED" } });
      expect(b.recover(scope, key, fp, held.epoch, otherOwner)).toMatchObject({ kind: "hold", receipt: { state: "AMBIGUOUS" } });
      expect(b.admit(scope, key, fp, owner)).toMatchObject({ kind: "hold" });
    } finally { future.mockRestore(); }
  });

  it("rejects hard-linked database aliases and revoked local path verification", () => {
    const a = connect(true);
    const held = prepared(a.admit(scope, key, fp, owner));
    a.close();
    const alias = path.join(dir, "alias.sqlite");
    linkSync(databasePath, alias);
    expect(DashboardWidgetReceipts.open(options)).toMatchObject({ kind: "refused" });
    expect(DashboardWidgetReceipts.open({ ...options, databasePath: alias })).toMatchObject({ kind: "refused" });
    rmSync(alias);
    let local = true;
    options.verifyLocalPath = () => local;
    const b = connect();
    local = false;
    expect(b.markCallStarted(scope, key, fp, held)).toMatchObject({ kind: "refused", reason: "backend_unavailable" });
  });

  it("refuses changed schema and invalid transitions instead of granting a call", () => {
    const a = connect(true);
    const held = prepared(a.admit(scope, key, fp, owner));
    expect(a.markCallStarted(scope, key, fp, { ...held, token: randomUUID() })).toMatchObject({ kind: "refused" });
    const raw = new DatabaseSync(databasePath);
    raw.exec("CREATE TABLE unexpected(x)");
    raw.close();
    expect(a.markCallStarted(scope, key, fp, held)).toMatchObject({ kind: "refused", reason: "backend_unavailable" });
    expect(DashboardWidgetReceipts.open(options)).toMatchObject({ kind: "refused" });
  });
});
