import { createHash, createHmac, randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, realpathSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { planLegacyWidgetMigration, type LegacyProof, type MigratedWidget } from "./dashboard-widget-receipt-migration.ts";

// Single trusted local filesystem, single persistent database, cooperating processes.
// No cross-host, network filesystem, backup/restore, or hostile directory guarantees.
// The trusted integrator must verify scope from authenticated provider identity, and
// attest a protected fixed local volume (including mount/drive type and permissions).
// Never recreate a missing production ledger: initialization is a separate operation.
// A caller MUST obtain call_allowed once before invoking the provider, and never retry
// an uncertain call. Recovery requires exclusion of the previous execution owner.
// Neither the provider call nor verification runs inside a database transaction.
// GitHub-first research (2026-12-01): original implementation, no imported code.
// References: Node v22.13 SQLite API; paper-daemon/idempotency-receipt-ledger
// and lucid-softworks/queue-store-sqlite (design references only, no dependency).

export type ReceiptScope = { workspaceId: string; principalId: string };
export type WidgetKey = { dashboardId: string; widgetName: string };
export type Fingerprint = { version: number; sha256: string };
export type ReceiptState = "PREPARED" | "CALL_STARTED" | "PROVIDER_ACK" | "VERIFIED" | "AMBIGUOUS" | "NO_WRITE" | "CONFLICT";
type StoredState = Exclude<ReceiptState, "CONFLICT">;
export type Receipt = {
  state: StoredState;
  fingerprint: Fingerprint;
  epoch: number;
  providerId: string | null;
};
export type Lease = { owner: string; token: string; epoch: number };
export type Refusal = { kind: "refused"; reason: "invalid_input_or_scope" | "backend_unavailable" | "stale_or_invalid_transition" | "unsupported_runtime" };
export type ReceiptResult =
  | { kind: "prepared"; receipt: Receipt; lease: Lease }
  | { kind: "call_allowed"; receipt: Receipt }
  | { kind: "verify_only"; receipt: Receipt; lease: Lease }
  | { kind: "updated" | "hold" | "verified" | "observed"; receipt: Receipt }
  | { kind: "conflict"; state: "CONFLICT"; receipt: Receipt }
  | { kind: "not_found" }
  | Refusal;

export type LedgerOptions = {
  databasePath: string;
  mode?: "open" | "initialize";
  // This is an integration trust boundary, not a user-supplied boolean.
  verifyLocalPath: (canonicalPath: string) => boolean;
  verifyScope: (canonicalScope: Readonly<ReceiptScope>) => boolean;
};
type Identity = { workspace: string; principal: string; key: string };
type Row = {
  state: StoredState; version: number; fingerprint: string; owner: string;
  token: string; epoch: number; provider_id: string | null;
};
const APP_ID = 0x57475231;
// V2 adds an atomic per-Dashboard create gate using a reserved row namespace.
// Refuse V1 databases: their older receipts lack dashboard-wide reservations.
// V3 adds an explicit no-effect terminal state; only initialize new stores offline.
const SCHEMA_VERSION = 3;
const receiptDDL = `CREATE TABLE widget_receipts (
  workspace TEXT NOT NULL, principal TEXT NOT NULL, widget_key TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0), fingerprint TEXT NOT NULL,
  owner TEXT NOT NULL, token TEXT NOT NULL, epoch INTEGER NOT NULL CHECK(epoch > 0),
  state TEXT NOT NULL CHECK(state IN ('PREPARED','CALL_STARTED','PROVIDER_ACK','VERIFIED','AMBIGUOUS','NO_WRITE')),
  provider_id TEXT,
  CHECK((state IN ('PROVIDER_ACK','VERIFIED') AND provider_id IS NOT NULL)
     OR (state IN ('PREPARED','CALL_STARTED','AMBIGUOUS','NO_WRITE') AND provider_id IS NULL)),
  PRIMARY KEY(workspace, principal, widget_key)
) STRICT`;
const conflictDDL = `CREATE TABLE widget_receipt_conflicts (
  workspace TEXT NOT NULL, principal TEXT NOT NULL, widget_key TEXT NOT NULL,
  version INTEGER NOT NULL, fingerprint TEXT NOT NULL,
  PRIMARY KEY(workspace, principal, widget_key, version, fingerprint)
) STRICT`;

const uuid = (value: unknown): string => {
  if (typeof value !== "string" || !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value))
    throw new Error("invalid identifier");
  return value.replace(/-/g, "").toLowerCase();
};
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
function validFingerprint(value: Fingerprint): Fingerprint {
  if (!value || !Number.isSafeInteger(value.version) || value.version < 1 ||
      typeof value.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.sha256))
    throw new Error("invalid fingerprint");
  return { version: value.version, sha256: value.sha256 };
}
function identity(scope: ReceiptScope, key: WidgetKey, verify: LedgerOptions["verifyScope"]): Identity {
  const canonical = Object.freeze({ workspaceId: uuid(scope.workspaceId), principalId: uuid(scope.principalId) });
  if (verify(canonical) !== true) throw new Error("unverified scope");
  if (typeof key.widgetName !== "string" || key.widgetName.length > 1024)
    throw new Error("invalid widget name");
  const name = key.widgetName.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
  if (!name || name.length > 256 || /\p{C}/u.test(name)) throw new Error("invalid widget name");
  // Persist the logical key digest, not the potentially sensitive widget name.
  return { workspace: canonical.workspaceId, principal: canonical.principalId,
    key: digest(JSON.stringify([uuid(key.dashboardId), name])) };
}
// Real widget keys are 64-character hex digests. This reserved, non-hex
// Dashboard gate key cannot collide with any user-selected logical name.
// It fences distinct widget names in the SAME Dashboard as one CREATE lane.
function dashboardGate(id: Identity, key: WidgetKey): Identity {
  // Dashboard capacity belongs to the workspace, not to the individual bot.
  // Distinct authenticated principals in one workspace share this gate.
  // The reserved principal cannot equal a canonical 32-hex bot principal ID.
  return { workspace: id.workspace, principal: "_dashboard_gate_v2_",
    key: "dashboard-gate-v2:" + uuid(key.dashboardId) };
}
const params = (id: Identity) => [id.workspace, id.principal, id.key] as const;
const where = "workspace=? AND principal=? AND widget_key=?";
const refused = (reason: Refusal["reason"]): Refusal => ({ kind: "refused", reason });
const receipt = (row: Row): Receipt => ({ state: row.state,
  fingerprint: { version: row.version, sha256: row.fingerprint }, epoch: row.epoch, providerId: row.provider_id });
const lease = (row: Row, rawToken: string): Lease => ({ owner: row.owner, token: rawToken, epoch: row.epoch });
const matches = (row: Row, fp: Fingerprint) => row.version === fp.version && row.fingerprint === fp.sha256;
const isMissing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";
const samePath = (a: string, b: string) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

function canonicalPath(file: string, verify: LedgerOptions["verifyLocalPath"]): string {
  if (typeof file !== "string" || !path.isAbsolute(file) || file.includes("\0") ||
      !samePath(path.normalize(file), file) || file.startsWith("//") || file.startsWith("\\\\") ||
      (process.platform === "win32" && (!/^[a-z]:\\/i.test(file) ||
        file.slice(2).includes(":") || file.split("\\").slice(1).some(part => !part || /[. ]$/.test(part) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))))
    throw new Error("ambiguous path");
  const dir = path.dirname(file);
  if (!samePath(realpathSync.native(dir), dir) || !lstatSync(dir).isDirectory() ||
      verify(file) !== true) throw new Error("unverified local backend");
  return file;
}
function fileIdentity(file: string): string {
  const s = lstatSync(file, { bigint: true });
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1n || s.ino === 0n ||
      !samePath(realpathSync.native(file), file)) throw new Error("ambiguous database file");
  return `${s.dev}:${s.ino}`;
}
function checkSidecars(file: string): void {
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    try {
      fileIdentity(file + suffix);
      if (suffix !== "-journal") throw new Error("unexpected WAL backend");
    } catch (e) { if (!isMissing(e)) throw e; }
  }
}
function loadSQLite(): typeof import("node:sqlite").DatabaseSync | undefined {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 13)) return undefined;
  try {
    const ctor = createRequire(import.meta.url)("node:sqlite").DatabaseSync;
    return typeof ctor === "function" && typeof ctor.prototype.prepare === "function" &&
      typeof ctor.prototype.exec === "function" && typeof ctor.prototype.close === "function" ? ctor : undefined;
  } catch { return undefined; }
}

export class DashboardWidgetReceipts {
  private usable = true;
  private readonly db: DatabaseSync;
  private readonly options: LedgerOptions;
  private readonly fileId: string;
  private constructor(db: DatabaseSync, options: LedgerOptions, fileId: string) {
    this.db = db;
    this.options = options;
    this.fileId = fileId;
  }

  // Offline, operator-owned initialization of a NEW database only. Validation
  // happens before exclusive creation; schema and imported rows commit together.
  // Never use this as an MCP mutation or as automatic runtime startup recovery.
  static migrateLegacy(options: LedgerOptions, raw: Buffer, proof: LegacyProof):
    { kind: "opened"; ledger: DashboardWidgetReceipts } | Refusal {
    if (options.mode !== "initialize") return refused("invalid_input_or_scope");
    try {
      const rows = planLegacyWidgetMigration(raw, proof);
      return this.openInternal(options, rows);
    } catch { return refused("backend_unavailable"); }
  }

  static open(options: LedgerOptions): { kind: "opened"; ledger: DashboardWidgetReceipts } | Refusal {
    return this.openInternal(options);
  }

  private static openInternal(options: LedgerOptions, migrated?: MigratedWidget[]): { kind: "opened"; ledger: DashboardWidgetReceipts } | Refusal {
    const SQLite = loadSQLite();
    if (!SQLite) return refused("unsupported_runtime");
    let db: DatabaseSync | undefined;
    try {
      if (!options || typeof options.verifyScope !== "function" || typeof options.verifyLocalPath !== "function" ||
          (options.mode !== undefined && options.mode !== "open" && options.mode !== "initialize"))
        return refused("invalid_input_or_scope");
      const fixed = { ...options };
      const file = canonicalPath(fixed.databasePath, fixed.verifyLocalPath);
      checkSidecars(file);
      if (fixed.mode === "initialize") {
        // Exclusive creation: never truncate or adopt a preexisting/empty file.
        closeSync(openSync(file, "wx", 0o600));
      }
      const fileId = fileIdentity(file);
      db = new SQLite(file);
      db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF");
      if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete" ||
          db.prepare("PRAGMA synchronous").get()?.synchronous !== 2)
        throw new Error("unsafe journal mode");
      const ledger = new DashboardWidgetReceipts(db, fixed, fileId);
      db.exec("BEGIN IMMEDIATE");
      if (fixed.mode === "initialize") {
        db.exec(receiptDDL + ";" + conflictDDL + `; PRAGMA application_id=${APP_ID}; PRAGMA user_version=${SCHEMA_VERSION}`);
      }
        if (migrated) ledger.importHistory(migrated);
      ledger.checkSchema();
      if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error("database check failed");
      db.exec("COMMIT");
      ledger.checkBackend();
      return { kind: "opened", ledger };
    } catch {
      try { db?.close(); } catch { /* preserve failure */ }
      return refused("backend_unavailable");
    }
  }

  // Trusted admission coordinator only. The live gate is acquired before this
  // read; a separate uncoordinated writer must never share these stores.
  admissionStamp(): string | undefined {
    try { if(!this.usable)return; this.checkBackend();this.checkSchema();return digest(JSON.stringify([this.options.databasePath,this.fileId,APP_ID,SCHEMA_VERSION])); } catch {return;}
  }
  admissionClear(scope: ReceiptScope): boolean {
    try {if(!this.admissionStamp()||this.options.verifyScope(scope)!==true)return false;
      return !this.db.prepare("SELECT 1 FROM widget_receipts WHERE workspace=? AND state NOT IN ('VERIFIED','NO_WRITE') LIMIT 1").get(uuid(scope.workspaceId)) &&
        !this.db.prepare("SELECT 1 FROM widget_receipt_conflicts WHERE workspace=? LIMIT 1").get(uuid(scope.workspaceId));
    }catch{return false;}
  }
  private importHistory(rows: MigratedWidget[]): void {
    const gates = new Map<string, { id: Identity; row: Row }>();
    const insert = this.db.prepare("INSERT INTO widget_receipts (workspace,principal,widget_key,version,fingerprint,owner,token,epoch,state,provider_id) VALUES (?,?,?,?,?,?,?,?,?,?)");
    for (const item of rows) {
      const id = identity(item.scope, item.key, this.options.verifyScope);
      const fp = validFingerprint(item.fingerprint);
      const gate = dashboardGate(id, item.key);
      const gateKey = JSON.stringify(params(gate));
      const prior = gates.get(gateKey);
      const row: Row = { version: fp.version, fingerprint: fp.sha256, owner: uuid(randomUUID()),
        token: digest(uuid(randomUUID())), epoch: (prior?.row.epoch ?? 0) + 1,
        state: item.state, provider_id: item.providerId };
      // No imported row gets a recoverable PREPARED/ACK lease. An unresolved
      // Dashboard remains blocked even if later rows have verified effects.
      insert.run(...params(id), row.version, row.fingerprint, row.owner, row.token, row.epoch, row.state, row.provider_id);
      if (!prior || prior.row.state === "VERIFIED" || row.state === "AMBIGUOUS")
        gates.set(gateKey, { id: gate, row });
    }
    for (const { id, row } of gates.values()) {
      insert.run(...params(id), row.version, row.fingerprint, row.owner, row.token, row.epoch, row.state, row.provider_id);
    }
  }


  close(): void {
    if (this.usable) { this.usable = false; this.db.close(); }
  }
  private checkBackend(): void {
    const file = canonicalPath(this.options.databasePath, this.options.verifyLocalPath);
    if (fileIdentity(file) !== this.fileId) throw new Error("database replaced");
    checkSidecars(file);
  }
  private checkSchema(): void {
    const db = this.db;
    if (db.prepare("PRAGMA application_id").get()?.application_id !== APP_ID ||
        db.prepare("PRAGMA user_version").get()?.user_version !== SCHEMA_VERSION)
      throw new Error("wrong schema version");
    const rows = db.prepare("SELECT name, type, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all();
    if (rows.length !== 2 || rows[0].name !== "widget_receipt_conflicts" || rows[0].type !== "table" ||
        rows[0].sql !== conflictDDL || rows[1].name !== "widget_receipts" || rows[1].type !== "table" ||
        rows[1].sql !== receiptDDL) throw new Error("wrong schema");
  }
  private transaction(scope: ReceiptScope, key: WidgetKey, fp: Fingerprint | undefined,
    action: (id: Identity, fingerprint: Fingerprint | undefined) => ReceiptResult): ReceiptResult {
    let id: Identity;
    try { id = identity(scope, key, this.options.verifyScope); if (fp !== undefined) fp = validFingerprint(fp); }
    catch { return refused("invalid_input_or_scope"); }
    if (!this.usable) return refused("backend_unavailable");
    try {
      this.checkBackend();
      this.db.exec("BEGIN IMMEDIATE");
      this.checkSchema();
      const result = action(id, fp);
      this.db.exec("COMMIT");
      this.checkBackend();
      return result;
    } catch {
      // A failed COMMIT may be ambiguous. Never return a call permit on error.
      try { this.db.exec("ROLLBACK"); } catch { /* may already have committed */ }
      try { this.close(); } catch { /* poisoned connection */ }
      return refused("backend_unavailable");
    }
  }
  private read(id: Identity): Row | undefined {
    const row = this.db.prepare("SELECT state, version, fingerprint, owner, token, epoch, provider_id FROM widget_receipts WHERE " + where).get(...params(id)) as Row | undefined;
    if (row && (!Number.isSafeInteger(row.epoch) || row.epoch < 1 || !matches(row, validFingerprint({ version: row.version, sha256: row.fingerprint })) ||
        uuid(row.owner) !== row.owner || !/^[a-f0-9]{64}$/.test(row.token) ||
        !["PREPARED", "CALL_STARTED", "PROVIDER_ACK", "VERIFIED", "AMBIGUOUS", "NO_WRITE"].includes(row.state) ||
        ((row.state === "PROVIDER_ACK" || row.state === "VERIFIED") !== (row.provider_id !== null)) ||
        (row.provider_id !== null && uuid(row.provider_id) !== row.provider_id)))
      throw new Error("invalid receipt");
    return row;
  }
  private conflict(id: Identity, row: Row, fp: Fingerprint): ReceiptResult {
    // Conflicts are durable observations, not overwrites of the original receipt.
    // In particular, never erase an acknowledged provider identifier.
    this.db.prepare("INSERT INTO widget_receipt_conflicts VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING")
      .run(...params(id), fp.version, fp.sha256);
    return { kind: "conflict", state: "CONFLICT", receipt: receipt(row) };
  }
  admit(scope: ReceiptScope, key: WidgetKey, fingerprint: Fingerprint, owner: string): ReceiptResult {
    let worker: string;
    try { worker = uuid(owner); fingerprint = validFingerprint(fingerprint); } catch { return refused("invalid_input_or_scope"); }
    return this.transaction(scope, key, fingerprint, (id, fp) => {
      const current = this.read(id);
      if (current && current.state !== "NO_WRITE") {
        if (!matches(current, fp!)) return this.conflict(id, current, fp!);
        return { kind: current.state === "VERIFIED" ? "verified" : "hold", receipt: receipt(current) };
      }
      // Do not allow a migrated or existing logical name to be recreated by
      // switching authenticated principals in the same workspace.
      if (this.db.prepare("SELECT 1 FROM widget_receipts WHERE workspace=? AND widget_key=? AND principal<>?").get(id.workspace, id.key, id.principal))
        return refused("stale_or_invalid_transition");
      const gateId = dashboardGate(id, key);
      const previousGate = this.read(gateId);
      // Only independently verified completion of the prior Dashboard CREATE
      // may open another name's admission. An ambiguous or merely ACKed
      // provider call blocks the entire Dashboard until operator reconciliation.
      if (previousGate && previousGate.state !== "VERIFIED" && previousGate.state !== "NO_WRITE")
        return { kind: "hold", receipt: receipt(previousGate) };
      const epoch = Math.max(previousGate?.epoch ?? 0, current?.epoch ?? 0) + 1;
      if (!Number.isSafeInteger(epoch)) throw new Error("dashboard gate epoch exhausted");
      const rawToken = uuid(randomUUID());
      const row: Row = { state: "PREPARED", version: fp!.version, fingerprint: fp!.sha256,
        owner: worker, token: digest(rawToken), epoch, provider_id: null };
      if (previousGate) {
        const changedGate = this.db.prepare(
          "UPDATE widget_receipts SET version=?,fingerprint=?,owner=?,token=?,epoch=?,state='PREPARED',provider_id=NULL WHERE " +
          where + " AND epoch=? AND state IN ('VERIFIED','NO_WRITE')"
        ).run(row.version, row.fingerprint, row.owner, row.token, row.epoch,
          ...params(gateId), previousGate.epoch);
        if (Number(changedGate.changes) !== 1) throw new Error("dashboard gate reuse fence failed");
      } else {
        this.db.prepare("INSERT INTO widget_receipts (workspace,principal,widget_key,version,fingerprint,owner,token,epoch,state,provider_id) VALUES (?,?,?,?,?,?,?,?,?,?)")
          .run(...params(gateId), row.version, row.fingerprint, row.owner, row.token, row.epoch, row.state, null);
      }
      if(current){
        const changed=this.db.prepare("UPDATE widget_receipts SET version=?,fingerprint=?,owner=?,token=?,epoch=?,state='PREPARED',provider_id=NULL WHERE "+where+" AND state='NO_WRITE' AND epoch=? AND token=?")
          .run(row.version,row.fingerprint,row.owner,row.token,row.epoch,...params(id),current.epoch,current.token);
        if(Number(changed.changes)!==1)throw Error("no-write reservation replacement unconfirmed");
      }else this.db.prepare("INSERT INTO widget_receipts (workspace,principal,widget_key,version,fingerprint,owner,token,epoch,state,provider_id) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run(...params(id), row.version, row.fingerprint, row.owner, row.token, row.epoch, row.state, null);
      return { kind: "prepared", receipt: receipt(row), lease: lease(row, rawToken) };
    });
  }
  inspect(scope: ReceiptScope, key: WidgetKey): ReceiptResult {
    return this.transaction(scope, key, undefined, id => {
      const row = this.read(id);
      return row ? { kind: "observed", receipt: receipt(row) } : { kind: "not_found" };
    });
  }
  // Explicit recovery, only after the old worker has been excluded. A PREPARED
  // receipt has not granted a call permit; CALL_STARTED never grants another.
  recover(scope: ReceiptScope, key: WidgetKey, fingerprint: Fingerprint, expectedEpoch: number, owner: string): ReceiptResult {
    let worker: string;
    try {
      worker = uuid(owner); fingerprint = validFingerprint(fingerprint);
      if (!Number.isSafeInteger(expectedEpoch) || expectedEpoch < 1) throw new Error("invalid epoch");
    } catch { return refused("invalid_input_or_scope"); }
    return this.transaction(scope, key, fingerprint, (id, fp) => {
      const row = this.read(id);
      if (!row) return { kind: "not_found" };
      if (!matches(row, fp!)) return this.conflict(id, row, fp!);
      if (row.epoch !== expectedEpoch) return refused("stale_or_invalid_transition");
      if (row.state === "VERIFIED" || row.state === "AMBIGUOUS" || row.state === "NO_WRITE")
        return { kind: row.state === "VERIFIED" ? "verified" : "hold", receipt: receipt(row) };
      const rawToken = uuid(randomUUID());
      const next: Row = { ...row, owner: worker, token: digest(rawToken), epoch: row.epoch + 1,
        state: row.state === "CALL_STARTED" ? "AMBIGUOUS" : row.state };
      if (!Number.isSafeInteger(next.epoch)) throw new Error("epoch exhausted");
      // An explicit pre-CREATE owner recovery, or provider ACK recovery for
      // readback only, must rotate the Dashboard gate in the SAME transaction.
      // CALL_STARTED recovery becomes AMBIGUOUS and deliberately leaves its
      // Dashboard gate blocked. No automatic second CREATE is authorized.
      if (row.state === "PREPARED" || row.state === "PROVIDER_ACK") {
        const gateId = dashboardGate(id, key);
        const gate = this.read(gateId);
        const required = row.state === "PREPARED" ? "PREPARED" : "CALL_STARTED";
        if (!gate || gate.state !== required || !matches(gate, fp!) ||
            gate.owner !== row.owner || gate.token !== row.token || gate.epoch !== row.epoch)
          return refused("stale_or_invalid_transition");
        const gateChanged = this.db.prepare(
          "UPDATE widget_receipts SET owner=?,token=?,epoch=? WHERE " + where +
          " AND state=? AND owner=? AND token=? AND epoch=?"
        ).run(next.owner, next.token, next.epoch, ...params(gateId),
          required, gate.owner, gate.token, gate.epoch);
        if (Number(gateChanged.changes) !== 1) throw new Error("dashboard gate owner recovery failed");
      }
      const changed = this.db.prepare("UPDATE widget_receipts SET owner=?,token=?,epoch=?,state=? WHERE " + where + " AND epoch=? AND token=? AND state=?")
        .run(next.owner, next.token, next.epoch, next.state, ...params(id), row.epoch, row.token, row.state);
      if (Number(changed.changes) !== 1) throw new Error("recovery fence failed");
      if (next.state === "AMBIGUOUS") return { kind: "hold", receipt: receipt(next) };
      return { kind: next.state === "PREPARED" ? "prepared" : "verify_only", receipt: receipt(next), lease: lease(next, rawToken) };
    });
  }
  private transition(scope: ReceiptScope, key: WidgetKey, fingerprint: Fingerprint, held: Lease,
    from: StoredState, to: StoredState, providerId?: string): ReceiptResult {
    let owner: string, token: string;
    try {
      owner = uuid(held.owner); token = digest(uuid(held.token)); fingerprint = validFingerprint(fingerprint);
      if (!Number.isSafeInteger(held.epoch) || held.epoch < 1) throw new Error("invalid epoch");
      if (to === "PROVIDER_ACK") providerId = uuid(providerId);
    } catch { return refused("invalid_input_or_scope"); }
    const epoch = held.epoch;
    return this.transaction(scope, key, fingerprint, (id, fp) => {
      const row = this.read(id);
      if (!row) return { kind: "not_found" };
      if (!matches(row, fp!)) return this.conflict(id, row, fp!);
      if (row.state !== from || row.epoch !== epoch || row.owner !== owner || row.token !== token)
        return refused("stale_or_invalid_transition");
      const next = { ...row, state: to, provider_id: providerId ?? row.provider_id };
      // The Dashboard-wide permit is committed atomically with the widget
      // CALL_STARTED (provider may be called), and only released on VERIFIED.
      // PROVIDER_ACK alone is insufficient; absent readback means HOLD.
      if (to === "CALL_STARTED" || to === "VERIFIED" || to === "NO_WRITE") {
        const gateId = dashboardGate(id, key);
        const gate = this.read(gateId);
        const gateFrom: StoredState = to === "CALL_STARTED" ? "PREPARED" : "CALL_STARTED";
        if (!gate || gate.state !== gateFrom || !matches(gate, fp!) ||
            gate.owner !== owner || gate.token !== token || gate.epoch !== epoch)
          return refused("stale_or_invalid_transition");
        const gateProviderId = to === "VERIFIED" ? next.provider_id : null;
        const gateChanged = this.db.prepare(
          "UPDATE widget_receipts SET state=?,provider_id=? WHERE " + where +
          " AND state=? AND owner=? AND token=? AND epoch=?"
        ).run(to, gateProviderId, ...params(gateId), gateFrom, owner, token, epoch);
        if (Number(gateChanged.changes) !== 1) throw new Error("dashboard gate transition failed");
      }
      const changed = this.db.prepare("UPDATE widget_receipts SET state=?,provider_id=? WHERE " + where + " AND state=? AND owner=? AND token=? AND epoch=?")
        .run(next.state, next.provider_id, ...params(id), from, owner, token, epoch);
      if (Number(changed.changes) !== 1) throw new Error("transition fence failed");
      return { kind: to === "CALL_STARTED" ? "call_allowed" : "updated", receipt: receipt(next) };
    });
  }
  // A terminal refusal is not a provider effect. This transition is only
  // available to the parent coordinator while the child is still PREPARED:
  // no CALL_STARTED permit was ever granted. Preserve the original epoch
  // and fingerprint, and atomically release the matching Dashboard gate.
  confirmPreSendNoWrite(scope:ReceiptScope,key:WidgetKey,fp:Fingerprint,expectedOwner:string):ReceiptResult {
    let owner:string;
    try{owner=uuid(expectedOwner);fp=validFingerprint(fp);}catch{return refused("invalid_input_or_scope");}
    return this.transaction(scope,key,fp,(id,fingerprint)=>{
      const row=this.read(id),gateId=dashboardGate(id,key),gate=this.read(gateId);
      if(!row||!gate||!matches(row,fingerprint!)||!matches(gate,fingerprint!)||
         row.owner!==owner||gate.owner!==owner||row.token!==gate.token||row.epoch!==gate.epoch||
         row.provider_id!==null||gate.provider_id!==null)return refused("stale_or_invalid_transition");
      if(row.state==="NO_WRITE"&&gate.state==="NO_WRITE")return {kind:"observed",receipt:receipt(row)};
      if(row.state!=="PREPARED"||gate.state!=="PREPARED")return refused("stale_or_invalid_transition");
      const update=this.db.prepare("UPDATE widget_receipts SET state='NO_WRITE' WHERE "+where+
        " AND state='PREPARED' AND epoch=? AND owner=? AND token=? AND provider_id IS NULL");
      const gateChanged=update.run(...params(gateId),row.epoch,owner,row.token);
      const rowChanged=update.run(...params(id),row.epoch,owner,row.token);
      if(Number(gateChanged.changes)!==1||Number(rowChanged.changes)!==1)throw Error("no-write settlement unconfirmed");
      return {kind:"updated",receipt:receipt({...row,state:"NO_WRITE"})};
    });
  }
  observedNoWrite(scope:ReceiptScope,key:WidgetKey,fp:Fingerprint,expectedOwner:string):boolean{
    let owner:string;
    try{owner=uuid(expectedOwner);fp=validFingerprint(fp);}catch{return false;}
    const result=this.transaction(scope,key,fp,(id,fingerprint)=>{
      const row=this.read(id),gate=this.read(dashboardGate(id,key));
      if(!row||!gate||row.state!=="NO_WRITE"||gate.state!=="NO_WRITE"||row.owner!==owner||gate.owner!==owner||
        row.token!==gate.token||row.epoch!==gate.epoch||!matches(row,fingerprint!)||!matches(gate,fingerprint!)||
        row.provider_id!==null||gate.provider_id!==null)return refused("stale_or_invalid_transition");
      return {kind:"observed",receipt:receipt(row)};
    });
    return result.kind==="observed"&&result.receipt.state==="NO_WRITE";
  }
  // Only the trusted parent admission coordinator calls this after an exact
  // native readback. No new lease or CREATE permit is issued. Both the stored
  // ACK and its original Dashboard reservation must still identify this job.
  confirmAcknowledged(scope: ReceiptScope, key: WidgetKey, fp: Fingerprint, expectedOwner: string, providerId: string): ReceiptResult {
    let owner: string, idValue: string;
    try { owner = uuid(expectedOwner); idValue = uuid(providerId); fp = validFingerprint(fp); }
    catch { return refused("invalid_input_or_scope"); }
    return this.transaction(scope, key, fp, (id, fingerprint) => {
      const row = this.read(id);
      if (!row || !matches(row, fingerprint!) || row.owner !== owner || row.provider_id !== idValue)
        return refused("stale_or_invalid_transition");
      if (row.state === "VERIFIED") return {kind:"verified",receipt:receipt(row)};
      const gateId = dashboardGate(id, key), gate = this.read(gateId);
      if (row.state !== "PROVIDER_ACK" || !gate || gate.state !== "CALL_STARTED" ||
          !matches(gate, fingerprint!) || gate.owner !== owner || gate.token !== row.token || gate.epoch !== row.epoch)
        return refused("stale_or_invalid_transition");
      const update = this.db.prepare("UPDATE widget_receipts SET state='VERIFIED',provider_id=? WHERE " + where +
        " AND state=? AND epoch=? AND owner=? AND token=?");
      const gateChanged = update.run(idValue,...params(gateId),"CALL_STARTED",row.epoch,owner,row.token);
      const rowChanged = update.run(idValue,...params(id),"PROVIDER_ACK",row.epoch,owner,row.token);
      if (Number(gateChanged.changes)!==1 || Number(rowChanged.changes)!==1) throw Error("ACK readback settlement unconfirmed");
      return {kind:"updated",receipt:receipt({...row,state:"VERIFIED",provider_id:idValue})};
    });
  }
  acknowledgedEffect(scope: ReceiptScope,key:WidgetKey,fp:Fingerprint,expectedOwner:string):ReceiptResult {
    let owner:string;
    try{owner=uuid(expectedOwner);fp=validFingerprint(fp);}catch{return refused("invalid_input_or_scope");}
    return this.transaction(scope,key,fp,(id,fingerprint)=>{
      const row=this.read(id);
      if(!row||row.owner!==owner||!matches(row,fingerprint!)||!row.provider_id||
         (row.state!=="PROVIDER_ACK"&&row.state!=="VERIFIED"))return refused("stale_or_invalid_transition");
      return {kind:"observed",receipt:receipt(row)};
    });
  }
  markCallStarted(scope: ReceiptScope, key: WidgetKey, fp: Fingerprint, held: Lease): ReceiptResult {
    return this.transition(scope, key, fp, held, "PREPARED", "CALL_STARTED");
  }
  // Read-only native reconciliation: an independently verified existing
  // Dashboard widget can be adopted without claiming that CREATE was sent.
  // The exact PREPARED widget reservation and Dashboard gate settle together.
  // The caller MUST verify the actual provider identity/membership/settings;
  // this method is not a remote evidence oracle or a recovery mechanism.
  confirmExisting(scope: ReceiptScope, key: WidgetKey, fp: Fingerprint, held: Lease, providerId: string): ReceiptResult {
    let owner: string, token: string, idValue: string;
    try {
      owner = uuid(held.owner); token = digest(uuid(held.token));
      idValue = uuid(providerId); fp = validFingerprint(fp);
      if (!Number.isSafeInteger(held.epoch) || held.epoch < 1) throw Error("invalid epoch");
    } catch { return refused("invalid_input_or_scope"); }
    return this.transaction(scope, key, fp, (id, fingerprint) => {
      const row = this.read(id), gateId = dashboardGate(id, key);
      const gate = this.read(gateId);
      if (!row || !gate || !matches(row, fingerprint!) || !matches(gate, fingerprint!) ||
          row.state !== "PREPARED" || gate.state !== "PREPARED" ||
          row.epoch !== held.epoch || gate.epoch !== held.epoch ||
          row.owner !== owner || gate.owner !== owner ||
          row.token !== token || gate.token !== token)
        return refused("stale_or_invalid_transition");
      const update = this.db.prepare("UPDATE widget_receipts SET state='VERIFIED',provider_id=? WHERE " + where +
        " AND state='PREPARED' AND epoch=? AND owner=? AND token=?");
      const gateChanged = update.run(idValue, ...params(gateId), held.epoch, owner, token);
      const rowChanged = update.run(idValue, ...params(id), held.epoch, owner, token);
      if (Number(gateChanged.changes) !== 1 || Number(rowChanged.changes) !== 1)
        throw Error("verified existing reconciliation did not settle atomically");
      return { kind: "updated", receipt: receipt({ ...row, state: "VERIFIED", provider_id: idValue }) };
    });
  }  recordProviderSuccess(scope: ReceiptScope, key: WidgetKey, fp: Fingerprint, held: Lease, providerId: string): ReceiptResult {
    return this.transition(scope, key, fp, held, "CALL_STARTED", "PROVIDER_ACK", providerId);
  }
  markVerified(scope: ReceiptScope, key: WidgetKey, fp: Fingerprint, held: Lease): ReceiptResult {
    return this.transition(scope, key, fp, held, "PROVIDER_ACK", "VERIFIED");
  }
  // Trusted executor only: a definitive rejection of its one provider call.
  markDefinitiveNoWrite(scope: ReceiptScope,key:WidgetKey,fp:Fingerprint,held:Lease):ReceiptResult {
    return this.transition(scope,key,fp,held,"CALL_STARTED","NO_WRITE");
  }
  markAmbiguous(scope: ReceiptScope, key: WidgetKey, fp: Fingerprint, held: Lease): ReceiptResult {
    return this.transition(scope, key, fp, held, "CALL_STARTED", "AMBIGUOUS");
  }
}

// Separate, explicitly provisioned store. Do not change or implicitly upgrade
// the existing v2 receipt database. An immutable binding is committed BEFORE
// receipt admission; a crash between stores cannot authorize a second CREATE.
// Production provisioning must reconcile historical caller keys and pin BOTH
// database identities. Missing/replaced/ambiguous storage fails closed.
const BINDING_APP_ID = 0x574b4231;
const bindingDDL = `CREATE TABLE caller_key_bindings (
  workspace TEXT NOT NULL, principal TEXT NOT NULL, key_digest TEXT NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('create_view','ensure_dashboard_widget')),
  fingerprint TEXT NOT NULL, PRIMARY KEY(workspace,principal,key_digest)
) WITHOUT ROWID`;
export type CallerKeyOperation = "create_view" | "ensure_dashboard_widget";
export type CallerKeyBindingResult = "bound" | "conflict" | "unavailable";
export function validCallerMutationKey(key: unknown): key is string {
  return typeof key === "string" && key.length <= 256 && !!key.trim() &&
    !/\p{C}/u.test(key) && Buffer.from(key, "utf8").toString("utf8") === key;
}
export class CallerKeyBindings {
  private usable = true;
  private readonly db: DatabaseSync;
  private readonly options: LedgerOptions;
  private readonly fileId: string;
  private constructor(db: DatabaseSync, options: LedgerOptions, fileId: string) {
    this.db = db; this.options = options; this.fileId = fileId;
  }
  static open(options: LedgerOptions): { kind: "opened"; store: CallerKeyBindings } | Refusal {
    const SQLite = loadSQLite();
    if (!SQLite) return refused("unsupported_runtime");
    let db: DatabaseSync | undefined;
    try {
      if (!options || typeof options.verifyScope !== "function" || typeof options.verifyLocalPath !== "function" ||
          (options.mode !== undefined && options.mode !== "open" && options.mode !== "initialize")) return refused("invalid_input_or_scope");
      const fixed = { ...options };
      const file = canonicalPath(fixed.databasePath, fixed.verifyLocalPath);
      checkSidecars(file);
      // Explicit offline initialization only; runtime open never creates a file.
      if (fixed.mode === "initialize") closeSync(openSync(file, "wx", 0o600));
      const fileId = fileIdentity(file);
      db = new SQLite(file);
      db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE");
      if (fixed.mode === "initialize") db.exec(bindingDDL + `; PRAGMA application_id=${BINDING_APP_ID}; PRAGMA user_version=1`);
      const store = new CallerKeyBindings(db, fixed, fileId);
      store.checkSchema();
      if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw Error("binding integrity check failed");
      db.exec("COMMIT"); store.checkBackend();
      return { kind: "opened", store };
    } catch { try { db?.close(); } catch {} return refused("backend_unavailable"); }
  }
  private checkBackend(): void {
    const file = canonicalPath(this.options.databasePath, this.options.verifyLocalPath);
    if (fileIdentity(file) !== this.fileId) throw Error("binding store replaced");
    checkSidecars(file);
  }
  private checkSchema(): void {
    const db = this.db;
    const rows = db.prepare("SELECT name,type,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all();
    if (db.prepare("PRAGMA application_id").get()?.application_id !== BINDING_APP_ID ||
        db.prepare("PRAGMA user_version").get()?.user_version !== 1 ||
        db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete" ||
        db.prepare("PRAGMA synchronous").get()?.synchronous !== 2 ||
        rows.length !== 1 || rows[0].name !== "caller_key_bindings" || rows[0].type !== "table" || rows[0].sql !== bindingDDL)
      throw Error("invalid caller-key store schema");
  }
  admissionStamp(): string | undefined {
    try {if(!this.usable)return;this.checkBackend();this.checkSchema();return digest(JSON.stringify([this.options.databasePath,this.fileId,BINDING_APP_ID]));}catch{return;}
  }
  admissionKeyUnused(scope: ReceiptScope,key:string):boolean {
    try {if(!this.admissionStamp()||this.options.verifyScope(scope)!==true||!validCallerMutationKey(key))return false;
      return !this.db.prepare("SELECT 1 FROM caller_key_bindings WHERE workspace=? AND key_digest=? LIMIT 1").get(uuid(scope.workspaceId),digest("notionawkoy:caller-mutation-key:v1\0"+key));
    }catch{return false;}
  }
  matchesExact(scope:ReceiptScope,key:string,operation:CallerKeyOperation,fingerprint:string):boolean {
    try{
      if(!this.admissionStamp()||this.options.verifyScope(scope)!==true||!validCallerMutationKey(key)||!(/^[a-f0-9]{64}$/).test(fingerprint))return false;
      return !!this.db.prepare("SELECT 1 FROM caller_key_bindings WHERE workspace=? AND principal=? AND key_digest=? AND operation=? AND fingerprint=?").get(uuid(scope.workspaceId),uuid(scope.principalId),digest("notionawkoy:caller-mutation-key:v1\0"+key),operation,fingerprint);
    }catch{return false;}
  }
  bind(scope: ReceiptScope, key: unknown, operation: CallerKeyOperation, fingerprint: string): CallerKeyBindingResult {
    let workspace: string, principal: string, keyDigest: string;
    try {
      workspace = uuid(scope.workspaceId); principal = uuid(scope.principalId);
      if (/^0{32}$/.test(workspace) || /^0{32}$/.test(principal) || this.options.verifyScope(Object.freeze({ workspaceId: workspace, principalId: principal })) !== true ||
          !validCallerMutationKey(key) || (operation !== "create_view" && operation !== "ensure_dashboard_widget") || !/^[a-f0-9]{64}$/.test(fingerprint)) return "unavailable";
      keyDigest = digest("notionawkoy:caller-mutation-key:v1\0" + key);
    } catch { return "unavailable"; }
    if (!this.usable) return "unavailable";
    try {
      this.checkBackend(); this.db.exec("BEGIN IMMEDIATE"); this.checkSchema();
      const row = this.db.prepare("SELECT operation,fingerprint FROM caller_key_bindings WHERE workspace=? AND principal=? AND key_digest=?").get(workspace, principal, keyDigest);
      let result: CallerKeyBindingResult;
      if (row) result = row.operation === operation && row.fingerprint === fingerprint ? "bound" : "conflict";
      else {
        const inserted = this.db.prepare("INSERT INTO caller_key_bindings (workspace,principal,key_digest,operation,fingerprint) VALUES (?,?,?,?,?)").run(workspace, principal, keyDigest, operation, fingerprint);
        if (Number(inserted.changes) !== 1) throw Error("binding write unconfirmed");
        result = "bound";
      }
      this.db.exec("COMMIT"); this.checkBackend(); return result;
    } catch {
      try { this.db.exec("ROLLBACK"); } catch {}
      try { this.close(); } catch {}
      return "unavailable";
    }
  }
  close(): void { if (this.usable) { this.usable = false; this.db.close(); } }
}
// Separate, explicitly initialized composite journal. No runtime migration,
// lease stealing, automatic resume or release of an unresolved operation.
// Until the production bootstrap coordinates all three stores, this is NOT
// a replacement for the widget Dashboard gate or incumbent JSON fences.
const COMPOSITE_APP_ID = 0x434d5231;
const compositeDDL = `CREATE TABLE composite_jobs (
  workspace TEXT NOT NULL, key_digest TEXT NOT NULL, principal TEXT NOT NULL,
  receipt_id TEXT NOT NULL UNIQUE, operation TEXT NOT NULL,
  fingerprint TEXT NOT NULL, plan_digest TEXT NOT NULL, plan TEXT NOT NULL, phase_count INTEGER NOT NULL CHECK(phase_count BETWEEN 1 AND 64),
  phase_index INTEGER NOT NULL CHECK(phase_index >= 0 AND phase_index <= phase_count),
  state TEXT NOT NULL CHECK(state IN ('PREPARED','CALL_STARTED','PROVIDER_ACK','VERIFIED','AMBIGUOUS')),
  effects TEXT NOT NULL, PRIMARY KEY(workspace,key_digest)
) STRICT`;
export type CompositeOperation = "apply_dashboard_manifest" | "reconcile_dashboard" | "render_visual_component";
export type CompositeEffect = Readonly<{ phase: string; id: string }>;
export type CompositePlanStep = Readonly<{ kind: string; descriptor: string }>;
export type CompositeLease = Readonly<{ receiptId: string; scope: ReceiptScope; keyDigest: string; planDigest: string; count: number; parent?: UnifiedLease }>;
function compositeParentWitness(parent:UnifiedLease) {
  return {owner:parent.owner,epoch:parent.epoch,token:parent.token,keyDigest:parent.keyDigest,
    operation:parent.operation,fingerprint:parent.fingerprint,
    workspaceId:parent.scope.workspaceId,principalId:parent.scope.principalId};
}
export class CompositeMutationReceipts {
  private usable = true;
  private readonly db: DatabaseSync;
  private readonly options: LedgerOptions;
  private readonly fileId: string;
  private unified?: UnifiedMutationAdmission;
  bindUnifiedAdmission(gate:UnifiedMutationAdmission):void {
    if(!(gate instanceof UnifiedMutationAdmission)||!gate.matchesCompositeStore(this)||(this.unified!==undefined&&this.unified!==gate))throw Error("composite authority mismatch");
    this.unified=gate;
  }
  private constructor(db: DatabaseSync, options: LedgerOptions, fileId: string) { this.db=db; this.options=options; this.fileId=fileId; }
  static open(options: LedgerOptions): { kind: "opened"; store: CompositeMutationReceipts } | Refusal {
    const SQLite = loadSQLite(); if (!SQLite) return refused("unsupported_runtime");
    let db: DatabaseSync | undefined;
    try {
      if (!options || typeof options.verifyScope !== "function" || typeof options.verifyLocalPath !== "function" || (options.mode !== undefined && options.mode !== "open" && options.mode !== "initialize")) return refused("invalid_input_or_scope");
      const fixed={...options}, file=canonicalPath(fixed.databasePath,fixed.verifyLocalPath);
      checkSidecars(file);
      if (fixed.mode === "initialize") closeSync(openSync(file,"wx",0o600));
      const fileId=fileIdentity(file); db=new SQLite(file);
      db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE");
      if(fixed.mode === "initialize") db.exec(compositeDDL+`; PRAGMA application_id=${COMPOSITE_APP_ID}; PRAGMA user_version=1`);
      const store=new CompositeMutationReceipts(db,fixed,fileId); store.checkSchema();
      if(db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw Error("composite integrity");
      db.exec("COMMIT"); store.checkBackend(); return {kind:"opened",store};
    } catch {try{db?.close();}catch{} return refused("backend_unavailable");}
  }
  private checkBackend(): void {
    const file=canonicalPath(this.options.databasePath,this.options.verifyLocalPath);
    if(fileIdentity(file)!==this.fileId) throw Error("composite store replaced"); checkSidecars(file);
  }
  private checkSchema(): void {
    const db=this.db, rows=db.prepare("SELECT name,type,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all();
    if(db.prepare("PRAGMA application_id").get()?.application_id!==COMPOSITE_APP_ID || db.prepare("PRAGMA user_version").get()?.user_version!==1 || db.prepare("PRAGMA journal_mode").get()?.journal_mode!=="delete" || db.prepare("PRAGMA synchronous").get()?.synchronous!==2 || rows.length!==1 || rows[0].name!=="composite_jobs" || rows[0].type!=="table" || rows[0].sql!==compositeDDL) throw Error("composite schema mismatch");
  }
  private transaction<T>(fn:()=>T): T | undefined {
    if(!this.usable)return;
    try{this.checkBackend();this.db.exec("BEGIN IMMEDIATE");this.checkSchema();const result=fn();this.db.exec("COMMIT");this.checkBackend();return result;}
    catch{try{this.db.exec("ROLLBACK");}catch{} try{this.close();}catch{} return;}
  }
  private scope(input: ReceiptScope): ReceiptScope {
    const scope=Object.freeze({workspaceId:uuid(input.workspaceId),principalId:uuid(input.principalId)});
    if(/^0{32}$/.test(scope.workspaceId)||/^0{32}$/.test(scope.principalId)||this.options.verifyScope(scope)!==true)throw Error("scope denied");return scope;
  }
  admissionStamp():string|undefined {
    try{if(!this.usable)return;this.checkBackend();this.checkSchema();return digest(JSON.stringify([this.options.databasePath,this.fileId,COMPOSITE_APP_ID]));}catch{return;}
  }
  admissionClear(input:ReceiptScope):boolean {
    try{const scope=this.scope(input);return !!this.admissionStamp()&&!this.db.prepare("SELECT 1 FROM composite_jobs WHERE workspace=? AND state!='VERIFIED' LIMIT 1").get(scope.workspaceId);}catch{return false;}
  }
  admissionKeyUnused(input:ReceiptScope,key:string):boolean {
    try{const scope=this.scope(input);return !!this.admissionStamp()&&validCallerMutationKey(key)&&!this.db.prepare("SELECT 1 FROM composite_jobs WHERE workspace=? AND key_digest=? LIMIT 1").get(scope.workspaceId,digest("notionawkoy:composite-key:v1\0"+key));}catch{return false;}
  }
  admissionVerified(input:ReceiptScope,receiptId:string,operation:CompositeOperation,fingerprint:string):boolean {
    try{const scope=this.scope(input);if(!this.admissionStamp())return false;
      const row=this.db.prepare("SELECT phase_count,phase_index,plan_digest,plan,effects FROM composite_jobs WHERE workspace=? AND principal=? AND receipt_id=? AND operation=? AND fingerprint=? AND state='VERIFIED'").get(scope.workspaceId,scope.principalId,receiptId,operation,fingerprint);
      if(!row||row.phase_count!==row.phase_index||typeof row.plan!=="string"||typeof row.effects!=="string"||digest("notionawkoy:composite-plan:v1\0"+row.plan)!==row.plan_digest)return false;
      const parsed:unknown=JSON.parse(row.plan),effects=JSON.parse(row.effects);
      const linked=parsed!==null&&typeof parsed==="object"&&!Array.isArray(parsed)?parsed as {parent?:unknown;phases?:unknown}:undefined;
      const plan=linked?.phases??parsed;
      if(linked){
        const p=linked.parent as Record<string,unknown>|undefined;
        if(!p||typeof p.owner!=="string"||typeof p.token!=="string"||typeof p.epoch!=="number"||p.epoch<1||!Number.isSafeInteger(p.epoch)||
          p.workspaceId!==scope.workspaceId||p.principalId!==scope.principalId||p.operation!==operation||p.fingerprint!==fingerprint||typeof p.keyDigest!=="string")return false;
      }
      return Array.isArray(plan)&&Array.isArray(effects)&&plan.length===row.phase_count&&effects.length===plan.length&&effects.every((e,i)=>e.phase===plan[i].kind&&!/^0{32}$/.test(uuid(e.id)));
    }catch{return false;}
  }
  // Exact submission lookup: never exposes the parent token or authorizes SEND.
  inspectSubmission(input:ReceiptScope,key:string,operation:CompositeOperation,fingerprint:string):{receiptId:string;state:string;index:number;plan:CompositePlanStep[];effects:CompositeEffect[]}|undefined {
    try{
      const scope=this.scope(input);if(!validCallerMutationKey(key)||!(/^[a-f0-9]{64}$/).test(fingerprint))return;
      return this.transaction(()=>{
        const row=this.db.prepare("SELECT receipt_id,state,phase_index,phase_count,plan,plan_digest,effects FROM composite_jobs WHERE workspace=? AND principal=? AND key_digest=? AND operation=? AND fingerprint=?").get(scope.workspaceId,scope.principalId,digest("notionawkoy:composite-key:v1\0"+key),operation,fingerprint);
        if(!row||typeof row.receipt_id!=="string"||typeof row.plan!=="string"||typeof row.effects!=="string"||typeof row.phase_index!=="number"||typeof row.state!=="string"||digest("notionawkoy:composite-plan:v1\0"+row.plan)!==row.plan_digest)return;
        const raw=JSON.parse(row.plan),plan=Array.isArray(raw)?raw:raw.phases,effects=JSON.parse(row.effects),index=row.phase_index;
        if(!Array.isArray(plan)||plan.length!==row.phase_count||plan.length<1||plan.length>64||!Number.isSafeInteger(index)||index<0||index>plan.length||!["PREPARED","CALL_STARTED","PROVIDER_ACK","VERIFIED","AMBIGUOUS"].includes(row.state)||!Array.isArray(effects)||effects.length!==index+(row.state==="PROVIDER_ACK"?1:0)||((row.state==="VERIFIED")!==(index===plan.length)))return;
        if(!plan.every(p=>p&&/^[a-z_]{1,64}$/.test(p.kind)&&/^[a-f0-9]{64}$/.test(p.descriptor))||!effects.every((e,i)=>e&&e.phase===plan[i]?.kind&&!/^0{32}$/.test(uuid(e.id))))return;
        if(this.unified&&(!raw.parent||raw.parent.workspaceId!==scope.workspaceId||raw.parent.principalId!==scope.principalId||raw.parent.operation!==operation||raw.parent.fingerprint!==fingerprint||raw.parent.keyDigest!==digest("notionawkoy:unified-key:v1\0"+key)))return;
        return {receiptId:row.receipt_id,state:row.state,index,plan:plan.map(p=>({kind:p.kind,descriptor:p.descriptor})),effects:effects.map(e=>({phase:e.phase,id:uuid(e.id)}))};
      });
    }catch{return;}
  }
  admit(input:ReceiptScope,key:unknown,operation:CompositeOperation,fingerprint:string,plan:readonly CompositePlanStep[],parent?:UnifiedLease): CompositeLease | undefined {
    try {
      const scope=this.scope(input),count=plan.length;
      if(!Array.isArray(plan)||plan.some(p=>!p||!(/^[a-z_]{1,64}$/).test(p.kind)||!(/^[a-f0-9]{64}$/).test(p.descriptor)))return;
      if(this.unified&&!parent)return;
      if(parent&&(!this.unified||parent.operation!==operation||parent.fingerprint!==fingerprint||parent.keyDigest!==digest("notionawkoy:unified-key:v1\0"+key)||parent.scope.workspaceId!==scope.workspaceId||parent.scope.principalId!==scope.principalId||!this.unified.active(parent)))return;
      const phases=plan.map(p=>({kind:p.kind,descriptor:p.descriptor}));
      const planText=JSON.stringify(parent?{parent:compositeParentWitness(parent),phases}:phases);
      const planDigest=digest("notionawkoy:composite-plan:v1\0"+planText);
      if(!validCallerMutationKey(key)||!["apply_dashboard_manifest","reconcile_dashboard","render_visual_component"].includes(operation)||!(/^[a-f0-9]{64}$/).test(fingerprint)||!(/^[a-f0-9]{64}$/).test(planDigest)||!Number.isSafeInteger(count)||count<1||count>64)return;
      const keyDigest=digest("notionawkoy:composite-key:v1\0"+key), receiptId=randomUUID();
      const insert=()=>this.transaction(()=>{
        // Workspace-wide unresolved fence (including other principals and keys).
        // No replay of even VERIFIED jobs; recovery must read native evidence.
        if(this.db.prepare("SELECT 1 FROM composite_jobs WHERE workspace=? AND (key_digest=? OR (operation=? AND fingerprint=?) OR state!='VERIFIED') LIMIT 1").get(scope.workspaceId,keyDigest,operation,fingerprint))return;
        const inserted=this.db.prepare("INSERT INTO composite_jobs VALUES(?,?,?,?,?,?,?,?,?,0,'PREPARED','[]')").run(scope.workspaceId,keyDigest,scope.principalId,receiptId,operation,fingerprint,planDigest,planText,count);
        if(Number(inserted.changes)!==1)throw Error("admission write unconfirmed");
        return Object.freeze({receiptId,scope,keyDigest,planDigest,count,...(parent?{parent}:{})});
      });
      // Lock the parent database across child admission and its commit.
      return parent?this.unified?.withActiveLease(parent,insert):insert();
    }catch{return;}
  }
  private change(lease:CompositeLease,index:number,from:string,to:string,effect?:CompositeEffect,advance=false): boolean {
    try{
      const scope=this.scope(lease.scope);
      if(this.unified&&!lease.parent)return false;
      if(lease.parent&&!this.unified)return false;
      if(!Number.isSafeInteger(index)||index<0||index>=lease.count)return false;
      const update=()=>this.transaction(()=>{
        const args=[scope.workspaceId,lease.keyDigest,scope.principalId,lease.receiptId,lease.planDigest,lease.count,index,from] as const;
        const where="workspace=? AND key_digest=? AND principal=? AND receipt_id=? AND plan_digest=? AND phase_count=? AND phase_index=? AND state=?";
        const row=this.db.prepare("SELECT effects,plan FROM composite_jobs WHERE "+where).get(...args);
        if(!row || typeof row.effects!=="string"||typeof row.plan!=="string")return false;
        const persisted:unknown=JSON.parse(row.plan);
        const linked=persisted!==null&&typeof persisted==="object"&&!Array.isArray(persisted)?persisted as {parent?:unknown;phases?:unknown}:undefined;
        if(lease.parent){
          if(!this.unified||!linked||JSON.stringify(linked.parent)!==JSON.stringify(compositeParentWitness(lease.parent)))return false;
        }else if(!Array.isArray(persisted))return false;
        const plan=linked?.phases??persisted;
        if(!Array.isArray(plan)||plan.length!==lease.count||digest("notionawkoy:composite-plan:v1\0"+row.plan)!==lease.planDigest||plan.some(p=>!p||!(/^[a-z_]{1,64}$/).test(p.kind)||!(/^[a-f0-9]{64}$/).test(p.descriptor)))throw Error("invalid phase plan");
        const effects=JSON.parse(row.effects) as CompositeEffect[];
        if(!Array.isArray(effects)||effects.length!==(from==="PROVIDER_ACK"?index+1:index))throw Error("invalid phase history");
        if(effects.some((e,i)=>!e||e.phase!==plan[i].kind||/^0{32}$/.test(uuid(e.id))))throw Error("invalid effect history");
        if(effect){const id=uuid(effect.id);if(/^0{32}$/.test(id)||effect.phase!==plan[index].kind)return false;effects.push({phase:effect.phase,id});}
        const next=index+(advance?1:0);
        const result=this.db.prepare("UPDATE composite_jobs SET state=?, phase_index=?, effects=? WHERE "+where).run(to,next,JSON.stringify(effects),...args);
        return Number(result.changes)===1;
      })===true;
      // Recovery uses BEGIN IMMEDIATE on the same parent database, so it
      // cannot rotate between authority validation and the child commit.
      return lease.parent?this.unified!.withActiveLease(lease.parent,update)===true:update();
    }catch{return false;}
  }
  start(lease:CompositeLease,index:number):boolean{return this.change(lease,index,"PREPARED","CALL_STARTED");}
  acknowledge(lease:CompositeLease,index:number,effect:CompositeEffect):boolean{return this.change(lease,index,"CALL_STARTED","PROVIDER_ACK",effect);}
  ambiguous(lease:CompositeLease,index:number):boolean{return this.change(lease,index,"CALL_STARTED","AMBIGUOUS");}
  verify(lease:CompositeLease,index:number):boolean{return this.change(lease,index,"PROVIDER_ACK",index+1===lease.count?"VERIFIED":"PREPARED",undefined,true);}
  close():void{if(this.usable){this.usable=false;this.db.close();}}
}
// The frozen incumbent journal is an additional fence, not a source of new
// permissions. Completeness (including pruned entries and quiesced writers)
// must be established by the trusted operator, never a request parameter.
export type FrozenLegacyFence = Readonly<{ databasePath:string; sha256:string; count:number; verifyLocalPath:LedgerOptions["verifyLocalPath"]; verifyComplete:(sha256:string,count:number)=>boolean }>;
function legacyObject(v:unknown):Record<string,unknown>{if(!v||typeof v!=="object"||Array.isArray(v))throw Error("legacy object");return v as Record<string,unknown>;}
function readFrozenLegacy(proof:FrozenLegacyFence,key?:string):{stamp:string;clear:boolean;unused:boolean}{
  const file=canonicalPath(proof.databasePath,proof.verifyLocalPath),id=fileIdentity(file);
  if(!(/^[a-f0-9]{64}$/).test(proof.sha256)||!Number.isSafeInteger(proof.count)||proof.count<1||lstatSync(file).size>64*1024*1024)throw Error("legacy proof invalid");
  const raw=readFileSync(file);if(raw.length>64*1024*1024||fileIdentity(file)!==id||createHash("sha256").update(raw).digest("hex")!==proof.sha256)throw Error("legacy snapshot changed");
  const root=legacyObject(JSON.parse(raw.toString("utf8")));
  if(!raw.equals(Buffer.from(JSON.stringify(root,null,2)+"\n"))||root.version!==1||typeof root.hash_salt!=="string"||root.hash_salt.length<32||root.target_admission_witnesses!==undefined)throw Error("legacy contract invalid");
  // A missing claim inventory is unknown history, not an empty inventory.
  // Match v4 migration: only an explicit empty map can establish no target claims.
  if(!Object.hasOwn(root,"target_claims"))throw Error("legacy target claims inventory missing");
  const entries=legacyObject(root.entries),claims=legacyObject(root.target_claims);
  if(Object.keys(entries).length!==proof.count||proof.verifyComplete(proof.sha256,proof.count)!==true)throw Error("legacy completeness unavailable");
  let clear=Object.keys(claims).length===0;
  for(const [hash,value] of Object.entries(entries)){
    const e=legacyObject(value);
    if(!(/^[a-f0-9]{64}$/).test(hash)||e.key_hash!==hash||typeof e.operation!=="string"||!e.operation||!(["completed","pending","indeterminate","failed"] as unknown[]).includes(e.state)||typeof e.downstream_write_attempted!=="boolean"||!Number.isSafeInteger(e.downstream_write_count)||Number(e.downstream_write_count)<0||e.downstream_write_attempted!==(Number(e.downstream_write_count)>0)||typeof e.updated_at!=="string"||!Number.isFinite(Date.parse(e.updated_at))||!Array.isArray(e.attempts)||!e.attempts.length||e.attempts.length!==e.submitted_attempt_count||!Array.isArray(e.effect_identifiers)||e.effect_identifiers.some(x=>typeof x!=="string"))throw Error("legacy entry invalid");
    if(e.state==="completed"&&typeof e.operation_result_ok!=="boolean")throw Error("legacy result invalid");
    if(e.state==="pending"||e.state==="indeterminate"||(e.downstream_write_attempted&&(e.state!=="completed"||e.operation_result_ok!==true||!e.effect_identifiers.length)))clear=false;
    for(const field of ["phase_progress","item_progress"]){
      if(e[field]===undefined)continue;
      for(const v of Object.values(legacyObject(e[field]))){const item=legacyObject(v);if(field==="phase_progress"?item.status!=="response_verified":(item.status!=="settled"||item.safe_for_resume!==true))clear=false;}
    }
    if(e.target_claim_scopes!==undefined&&(!Array.isArray(e.target_claim_scopes)||e.target_claim_scopes.length))clear=false;
  }
  const unused=key===undefined||!Object.hasOwn(entries,createHmac("sha256",root.hash_salt).update(key).digest("hex"));
  return {stamp:digest(JSON.stringify([file,id,proof.sha256,proof.count])),clear,unused};
}
const UNIFIED_APP_ID=0x554d4131;
const unifiedConfigDDL=`CREATE TABLE unified_config (id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT NOT NULL) STRICT`;
const unifiedJobsDDL=`CREATE TABLE unified_jobs (
  workspace TEXT NOT NULL, key_digest TEXT NOT NULL, principal TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE, owner TEXT NOT NULL, epoch INTEGER NOT NULL CHECK(epoch >= 1), operation TEXT NOT NULL, fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('ACTIVE','PROVIDER_ACK','QUARANTINED','VERIFIED','NO_WRITE')), effect_id TEXT,
  CHECK((state IN ('ACTIVE','NO_WRITE') AND effect_id IS NULL) OR
    (state IN ('PROVIDER_ACK','VERIFIED') AND effect_id IS NOT NULL) OR state='QUARANTINED'),
  PRIMARY KEY(workspace,key_digest)
) STRICT`;
export type UnifiedOperation=CallerKeyOperation|CompositeOperation;
export type UnifiedLease=Readonly<{scope:ReceiptScope;keyDigest:string;token:string;owner:string;epoch:number;operation:UnifiedOperation;fingerprint:string}>;
export type UnifiedStores=Readonly<{widgets:DashboardWidgetReceipts;keys:CallerKeyBindings;composites:CompositeMutationReceipts;legacy:FrozenLegacyFence}>;
export class UnifiedMutationAdmission {
  private usable=true;
  private readonly db:DatabaseSync;
  private readonly options:LedgerOptions;
  private readonly fileId:string;
  private readonly stores:UnifiedStores;
  private readonly binding:string;
  private readonly owner=randomUUID();
  private readonly verifyOldExecutorExcluded?: (oldOwner:string,oldEpoch:number)=>boolean;
  private constructor(db:DatabaseSync,options:LedgerOptions,fileId:string,stores:UnifiedStores,binding:string,verifyOldExecutorExcluded?: (oldOwner:string,oldEpoch:number)=>boolean){this.db=db;this.options=options;this.fileId=fileId;this.stores=stores;this.binding=binding;this.verifyOldExecutorExcluded=verifyOldExecutorExcluded;}
  private static binding(stores:UnifiedStores,legacyStamp:string):string{
    const ids=[stores.widgets.admissionStamp(),stores.keys.admissionStamp(),stores.composites.admissionStamp(),legacyStamp];
    if(ids.some(x=>!x)||new Set(ids).size!==4)throw Error("unavailable stores");return digest(JSON.stringify(ids));
  }
  static open(options:LedgerOptions,stores:UnifiedStores,host?:Readonly<{verifyOldExecutorExcluded:(oldOwner:string,oldEpoch:number)=>boolean}>):{kind:"opened";admission:UnifiedMutationAdmission}|Refusal{
    const SQLite=loadSQLite();if(!SQLite)return refused("unsupported_runtime");let db:DatabaseSync|undefined;
    try{
      if(!options||typeof options.verifyScope!=="function"||typeof options.verifyLocalPath!=="function"||(options.mode!==undefined&&options.mode!=="open"&&options.mode!=="initialize")||!(stores.widgets instanceof DashboardWidgetReceipts)||!(stores.keys instanceof CallerKeyBindings)||!(stores.composites instanceof CompositeMutationReceipts))return refused("invalid_input_or_scope");
      const fixed={...options},pinned=Object.freeze({...stores,legacy:Object.freeze({...stores.legacy})}),legacy=readFrozenLegacy(pinned.legacy),binding=UnifiedMutationAdmission.binding(pinned,legacy.stamp);
      const file=canonicalPath(fixed.databasePath,fixed.verifyLocalPath);checkSidecars(file);
      if(fixed.mode==="initialize")closeSync(openSync(file,"wx",0o600));const fileId=fileIdentity(file);db=new SQLite(file);
      db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE");
      if(fixed.mode==="initialize"){db.exec(unifiedConfigDDL+";"+unifiedJobsDDL+`; PRAGMA application_id=${UNIFIED_APP_ID}; PRAGMA user_version=3`);db.prepare("INSERT INTO unified_config VALUES(1,?)").run(binding);}
      const gate=new UnifiedMutationAdmission(db,fixed,fileId,pinned,binding,host?.verifyOldExecutorExcluded);gate.checkSchema();
      if(db.prepare("PRAGMA quick_check").get()?.quick_check!=="ok")throw Error("unified integrity");db.exec("COMMIT");gate.checkBackend();return {kind:"opened",admission:gate};
    }catch{try{db?.close();}catch{}return refused("backend_unavailable");}
  }
  matchesWidgetStores(widgets:DashboardWidgetReceipts,keys:CallerKeyBindings|undefined):boolean{return widgets===this.stores.widgets&&keys===this.stores.keys;}
  matchesCompositeStore(composites:CompositeMutationReceipts):boolean{return composites===this.stores.composites;}
  private checkBackend():void{const file=canonicalPath(this.options.databasePath,this.options.verifyLocalPath);if(fileIdentity(file)!==this.fileId)throw Error("unified store replaced");checkSidecars(file);}
  private checkSchema():void{
    const db=this.db,rows=db.prepare("SELECT name,type,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all();
    if(db.prepare("PRAGMA application_id").get()?.application_id!==UNIFIED_APP_ID||db.prepare("PRAGMA user_version").get()?.user_version!==3||db.prepare("PRAGMA journal_mode").get()?.journal_mode!=="delete"||db.prepare("PRAGMA synchronous").get()?.synchronous!==2||rows.length!==2||rows[0].name!=="unified_config"||rows[0].sql!==unifiedConfigDDL||rows[1].name!=="unified_jobs"||rows[1].sql!==unifiedJobsDDL||db.prepare("SELECT binding FROM unified_config WHERE id=1").get()?.binding!==this.binding)throw Error("unified schema mismatch");
  }
  private transaction<T>(fn:()=>T):T|undefined{if(!this.usable)return;try{this.checkBackend();this.db.exec("BEGIN IMMEDIATE");this.checkSchema();const v=fn();this.db.exec("COMMIT");this.checkBackend();return v;}catch{try{this.db.exec("ROLLBACK");}catch{}try{this.close();}catch{}return;}}
  private scope(input:ReceiptScope):ReceiptScope{const s=Object.freeze({workspaceId:uuid(input.workspaceId),principalId:uuid(input.principalId)});if(/^0{32}$/.test(s.workspaceId)||/^0{32}$/.test(s.principalId)||this.options.verifyScope(s)!==true)throw Error("scope denied");return s;}
  private historyClear(key?:string):boolean{const legacy=readFrozenLegacy(this.stores.legacy,key);return legacy.clear&&legacy.unused&&UnifiedMutationAdmission.binding(this.stores,legacy.stamp)===this.binding;}
  private childrenClear(scope:ReceiptScope):boolean{return this.stores.widgets.admissionClear(scope)&&this.stores.composites.admissionClear(scope);}
  admit(input:ReceiptScope,key:unknown,operation:UnifiedOperation,fingerprint:string):UnifiedLease|undefined{
    try{const scope=this.scope(input);if(!validCallerMutationKey(key)||!(["create_view","ensure_dashboard_widget","apply_dashboard_manifest","reconcile_dashboard","render_visual_component"] as unknown[]).includes(operation)||!(/^[a-f0-9]{64}$/).test(fingerprint))return;
      const keyDigest=digest("notionawkoy:unified-key:v1\0"+key),token=randomUUID();
      return this.transaction(()=>{
        if(!this.historyClear(key)||!this.childrenClear(scope)||!this.stores.keys.admissionKeyUnused(scope,key)||!this.stores.composites.admissionKeyUnused(scope,key)||this.db.prepare("SELECT 1 FROM unified_jobs WHERE workspace=? AND (key_digest=? OR state NOT IN ('VERIFIED','NO_WRITE')) LIMIT 1").get(scope.workspaceId,keyDigest))return;
        if(Number(this.db.prepare("INSERT INTO unified_jobs VALUES(?,?,?,?,?,1,?,?,'ACTIVE',NULL)").run(scope.workspaceId,keyDigest,scope.principalId,token,this.owner,operation,fingerprint).changes)!==1)throw Error("unified admission unconfirmed");return Object.freeze({scope,keyDigest,token,owner:this.owner,epoch:1,operation,fingerprint});
      });
    }catch{return;}
  }
  // A new key cannot trigger schema reads while an unresolved job owns
  // this workspace. Exact-key read-only recovery remains admissible.
  canResolveWidget(input:ReceiptScope,key:string,operation:CallerKeyOperation):boolean{
    try{const scope=this.scope(input);if(!validCallerMutationKey(key))return false;
      const digestKey=digest("notionawkoy:unified-key:v1\0"+key);
      return this.transaction(()=>{
        if(!this.historyClear())return false;
        const current=this.db.prepare("SELECT principal,operation,key_digest FROM unified_jobs WHERE workspace=? AND state NOT IN ('VERIFIED','NO_WRITE')").all(scope.workspaceId);
        return current.length===0||current.length===1&&current[0].principal===scope.principalId&&current[0].operation===operation&&current[0].key_digest===digestKey;
      })===true;
    }catch{return false;}
  }
  seenCallerOperation(input:ReceiptScope,key:string,operation:UnifiedOperation):boolean{
    try{const scope=this.scope(input);if(!validCallerMutationKey(key))return false;
      return this.transaction(()=>!!this.db.prepare("SELECT 1 FROM unified_jobs WHERE workspace=? AND principal=? AND key_digest=? AND operation=?").get(scope.workspaceId,scope.principalId,digest("notionawkoy:unified-key:v1\0"+key),operation))===true;
    }catch{return false;}
  }
  // Same-operation retransmission is a durable HOLD, not a fresh permit.
  // A key reused for a different operation/intent remains a refusal.
  seenExactSubmission(input:ReceiptScope,key:string,operation:UnifiedOperation,fingerprint:string):boolean {
    try{
      const scope=this.scope(input);
      if(!validCallerMutationKey(key)||!(/^[a-f0-9]{64}$/).test(fingerprint))return false;
      const keyDigest=digest("notionawkoy:unified-key:v1\0"+key);
      return this.transaction(()=>!!this.db.prepare("SELECT 1 FROM unified_jobs WHERE workspace=? AND key_digest=? AND principal=? AND operation=? AND fingerprint=? LIMIT 1").get(scope.workspaceId,keyDigest,scope.principalId,operation,fingerprint))===true;
    }catch{return false;}
  }
  settleWidgetNoWrite(lease:UnifiedLease,key:WidgetKey,fp:Fingerprint,callerKey:string):boolean {
    if((lease.operation!=="create_view"&&lease.operation!=="ensure_dashboard_widget")||lease.fingerprint!==fp.sha256||lease.keyDigest!==digest("notionawkoy:unified-key:v1\0"+callerKey))return false;
    try{return this.transaction(()=>{
      if(lease.owner!==this.owner||!this.historyClear()||
        !this.stores.keys.matchesExact(lease.scope,callerKey,lease.operation as CallerKeyOperation,fp.sha256)||
        !this.db.prepare("SELECT 1 FROM unified_jobs WHERE "+UnifiedMutationAdmission.predicate).get(...this.args(lease)))return false;
      const outcome=this.stores.widgets.confirmPreSendNoWrite(lease.scope,key,fp,lease.owner);
      if((outcome.kind!=="updated"&&outcome.kind!=="observed")||outcome.receipt.state!=="NO_WRITE"||!this.childrenClear(lease.scope))return false;
      return Number(this.db.prepare("UPDATE unified_jobs SET state='NO_WRITE' WHERE "+UnifiedMutationAdmission.predicate).run(...this.args(lease)).changes)===1;
    })===true;}catch{return false;}
  }
  // Recover only a child NO_WRITE already persisted by the original owner.
  // A PREPARED row alone does not establish that owner has refused the send.
  reconcileWidgetNoWrite(input:ReceiptScope,callerKey:string,operation:CallerKeyOperation,key:WidgetKey,fp:Fingerprint):boolean{
    try{const scope=this.scope(input);return this.transaction(()=>{
      if(!this.historyClear()||!this.stores.keys.matchesExact(scope,callerKey,operation,fp.sha256))return false;
      const args=[scope.workspaceId,scope.principalId,digest("notionawkoy:unified-key:v1\0"+callerKey),operation,fp.sha256] as const;
      const job=this.db.prepare("SELECT owner,state FROM unified_jobs WHERE workspace=? AND principal=? AND key_digest=? AND operation=? AND fingerprint=? AND state IN ('ACTIVE','NO_WRITE')").get(...args);
      if(!job||typeof job.owner!=="string")return false;
      if(job.state==="NO_WRITE")return true;
      if(!this.stores.widgets.observedNoWrite(scope,key,fp,job.owner)||!this.childrenClear(scope))return false;
      return Number(this.db.prepare("UPDATE unified_jobs SET state='NO_WRITE' WHERE workspace=? AND principal=? AND key_digest=? AND operation=? AND fingerprint=? AND owner=? AND state='ACTIVE'").run(...args,job.owner).changes)===1;
    })===true;}catch{return false;}
  }
  // Exact-key native ACK reconciliation is read-only at the provider. Never
  // manufacture an ACK from a same-name child, admit a second SEND, or bypass
  // the explicit quarantine/exclusion protocol for an abandoned owner.
  private acknowledgedJob(scope:ReceiptScope,key:string,operation:CallerKeyOperation,fp:Fingerprint){
    if(!this.historyClear()||!validCallerMutationKey(key)||!this.stores.keys.matchesExact(scope,key,operation,fp.sha256))return;
    return this.db.prepare("SELECT owner,state,effect_id FROM unified_jobs WHERE workspace=? AND principal=? AND key_digest=? AND operation=? AND fingerprint=? AND state IN ('ACTIVE','PROVIDER_ACK','VERIFIED')").get(scope.workspaceId,scope.principalId,digest("notionawkoy:unified-key:v1\0"+key),operation,fp.sha256);
  }
  // Persist the exact child's ACK in the parent journal before native
  // verification. The parent no longer has an ACTIVE send permit.
  acknowledgeWidget(lease:UnifiedLease,key:WidgetKey,fp:Fingerprint,callerKey:string,providerId:string):boolean{
    try{
      const id=uuid(providerId);
      if((lease.operation!=="create_view"&&lease.operation!=="ensure_dashboard_widget")||lease.fingerprint!==fp.sha256||
        lease.keyDigest!==digest("notionawkoy:unified-key:v1\0"+callerKey)||/^0{32}$/.test(id))return false;
      return this.transaction(()=>{
        if(lease.owner!==this.owner||!this.historyClear()||
          !this.stores.keys.matchesExact(lease.scope,callerKey,lease.operation as CallerKeyOperation,fp.sha256)||
          !this.db.prepare("SELECT 1 FROM unified_jobs WHERE "+UnifiedMutationAdmission.predicate).get(...this.args(lease)))return false;
        const child=this.stores.widgets.acknowledgedEffect(lease.scope,key,fp,lease.owner);
        if(child.kind!=="observed"||child.receipt.state!=="PROVIDER_ACK"||child.receipt.providerId!==id)return false;
        return Number(this.db.prepare("UPDATE unified_jobs SET state='PROVIDER_ACK',effect_id=? WHERE "+UnifiedMutationAdmission.predicate).run(id,...this.args(lease)).changes)===1;
      })===true;
    }catch{return false;}
  }
  acknowledgeRecoveredWidget(input:ReceiptScope,callerKey:string,operation:CallerKeyOperation,key:WidgetKey,fp:Fingerprint,providerId:string):boolean{
    try{const scope=this.scope(input),id=uuid(providerId);return this.transaction(()=>{
      const job=this.acknowledgedJob(scope,callerKey,operation,fp);
      if(!job||typeof job.owner!=="string"||/^0{32}$/.test(id))return false;
      const child=job.state==="VERIFIED"?this.stores.widgets.inspect(scope,key):this.stores.widgets.acknowledgedEffect(scope,key,fp,job.owner);
      if(child.kind!=="observed"||child.receipt.providerId!==id||child.receipt.fingerprint.version!==fp.version||child.receipt.fingerprint.sha256!==fp.sha256||
        (child.receipt.state!=="VERIFIED"&&child.receipt.state!=="PROVIDER_ACK"))return false;
      if(job.state==="VERIFIED"||job.state==="PROVIDER_ACK")return job.effect_id===id;
      return Number(this.db.prepare("UPDATE unified_jobs SET state='PROVIDER_ACK',effect_id=? WHERE workspace=? AND principal=? AND key_digest=? AND operation=? AND fingerprint=? AND owner=? AND state='ACTIVE'").run(id,scope.workspaceId,scope.principalId,digest("notionawkoy:unified-key:v1\0"+callerKey),operation,fp.sha256,job.owner).changes)===1;
    })===true;}catch{return false;}
  }
  acknowledgedWidget(input:ReceiptScope,key:string,operation:CallerKeyOperation,widgetKey:WidgetKey,fp:Fingerprint):{providerId:string;settled:boolean}|undefined{
    try{const scope=this.scope(input);return this.transaction(()=>{
      const job=this.acknowledgedJob(scope,key,operation,fp);
      if(!job||typeof job.owner!=="string")return;
      const observed=job.state==="VERIFIED"?this.stores.widgets.inspect(scope,widgetKey):this.stores.widgets.acknowledgedEffect(scope,widgetKey,fp,job.owner);
      if(observed.kind!=="observed"||observed.receipt.fingerprint.version!==fp.version||observed.receipt.fingerprint.sha256!==fp.sha256||!observed.receipt.providerId)return;
      if(job.state==="VERIFIED"&&(observed.receipt.state!=="VERIFIED"||observed.receipt.providerId!==job.effect_id))return;
      if(job.state==="PROVIDER_ACK"&&observed.receipt.providerId!==job.effect_id)return;
      return {providerId:observed.receipt.providerId,settled:job.state==="VERIFIED"};
    });}catch{return;}
  }
  settleAcknowledgedWidget(input:ReceiptScope,key:string,operation:CallerKeyOperation,widgetKey:WidgetKey,fp:Fingerprint,providerId:string):boolean {
    try{const scope=this.scope(input),id=uuid(providerId);return this.transaction(()=>{
      const job=this.acknowledgedJob(scope,key,operation,fp);
      if(!job||typeof job.owner!=="string")return false;
      if(job.state==="VERIFIED"){
        const observed=this.stores.widgets.inspect(scope,widgetKey);
        return job.effect_id===id&&observed.kind==="observed"&&observed.receipt.state==="VERIFIED"&&observed.receipt.providerId===id&&observed.receipt.fingerprint.version===fp.version&&observed.receipt.fingerprint.sha256===fp.sha256;
      }
      if(job.state!=="PROVIDER_ACK"||job.effect_id!==id)return false;
      const result=this.stores.widgets.confirmAcknowledged(scope,widgetKey,fp,job.owner,id);
      if((result.kind!=="updated"&&result.kind!=="verified")||result.receipt.state!=="VERIFIED"||result.receipt.providerId!==id||!this.childrenClear(scope))return false;
      return Number(this.db.prepare("UPDATE unified_jobs SET state='VERIFIED',effect_id=? WHERE workspace=? AND principal=? AND key_digest=? AND operation=? AND fingerprint=? AND owner=? AND state='PROVIDER_ACK'").run(id,scope.workspaceId,scope.principalId,digest("notionawkoy:unified-key:v1\0"+key),operation,fp.sha256,job.owner).changes)===1;
    })===true;}catch{return false;}
  }
  private args(lease:UnifiedLease){const s=this.scope(lease.scope);return [s.workspaceId,lease.keyDigest,s.principalId,lease.token,lease.owner,lease.epoch,lease.operation,lease.fingerprint] as const;}
  private static readonly predicate="workspace=? AND key_digest=? AND principal=? AND token=? AND owner=? AND epoch=? AND operation=? AND fingerprint=? AND state='ACTIVE'";
  active(lease:UnifiedLease):boolean{try{return this.transaction(()=>lease.owner===this.owner&&this.historyClear()&&!!this.db.prepare("SELECT 1 FROM unified_jobs WHERE "+UnifiedMutationAdmission.predicate).get(...this.args(lease)))===true;}catch{return false;}}
  // Synchronously serialize the child commit under an exclusive parent lock.
  // Do not invoke asynchronous provider I/O through this callback.
  withActiveLease<T>(lease:UnifiedLease,mutation:()=>T):T|undefined {
    if(lease.owner!==this.owner||typeof mutation!=="function")return;
    return this.transaction(()=>{
      if(!this.historyClear()||!this.db.prepare("SELECT 1 FROM unified_jobs WHERE "+UnifiedMutationAdmission.predicate).get(...this.args(lease)))return;
      const result=mutation();
      if(result instanceof Promise)throw Error("asynchronous authority escape");
      return result;
    });
  }
  private settle(lease:UnifiedLease,effect:string,verify:()=>boolean):boolean{
    try{return this.transaction(()=>{if(lease.owner!==this.owner||!this.historyClear()||!this.childrenClear(lease.scope)||!verify())return false;return Number(this.db.prepare("UPDATE unified_jobs SET state='VERIFIED',effect_id=? WHERE "+UnifiedMutationAdmission.predicate).run(effect,...this.args(lease)).changes)===1;})===true;}catch{return false;}
  }
  settleWidget(lease:UnifiedLease,key:WidgetKey,fingerprint:Fingerprint,providerId:string,reused=false):boolean{
    if((lease.operation!=="create_view"&&lease.operation!=="ensure_dashboard_widget")||lease.fingerprint!==fingerprint.sha256)return false;
    try{
      const id=uuid(providerId);if(/^0{32}$/.test(id))return false;
      return this.transaction(()=>{
        if(lease.owner!==this.owner||!this.historyClear()||!this.childrenClear(lease.scope))return false;
        const child=this.stores.widgets.inspect(lease.scope,key);
        if(child.kind!=="observed"||child.receipt.state!=="VERIFIED"||child.receipt.providerId!==id||
          child.receipt.fingerprint.version!==fingerprint.version||child.receipt.fingerprint.sha256!==fingerprint.sha256)return false;
        const predicate=UnifiedMutationAdmission.predicate.replace("state='ACTIVE'",reused?"(state='ACTIVE' OR (state='PROVIDER_ACK' AND effect_id=?))":"state='PROVIDER_ACK' AND effect_id=?");
        return Number(this.db.prepare("UPDATE unified_jobs SET state='VERIFIED',effect_id=? WHERE "+predicate).run(id,...this.args(lease),id).changes)===1;
      })===true;
    }catch{return false;}
  }
  verifiedCompositeReceipt(input:ReceiptScope,key:string,operation:CompositeOperation,fingerprint:string):string|undefined{
    try{
      const scope=this.scope(input);if(!validCallerMutationKey(key)||!(/^[a-f0-9]{64}$/).test(fingerprint))return;
      return this.transaction(()=>{
        if(!this.historyClear())return;
        const row=this.db.prepare("SELECT effect_id FROM unified_jobs WHERE workspace=? AND principal=? AND key_digest=? AND operation=? AND fingerprint=? AND state='VERIFIED'").get(scope.workspaceId,scope.principalId,digest("notionawkoy:unified-key:v1\0"+key),operation,fingerprint);
        return typeof row?.effect_id==="string"&&this.stores.composites.admissionVerified(scope,row.effect_id,operation,fingerprint)?row.effect_id:undefined;
      });
    }catch{return;}
  }
  settleComposite(lease:UnifiedLease,receiptId:string):boolean{
    if(lease.operation==="create_view"||lease.operation==="ensure_dashboard_widget")return false;
    const operation=lease.operation;return this.settle(lease,receiptId,()=>this.stores.composites.admissionVerified(lease.scope,receiptId,operation,lease.fingerprint));
  }
  // Host-authorized recovery can only quarantine, never permit replay.
  // The native exclusion callback must prove the prior executor has exited;
  // an elapsed lease deadline alone cannot satisfy this predicate.
  quarantineAbandoned(input:ReceiptScope,keyDigest:string,oldToken:string):UnifiedLease|undefined {
    try{
      const scope=this.scope(input),original=oldToken;
      if(!this.verifyOldExecutorExcluded||!(/^[a-f0-9]{64}$/).test(keyDigest)||!(/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/).test(original))return;
      return this.transaction(()=>{
        const prior=this.db.prepare("SELECT owner,epoch,principal,operation,fingerprint,state FROM unified_jobs WHERE workspace=? AND key_digest=? AND token=?").get(scope.workspaceId,keyDigest,original);
        if(!prior||(prior.state!=="ACTIVE"&&prior.state!=="PROVIDER_ACK")||prior.principal!==scope.principalId||prior.owner===this.owner||typeof prior.owner!=="string"||typeof prior.epoch!=="number"||typeof prior.fingerprint!=="string"||!(/^[a-f0-9]{64}$/).test(prior.fingerprint)||!Number.isSafeInteger(prior.epoch)||prior.epoch<1||prior.epoch===Number.MAX_SAFE_INTEGER)return;
        if(this.verifyOldExecutorExcluded!(prior.owner,prior.epoch)!==true)return;
        const token=randomUUID(),epoch=prior.epoch+1;
        const changed=this.db.prepare("UPDATE unified_jobs SET owner=?,epoch=?,token=?,state='QUARANTINED' WHERE workspace=? AND key_digest=? AND principal=? AND token=? AND owner=? AND epoch=? AND state IN ('ACTIVE','PROVIDER_ACK')").run(this.owner,epoch,token,scope.workspaceId,keyDigest,scope.principalId,original,prior.owner,prior.epoch);
        if(Number(changed.changes)!==1)return;
        return Object.freeze({scope,keyDigest,token,owner:this.owner,epoch,operation:prior.operation as UnifiedOperation,fingerprint:prior.fingerprint});
      });
    }catch{return;}
  }
  // Settlement after a crash is permitted only for independently VERIFIED
  // child effects, never from the old token, an unverified ACK, or a signed URL.
  settleQuarantined(lease:UnifiedLease,receipt:Readonly<{kind:"widget";key:WidgetKey;fingerprint:Fingerprint;providerId:string}|{kind:"composite";receiptId:string}>):boolean {
    try{
      if(lease.owner!==this.owner||!this.historyClear()||!this.childrenClear(lease.scope))return false;
      const scope=this.scope(lease.scope);
      return this.transaction(()=>{
        const where="workspace=? AND key_digest=? AND principal=? AND token=? AND owner=? AND epoch=? AND operation=? AND fingerprint=? AND state='QUARANTINED'";
        const quarantined=this.db.prepare("SELECT effect_id FROM unified_jobs WHERE "+where).get(...this.args(lease));
        if(!quarantined)return false;
        let id:string|undefined;
        if(receipt.kind==="widget"&&(lease.operation==="create_view"||lease.operation==="ensure_dashboard_widget")){
          id=uuid(receipt.providerId);
          const result=this.stores.widgets.inspect(scope,receipt.key);
          if(result.kind!=="observed"||result.receipt.state!=="VERIFIED"||result.receipt.providerId!==id||result.receipt.fingerprint.sha256!==lease.fingerprint||receipt.fingerprint.sha256!==lease.fingerprint||result.receipt.fingerprint.version!==receipt.fingerprint.version)return false;
        }else if(receipt.kind==="composite"&&lease.operation!=="create_view"&&lease.operation!=="ensure_dashboard_widget"){
          id=uuid(receipt.receiptId);
          if(!this.stores.composites.admissionVerified(scope,id,lease.operation,lease.fingerprint))return false;
        }else return false;
        if(!id||/^0{32}$/.test(id)||(quarantined.effect_id!==null&&quarantined.effect_id!==id))return false;
        return Number(this.db.prepare("UPDATE unified_jobs SET state='VERIFIED',effect_id=? WHERE "+where).run(id,...this.args(lease)).changes)===1;
      })===true;
    }catch{return false;}
  }
  close():void{if(this.usable){this.usable=false;this.db.close();}}
}