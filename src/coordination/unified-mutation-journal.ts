import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, openSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// Source-only v4 successor. Never auto-initialize, import, or select at runtime.
// One SQLite transaction owns admission, caller identity, phases and provider ACK.
export type MutationScope = Readonly<{ workspaceId: string; principalId: string }>;
export type MutationIntent = Readonly<{
  scope: MutationScope; callerKey: string; operation: string; fingerprint: string;
  phases: readonly Readonly<{ kind: string; digest: string }>[];
}>;
export type MutationPermit = Readonly<{ jobId: string; keyDigest: string; token: string; scope: MutationScope }>;
export type MigrationWitness = Readonly<{
  rawLegacy: Buffer; sha256: string; count: number;
  verifyComplete: (sha256: string, count: number) => boolean;
}>;
export type JournalOptions = Readonly<{
  databasePath: string; mode: "open" | "initialize";
  verifyLocalPath: (real: string) => boolean;
  verifyScope: (scope: MutationScope) => boolean;
  migration?: MigrationWitness;
}>;
export type JournalOpen = { kind: "installed_pending_operator_receipt"; reason: string; databaseWitness: string; legacySha: string; legacyCount: number } |
  { kind: "refused"; reason: string } | { kind: "committed_unknown"; reason: string };
export class CommitOutcomeUnknown extends Error {
  constructor() { super("commit_outcome_unknown_requires_reconciliation; do not retry or resend"); this.name = "CommitOutcomeUnknown"; }
}
type JobRow = { job_id: string; token: string; state: string; phase_cursor: number;
  phase_count: number; operation: string; fingerprint: string; effect_id: string | null };
type PhaseRow = { state: string; effect_id: string | null; phase_digest: string };
const APP_ID = 0x4d4a5634; // MJV4
const VERSION = 4;
const uuid = (v: string): string => {
  if (typeof v !== "string" || !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(v) ||
    /^0{32}$/.test(v.replace(/-/g, ""))) throw Error("invalid UUID");
  return v.replace(/-/g, "").toLowerCase();
};
const hex = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const hash = (v: string | Buffer): string => createHash("sha256").update(v).digest("hex");
const ddl = [
  "CREATE TABLE mutation_meta (id INTEGER PRIMARY KEY CHECK(id=1), legacy_sha TEXT NOT NULL, legacy_count INTEGER NOT NULL CHECK(legacy_count>=0)) STRICT",
  "CREATE TABLE mutation_jobs (workspace TEXT NOT NULL, principal TEXT NOT NULL, key_digest TEXT NOT NULL, job_id TEXT NOT NULL UNIQUE, token TEXT NOT NULL, operation TEXT NOT NULL, fingerprint TEXT NOT NULL, phase_cursor INTEGER NOT NULL DEFAULT 0, phase_count INTEGER NOT NULL CHECK(phase_count BETWEEN 1 AND 64), state TEXT NOT NULL CHECK(state IN ('PREPARED','CALL_STARTED','VERIFIED','NO_WRITE')), effect_id TEXT, PRIMARY KEY(workspace,principal,key_digest), CHECK((state='VERIFIED' AND effect_id IS NOT NULL) OR (state<>'VERIFIED' AND effect_id IS NULL))) STRICT",
  "CREATE TABLE mutation_phases (workspace TEXT NOT NULL, principal TEXT NOT NULL, key_digest TEXT NOT NULL, phase_index INTEGER NOT NULL CHECK(phase_index BETWEEN 0 AND 63), kind TEXT NOT NULL, phase_digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('PREPARED','CALL_STARTED','PROVIDER_ACK','VERIFIED')), effect_id TEXT, PRIMARY KEY(workspace,principal,key_digest,phase_index), FOREIGN KEY(workspace,principal,key_digest) REFERENCES mutation_jobs(workspace,principal,key_digest), CHECK((state IN ('PROVIDER_ACK','VERIFIED') AND effect_id IS NOT NULL) OR (state IN ('PREPARED','CALL_STARTED') AND effect_id IS NULL))) STRICT",
  "CREATE TABLE migration_fences (workspace TEXT NOT NULL, principal TEXT NOT NULL, key_digest TEXT NOT NULL, legacy_sha TEXT NOT NULL, reason TEXT NOT NULL, PRIMARY KEY(workspace,principal,key_digest)) STRICT"
] as const;

function validatedPath(o: JournalOptions): string {
  if (!o || typeof o.databasePath !== "string" || !path.isAbsolute(o.databasePath) ||
      typeof o.verifyLocalPath !== "function" || typeof o.verifyScope !== "function") throw Error("invalid options");
  const target = path.normalize(o.databasePath);
  if (target !== o.databasePath || target.startsWith("\\\\") || target.includes("\0")) throw Error("invalid database path");
  const parent = realpathSync.native(path.dirname(target));
  if (parent !== path.dirname(target) || !o.verifyLocalPath(target)) throw Error("untrusted path");
  return target;
}
function fileWitness(file: string): string {
  const st = lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink()) throw Error("not a regular database");
  for (const suffix of ["-wal", "-shm", "-journal"]) if (existsSync(file + suffix)) throw Error("unexpected SQLite sidecar");
  return String(st.dev) + ":" + String(st.ino);
}
function validateLegacy(proof: MigrationWitness | undefined): { sha: string; count: number; fenced: boolean } {
  if (!proof || !Buffer.isBuffer(proof.rawLegacy) || proof.rawLegacy.length > 64 * 1024 * 1024 ||
      !hex(proof.sha256) || hash(proof.rawLegacy) !== proof.sha256 ||
      !Number.isSafeInteger(proof.count) || proof.count < 0 ||
      typeof proof.verifyComplete !== "function" || proof.verifyComplete(proof.sha256, proof.count) !== true)
    throw Error("migration proof missing");
  const raw = JSON.parse(proof.rawLegacy.toString("utf8")) as Record<string, unknown>;
  if (!raw || raw.version !== 1 || !raw.entries || typeof raw.entries !== "object" ||
      Array.isArray(raw.entries) || Object.keys(raw.entries).length !== proof.count ||
      !raw.target_claims || typeof raw.target_claims !== "object" || Array.isArray(raw.target_claims) ||
      !proof.rawLegacy.equals(Buffer.from(JSON.stringify(raw, null, 2) + "\n")))
    throw Error("legacy history incomplete");
  // Target claims can fence a mutation even when no operation entry survives.
  // The entry count alone is not proof that historical provider effects are clear.
  return { sha: proof.sha256, count: proof.count,
    fenced: proof.count > 0 || Object.keys(raw.target_claims).length > 0 };
}
class UnifiedMutationJournal {
  private usable = true;
  private constructor(private readonly db: DatabaseSync, private readonly options: JournalOptions,
    private readonly file: string, private readonly witness: string) {}
  // Offline-only candidate provisioning. A failed transaction must never leave
  // an incomplete database at the final pathname; a leftover staged sibling is
  // an UNKNOWN_HOLD until an operator independently reconciles its identity.
  static open(options: JournalOptions): JournalOpen {
    let db: DatabaseSync | undefined;
    let commitAttempted = false;
    let committed = false;
    let installAttempted = false;
    try {
      const finalFile = validatedPath(options);
      if (options.mode !== "open" && options.mode !== "initialize") throw Error("invalid mode");
      const prefix = path.basename(finalFile) + ".staged-";
      if (readdirSync(path.dirname(finalFile)).some(name => name.startsWith(prefix)))
        throw Error("unresolved provisioning stage; operator reconciliation required");
      const initializing = options.mode === "initialize";
      const migration = initializing ? validateLegacy(options.migration) : undefined;
      if (!initializing) throw Error("native operator receipt required for operational journal");
      if (existsSync(finalFile)) throw Error("journal already exists; do not replace");
      const file = initializing ? finalFile + ".staged-" + randomUUID() : finalFile;
      const localOptions: JournalOptions = initializing ? { ...options, databasePath: file } : options;
      if (initializing) {
        if (options.verifyLocalPath(file) !== true) throw Error("untrusted staging path");
        closeSync(openSync(file, "wx", 0o600));
      }
      const witness = fileWitness(file);
      db = new DatabaseSync(file);
      db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON");
      if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete") throw Error("unsafe journal");
      db.exec("BEGIN IMMEDIATE");
      if (migration) {
        for (const statement of ddl) db.exec(statement);
        db.exec("PRAGMA application_id=" + APP_ID + "; PRAGMA user_version=" + VERSION);
        db.prepare("INSERT INTO mutation_meta VALUES(1,?,?)").run(migration.sha, migration.count);
        if (migration.fenced) db.prepare("INSERT INTO migration_fences VALUES('*','*','*',?,'unreconciled_legacy_history')").run(migration.sha);
      }
      const journal = new UnifiedMutationJournal(db, localOptions, file, witness);
      journal.checkSchema();
      if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw Error("sqlite integrity check");
      commitAttempted = true;
      db.exec("COMMIT");
      committed = true;
      journal.checkBackend();
      // All source-only initializations are non-operational. There is no
      // native approved open route until a separate SCM receipt gate exists.
      // Do not attempt a hard-link install with a writable SQLite connection.
      // A same-volume hard link creates the final path without replacing it.
      // The native installer must separately attest directory durability/ACLs.
      journal.close();
      db = undefined;
      const fd = openSync(file, "r+");
      try { fsyncSync(fd); } finally { closeSync(fd); }
      if (fileWitness(file) !== witness || existsSync(finalFile))
        throw Error("candidate or final path changed before installation");
      installAttempted = true;
      linkSync(file, finalFile);
      if (fileWitness(finalFile) !== witness)
        throw Error("linked production database identity mismatch");
      db = new DatabaseSync(finalFile);
      db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON");
      const installed = new UnifiedMutationJournal(db, options, finalFile, witness);
      installed.checkSchema();
      if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw Error("installed journal integrity mismatch");
      installed.checkBackend();
      unlinkSync(file);
      installed.checkBackend();
      installed.close();
      db = undefined;
      // The native installer must separately flush directory metadata, prove
      // credential custody and persist a witness-bound operator receipt.
      // Returning a journal here would silently authorize provider admission.
      return { kind: "installed_pending_operator_receipt",
        reason: "directory_durability_and_native_operator_receipt_required",
        databaseWitness: witness, legacySha: migration!.sha, legacyCount: migration!.count };
    } catch (error) {
      if (!commitAttempted) { try { db?.exec("ROLLBACK"); } catch {} }
      try { db?.close(); } catch {}
      if (installAttempted) return { kind: "committed_unknown", reason: "installation_outcome_requires_reconciliation" };
      if (commitAttempted) return { kind: "committed_unknown", reason: committed ? "staged_commit_uninstalled_or_unverified" : "commit_outcome_unknown" };
      return { kind: "refused", reason: error instanceof Error ? error.message : "backend_unavailable" };
    }
  }
  // A read-only source for an offline native provisioner. It never deletes a
  // staged artifact, clears an uncertain install, authorizes provider access or
  // issues a mutation permit. Source-file verification is not operator approval.
  static inspectProvisioning(options: JournalOptions): Readonly<{
    kind: "absent_verified" | "schema_verified_pending_operator_receipt" | "unknown_hold";
    reason: string;
  }> {
    let db: DatabaseSync | undefined;
    try {
      const file = validatedPath(options);
      const prefix = path.basename(file) + ".staged-";
      if (readdirSync(path.dirname(file)).some(name => name.startsWith(prefix)))
        return {kind:"unknown_hold",reason:"staged_provisioning_requires_native_reconciliation"};
      if (!existsSync(file))
        return {kind:"absent_verified",reason:"no_final_path_or_staged_artifact_observed"};
      const witness = fileWitness(file);
      db = new DatabaseSync(file,{readOnly:true});
      db.exec("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF");
      const journal = new UnifiedMutationJournal(db,{...options,mode:"open"},file,witness);
      journal.checkSchema();
      if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
        throw Error("sqlite integrity check");
      if (options.migration) {
        const migration = validateLegacy(options.migration);
        const meta = db.prepare("SELECT legacy_sha,legacy_count FROM mutation_meta WHERE id=1").get();
        if (meta?.legacy_sha !== migration.sha || meta?.legacy_count !== migration.count)
          throw Error("provisioning legacy evidence does not match journal");
      }
      journal.checkBackend();
      return {kind:"schema_verified_pending_operator_receipt",
        reason:"journal_schema_verified_but_native_identity_and_migration_still_unapproved"};
    } catch {
      return {kind:"unknown_hold",reason:"provisioning_outcome_requires_native_reconciliation"};
    } finally {try{db?.close();}catch{}}
  }
  private checkBackend(): void {
    if (!this.usable || validatedPath(this.options) !== this.file || fileWitness(this.file) !== this.witness)
      throw Error("journal identity changed");
  }
  private checkSchema(): void {
    const rows = this.db.prepare("SELECT name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all();
    const actual = new Map(rows.map(row => [String(row.name), String(row.sql)]));
    if (this.db.prepare("PRAGMA application_id").get()?.application_id !== APP_ID ||
        this.db.prepare("PRAGMA user_version").get()?.user_version !== VERSION ||
        this.db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete" ||
        this.db.prepare("PRAGMA synchronous").get()?.synchronous !== 2 ||
        this.db.prepare("PRAGMA foreign_keys").get()?.foreign_keys !== 1 ||
        actual.size !== ddl.length || ddl.some(statement => {
          const name = /^CREATE TABLE (\w+)/.exec(statement)?.[1];
          return !name || actual.get(name) !== statement;
        })) throw Error("unrecognized journal schema");
  }
  private tx<T>(work: () => T): T {
    this.checkBackend();
    this.db.exec("BEGIN IMMEDIATE");
    let commitAttempted = false;
    let committed = false;
    try {
      this.checkSchema();
      const value = work();
      commitAttempted = true;
      this.db.exec("COMMIT");
      committed = true;
      this.checkBackend();
      return value;
    } catch (error) {
      if (commitAttempted) {
        this.usable = false;
        try { this.db.close(); } catch {}
        throw new CommitOutcomeUnknown();
      }
      try { this.db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }
  private propagateCommitted(error: unknown): void {
    if (error instanceof CommitOutcomeUnknown) throw error;
  }
  private scope(scope: MutationScope): MutationScope {
    const normalized = Object.freeze({ workspaceId: uuid(scope.workspaceId), principalId: uuid(scope.principalId) });
    if (this.options.verifyScope(normalized) !== true) throw Error("scope refused");
    return normalized;
  }
  private key(key: string): string {
    if (typeof key !== "string" || key.length < 1 || key.length > 256 ||
        !key.trim() || /\p{C}/u.test(key)) throw Error("caller key invalid");
    return hash("notionawkoy:mutation-v4:key\0" + key);
  }
  admit(intent: MutationIntent): { kind: "admitted"; permit: MutationPermit } |
    { kind: "hold"; reason: string } {
    try {
      const scope = this.scope(intent.scope), keyDigest = this.key(intent.callerKey);
      if (!hex(intent.fingerprint) || typeof intent.operation !== "string" ||
          !/^(create_view|ensure_dashboard_widget|apply_dashboard_manifest|reconcile_dashboard|render_visual_component)$/.test(intent.operation) ||
          !Array.isArray(intent.phases) || intent.phases.length < 1 || intent.phases.length > 64 ||
          intent.phases.some(p => !p || typeof p.kind !== "string" || !/^[a-z_]{2,64}$/.test(p.kind) || !hex(p.digest)))
        throw Error("invalid mutation intent");
      return this.tx(() => {
        if (this.db.prepare("SELECT 1 FROM migration_fences WHERE workspace IN ('*',?) AND principal IN ('*',?) AND key_digest IN ('*',?) LIMIT 1").get(scope.workspaceId,scope.principalId,keyDigest))
          return { kind:"hold" as const, reason:"unreconciled_legacy_history" };
        if (this.db.prepare("SELECT 1 FROM mutation_jobs WHERE workspace=? AND principal=? AND key_digest=?").get(scope.workspaceId,scope.principalId,keyDigest))
          return { kind:"hold" as const, reason:"immutable_caller_key_already_used" };
        if (this.db.prepare("SELECT 1 FROM mutation_jobs WHERE workspace=? AND state NOT IN ('VERIFIED','NO_WRITE') LIMIT 1").get(scope.workspaceId))
          return { kind:"hold" as const, reason:"prior_mutation_unresolved" };
        const permit: MutationPermit = Object.freeze({ scope, keyDigest, jobId: randomUUID(), token: randomUUID() });
        this.db.prepare("INSERT INTO mutation_jobs (workspace,principal,key_digest,job_id,token,operation,fingerprint,phase_count,state) VALUES (?,?,?,?,?,?,?,?,'PREPARED')")
          .run(scope.workspaceId,scope.principalId,keyDigest,permit.jobId,permit.token,intent.operation,intent.fingerprint,intent.phases.length);
        const insert = this.db.prepare("INSERT INTO mutation_phases VALUES(?,?,?,?,?,?,'PREPARED',NULL)");
        intent.phases.forEach((p,i) => insert.run(scope.workspaceId,scope.principalId,keyDigest,i,p.kind,p.digest));
        return { kind:"admitted" as const, permit };
      });
    } catch (error) { this.propagateCommitted(error); return { kind:"hold", reason:"journal_unavailable_or_invalid" }; }
  }
  private job(permit: MutationPermit): JobRow | undefined {
    const scope = this.scope(permit.scope);
    return this.db.prepare("SELECT job_id,token,state,phase_cursor,phase_count,operation,fingerprint,effect_id FROM mutation_jobs WHERE workspace=? AND principal=? AND key_digest=?")
      .get(scope.workspaceId,scope.principalId,permit.keyDigest) as JobRow | undefined;
  }
  private phase(permit: MutationPermit,index: number): PhaseRow | undefined {
    return this.db.prepare("SELECT state,effect_id,phase_digest FROM mutation_phases WHERE workspace=? AND principal=? AND key_digest=? AND phase_index=?")
      .get(permit.scope.workspaceId,permit.scope.principalId,permit.keyDigest,index) as PhaseRow | undefined;
  }
  private valid(permit: MutationPermit, job: JobRow | undefined, index: number): job is JobRow {
    return !!job && job.job_id === permit.jobId && job.token === permit.token &&
      Number.isSafeInteger(index) && index === job.phase_cursor && index < job.phase_count;
  }
  startPhase(permit: MutationPermit,index: number): boolean {
    try { return this.tx(() => {
      const job = this.job(permit), phase = this.phase(permit,index);
      if (!this.valid(permit,job,index) || !phase || phase.state !== "PREPARED" ||
          !["PREPARED","CALL_STARTED"].includes(job.state)) return false;
      this.db.prepare("UPDATE mutation_phases SET state='CALL_STARTED' WHERE workspace=? AND principal=? AND key_digest=? AND phase_index=?")
        .run(permit.scope.workspaceId,permit.scope.principalId,permit.keyDigest,index);
      this.db.prepare("UPDATE mutation_jobs SET state='CALL_STARTED' WHERE workspace=? AND principal=? AND key_digest=?")
        .run(permit.scope.workspaceId,permit.scope.principalId,permit.keyDigest);
      return true;
    }); } catch (error) { this.propagateCommitted(error); return false; }
  }
  acknowledgePhase(permit: MutationPermit,index: number, effectId: string): boolean {
    try { const effect=uuid(effectId); return this.tx(() => {
      const job=this.job(permit),phase=this.phase(permit,index);
      if (!this.valid(permit,job,index) || !phase || phase.state !== "CALL_STARTED" || job.state !== "CALL_STARTED") return false;
      this.db.prepare("UPDATE mutation_phases SET state='PROVIDER_ACK',effect_id=? WHERE workspace=? AND principal=? AND key_digest=? AND phase_index=?")
        .run(effect,permit.scope.workspaceId,permit.scope.principalId,permit.keyDigest,index);
      return true;
    }); } catch (error) { this.propagateCommitted(error); return false; }
  }
  // Native verification happens OUTSIDE this transaction. Only the worker
  // can invoke this method; neither the IPC caller nor ledger data is an ACK.
  private settleAck(scope: MutationScope, keyDigest: string, operation: string, fingerprint: string,
    index: number, effect: string, permit?: MutationPermit): boolean {
    return this.tx(() => {
      const job=this.db.prepare("SELECT job_id,token,state,phase_cursor,phase_count,operation,fingerprint FROM mutation_jobs WHERE workspace=? AND principal=? AND key_digest=?")
        .get(scope.workspaceId,scope.principalId,keyDigest) as JobRow | undefined;
      const phase=this.db.prepare("SELECT state,effect_id FROM mutation_phases WHERE workspace=? AND principal=? AND key_digest=? AND phase_index=?")
        .get(scope.workspaceId,scope.principalId,keyDigest,index) as PhaseRow | undefined;
      if (!job || !phase || job.operation!==operation || job.fingerprint!==fingerprint ||
          !Number.isSafeInteger(index) || index!==job.phase_cursor || index>=job.phase_count ||
          job.state!=="CALL_STARTED" || phase.state!=="PROVIDER_ACK" || phase.effect_id!==effect ||
          (permit!==undefined && (job.job_id!==permit.jobId || job.token!==permit.token))) return false;
      const advanced=this.db.prepare("UPDATE mutation_phases SET state='VERIFIED' WHERE workspace=? AND principal=? AND key_digest=? AND phase_index=? AND state='PROVIDER_ACK' AND effect_id=?")
        .run(scope.workspaceId,scope.principalId,keyDigest,index,effect);
      if (Number(advanced.changes)!==1) throw Error("ACK phase transition mismatch");
      const last=index+1===job.phase_count;
      const updated=this.db.prepare("UPDATE mutation_jobs SET phase_cursor=?,state=?,effect_id=? WHERE workspace=? AND principal=? AND key_digest=? AND state='CALL_STARTED' AND phase_cursor=?")
        .run(index+1,last?"VERIFIED":"CALL_STARTED",last?effect:null,scope.workspaceId,scope.principalId,keyDigest,index);
      if(Number(updated.changes)!==1) throw Error("ACK parent transition mismatch");
      return true;
    });
  }
  verifyNativePhase(permit: MutationPermit,index:number,effectId:string,verified:boolean):boolean {
    if (verified!==true) return false;
    try {
      const effect=uuid(effectId),scope=this.scope(permit.scope);
      const job=this.job(permit);
      if(!this.valid(permit,job,index)) return false;
      return this.settleAck(scope,permit.keyDigest,job.operation,job.fingerprint,index,effect,permit);
    } catch(error) { this.propagateCommitted(error);return false; }
  }
  async reconcileAcknowledgedPhase(input: Readonly<{
    scope:MutationScope; callerKey:string; operation:string; fingerprint:string; index:number;
    effectId:string; verifyNative:(effectId:string)=>Promise<boolean>;
  }>):Promise<boolean> {
    // Trusted service-only path. Never send/create, never infer ACK from a name.
    // An unresolved historical migration always blocks settlement.
    try {
      if(typeof input.verifyNative!=="function" || !hex(input.fingerprint)) return false;
      const scope=this.scope(input.scope),keyDigest=this.key(input.callerKey),effect=uuid(input.effectId);
      if(!Number.isSafeInteger(input.index)||input.index<0||input.index>63) return false;
      const eligible=this.tx(()=>{
        if(this.db.prepare("SELECT 1 FROM migration_fences WHERE workspace IN ('*',?) AND principal IN ('*',?) AND key_digest IN ('*',?) LIMIT 1")
          .get(scope.workspaceId,scope.principalId,keyDigest))return false;
        const job=this.db.prepare("SELECT state,operation,fingerprint,phase_cursor,phase_count FROM mutation_jobs WHERE workspace=? AND principal=? AND key_digest=?")
          .get(scope.workspaceId,scope.principalId,keyDigest) as JobRow|undefined;
        const phase=this.db.prepare("SELECT state,effect_id FROM mutation_phases WHERE workspace=? AND principal=? AND key_digest=? AND phase_index=?")
          .get(scope.workspaceId,scope.principalId,keyDigest,input.index) as PhaseRow|undefined;
        return !!job&&!!phase&&job.state==="CALL_STARTED"&&job.operation===input.operation&&
          job.fingerprint===input.fingerprint&&job.phase_cursor===input.index&&
          phase.state==="PROVIDER_ACK"&&phase.effect_id===effect;
      });
      if(!eligible || await input.verifyNative(effect)!==true) return false;
      return this.settleAck(scope,keyDigest,input.operation,input.fingerprint,input.index,effect);
    }catch(error){this.propagateCommitted(error);return false;}
  }
  markNoWriteBeforeSend(permit:MutationPermit):boolean {
    try { return this.tx(() => {
      const job=this.job(permit);
      if (!job || job.job_id!==permit.jobId || job.token!==permit.token ||
          job.state!=="PREPARED" || job.phase_cursor!==0) return false;
      this.db.prepare("UPDATE mutation_jobs SET state='NO_WRITE' WHERE workspace=? AND principal=? AND key_digest=?")
        .run(permit.scope.workspaceId,permit.scope.principalId,permit.keyDigest);
      return true;
    }); } catch (error) { this.propagateCommitted(error); return false; }
  }
  inspect(scope:MutationScope,key:string):unknown {
    try { const s=this.scope(scope),d=this.key(key);this.checkBackend();this.checkSchema();
      return { job:this.db.prepare("SELECT operation,fingerprint,state,phase_cursor,phase_count,effect_id FROM mutation_jobs WHERE workspace=? AND principal=? AND key_digest=?").get(s.workspaceId,s.principalId,d)??null,
        phases:this.db.prepare("SELECT phase_index,kind,phase_digest,state,effect_id FROM mutation_phases WHERE workspace=? AND principal=? AND key_digest=? ORDER BY phase_index").all(s.workspaceId,s.principalId,d),
        legacyBlocked:!!this.db.prepare("SELECT 1 FROM migration_fences WHERE workspace IN ('*',?) AND principal IN ('*',?) AND key_digest IN ('*',?) LIMIT 1").get(s.workspaceId,s.principalId,d) };
    } catch { return undefined; }
  }
  close():void { if(this.usable){this.usable=false;this.db.close();} }
}
// The class and its constructor are never runtime exports. The only public
// source-only API is a non-operational provision/inspection facade. A separate
// native, receipt-verified owner must introduce any future operational opener.
export type { UnifiedMutationJournal };
export const JournalProvisioning = Object.freeze({
  open(options: JournalOptions): JournalOpen { return UnifiedMutationJournal.open(options); },
  inspectProvisioning(options: JournalOptions) { return UnifiedMutationJournal.inspectProvisioning(options); }
});
