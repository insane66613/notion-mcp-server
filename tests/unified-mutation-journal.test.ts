import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it, vi } from "vitest";
import { transformSync } from "esbuild";
import { JournalProvisioning, type JournalOptions, type MigrationWitness } from "../src/coordination/unified-mutation-journal.js";
type UnifiedMutationJournal = import("../src/coordination/unified-mutation-journal.js").UnifiedMutationJournal;
// Test-only compiled copy of the exact source. Its injected constructor export
// is never included in src/, the package build, or any production imports.
const unitDir=realpathSync.native(mkdtempSync(path.join(tmpdir(),"pr39-journal-unit-only-")));
const sourceCode=readFileSync(path.resolve("src/coordination/unified-mutation-journal.ts"),"utf8");
const marker="class UnifiedMutationJournal {";
if(sourceCode.split(marker).length!==2)throw Error("journal source fixture marker mismatch");
const injectedSource=sourceCode.replace(marker,"export class UnifiedMutationJournal {")
  .replace("export type { UnifiedMutationJournal };","");
const compiled=transformSync(injectedSource,{loader:"ts",format:"esm",target:"node22"}).code;
const unitPath=path.join(unitDir,"unified-mutation-journal-unit.mjs");
writeFileSync(unitPath,compiled);
const unitModuleUrl=pathToFileURL(unitPath).href;
const {UnifiedMutationJournal,CommitOutcomeUnknown}=await import(unitModuleUrl);
afterAll(()=>rmSync(unitDir,{recursive:true,force:true}));
const id = () => randomUUID().replace(/-/g, "");
const hash = (s:string) => createHash("sha256").update(s).digest("hex");
// Only the separately transpiled test module can issue an untrusted unit
// instance; the source-only production facade cannot expose this constructor.
function offlineUnitJournal(options:JournalOptions):UnifiedMutationJournal {
  const db=new DatabaseSync(options.databasePath);
  db.exec("PRAGMA foreign_keys=ON;PRAGMA synchronous=FULL;PRAGMA trusted_schema=OFF");
  const st=statSync(options.databasePath);
  return new UnifiedMutationJournal(db,options,options.databasePath,String(st.dev)+":"+String(st.ino));
}
function setup(historical=false, targetClaims:Record<string,string>={}) {
  const dir=realpathSync.native(mkdtempSync(path.join(tmpdir(),"pr39-v4-journal-")));
  const scope={workspaceId:id(),principalId:id()},file=path.join(dir,"journal.sqlite");
  const data={version:1,hash_salt:"operator-evidence-01234567890123456789",
    entries:historical?{[hash("old")]:{state:"indeterminate",downstream_write_count:118}}:{},target_claims:targetClaims};
  const rawLegacy=Buffer.from(JSON.stringify(data,null,2)+"\n");
  const proof:MigrationWitness={rawLegacy,sha256:hash(rawLegacy.toString("utf8")),
    count:historical?1:0,verifyComplete:()=>true};
  const options=(mode:JournalOptions["mode"],migration?:MigrationWitness):JournalOptions=>({
    databasePath:file,mode,verifyLocalPath:p=>path.dirname(p)===dir,
    verifyScope:s=>s.workspaceId===scope.workspaceId&&s.principalId===scope.principalId,
    ...(migration?{migration}:{})
  });
  const intent=(callerKey="alpha",operation="create_view",names=["create_widget"])=>({
    scope,callerKey,operation,fingerprint:hash("intent-"+callerKey),
    phases:names.map(kind=>({kind,digest:hash(kind)}))
  });
  const installed=UnifiedMutationJournal.open(options("initialize",proof));
  if(installed.kind!=="installed_pending_operator_receipt")throw Error("fixture init: "+installed.reason);
  const journal=offlineUnitJournal(options("open"));
  return {file,scope,proof,intent,journal,options,
    reopen(){return offlineUnitJournal(options("open"));},
    dispose(){journal.close();rmSync(dir,{recursive:true,force:true});}};
}
describe("offline no-replace journal provisioning",()=>{
  it("exports no production journal constructor or authority bypass",async()=>{
    const production=await import("../src/coordination/unified-mutation-journal.js");
    expect(Object.hasOwn(production,"UnifiedMutationJournal")).toBe(false);
    expect(Object.hasOwn(production,"JournalProvisioning")).toBe(true);
    expect(Object.hasOwn(JournalProvisioning,"admit")).toBe(false);
    const sourceUrl=pathToFileURL(path.resolve("src/coordination/unified-mutation-journal.ts")).href;
    const code=[
      "import * as prod from "+JSON.stringify(sourceUrl)+";",
      "if(Object.hasOwn(prod,'UnifiedMutationJournal'))process.exit(12);",
      "if(typeof prod.JournalProvisioning?.open!=='function')process.exit(13);",
      "if(typeof prod.JournalProvisioning?.inspectProvisioning!=='function')process.exit(14);",
      "process.exit(25);"
    ].join("\n");
    const child=spawnSync(process.execPath,["--experimental-transform-types","--input-type=module","-e",code],
      {encoding:"utf8",timeout:10000});
    expect(child.status,child.stderr).toBe(25);
  });

  it("never issues an operational journal before a native operator receipt",()=>{
    const f=setup();
    try {
      expect(UnifiedMutationJournal.open(f.options("open")))
        .toMatchObject({kind:"refused",reason:"native operator receipt required for operational journal"});
      const file=path.join(path.dirname(f.file),"pending-receipt.sqlite");
      const result=UnifiedMutationJournal.open({...f.options("initialize",f.proof),databasePath:file});
      expect(result).toMatchObject({kind:"installed_pending_operator_receipt",
        reason:"directory_durability_and_native_operator_receipt_required"});
      expect(Object.hasOwn(result,"journal")).toBe(false);
      expect(UnifiedMutationJournal.inspectProvisioning({...f.options("open",f.proof),databasePath:file}))
        .toMatchObject({kind:"schema_verified_pending_operator_receipt"});
      expect(UnifiedMutationJournal.open({...f.options("open",f.proof),databasePath:file})).toMatchObject({kind:"refused"});
    } finally { f.dispose(); }
  });

  it("holds both final and stage after a post-link verification failure",()=>{
    const f=setup();
    try{
      const file=path.join(path.dirname(f.file),"postlink.sqlite");
      const original=(UnifiedMutationJournal.prototype as any).checkBackend;
      const spy=vi.spyOn(UnifiedMutationJournal.prototype as any,"checkBackend")
        .mockImplementation(function(this:any){
          if(this.file===file)throw Error("synthetic crash after publishing final name");
          return original.call(this);
        });
      const result=UnifiedMutationJournal.open({...f.options("initialize",f.proof),databasePath:file});
      expect(result).toMatchObject({kind:"committed_unknown",reason:"installation_outcome_requires_reconciliation"});
      spy.mockRestore();
      expect(readFileSync(file).length).toBeGreaterThan(0);
      expect(readdirSync(path.dirname(file)).some(name=>name.startsWith("postlink.sqlite.staged-"))).toBe(true);
      expect(UnifiedMutationJournal.inspectProvisioning({...f.options("open"),databasePath:file}))
        .toMatchObject({kind:"unknown_hold",reason:"staged_provisioning_requires_native_reconciliation"});
      expect(UnifiedMutationJournal.open({...f.options("initialize",f.proof),databasePath:file})).toMatchObject({kind:"refused"});
    } finally {vi.restoreAllMocks();f.dispose();}
  });
  it("holds a final-only database when a failure follows staged-name removal",()=>{
    const f=setup();
    try{
      const file=path.join(path.dirname(f.file),"postunlink.sqlite");
      const original=(UnifiedMutationJournal.prototype as any).checkBackend;
      let finalChecks=0;
      const spy=vi.spyOn(UnifiedMutationJournal.prototype as any,"checkBackend")
        .mockImplementation(function(this:any){
          if(this.file===file&&++finalChecks===2)throw Error("synthetic failure after stage deletion");
          return original.call(this);
        });
      const result=UnifiedMutationJournal.open({...f.options("initialize",f.proof),databasePath:file});
      expect(result).toMatchObject({kind:"committed_unknown",reason:"installation_outcome_requires_reconciliation"});
      spy.mockRestore();
      expect(readFileSync(file).length).toBeGreaterThan(0);
      expect(readdirSync(path.dirname(file)).filter(name=>name.startsWith("postunlink.sqlite.staged-"))).toEqual([]);
      expect(UnifiedMutationJournal.inspectProvisioning({...f.options("open",f.proof),databasePath:file}))
        .toMatchObject({kind:"schema_verified_pending_operator_receipt"});
      expect(UnifiedMutationJournal.open({...f.options("open"),databasePath:file}))
        .toMatchObject({kind:"refused",reason:"native operator receipt required for operational journal"});
      expect(UnifiedMutationJournal.open({...f.options("initialize",f.proof),databasePath:file})).toMatchObject({kind:"refused"});
    } finally {vi.restoreAllMocks();f.dispose();}
  });
  it("publishes only a fully validated journal and removes the staged sibling",()=>{
    const f=setup();
    try{
      const stagePrefix=path.basename(f.file)+".staged-";
      expect(readdirSync(path.dirname(f.file)).filter(s=>s.startsWith(stagePrefix))).toEqual([]);
      expect(UnifiedMutationJournal.inspectProvisioning(f.options("open",f.proof)))
        .toMatchObject({kind:"schema_verified_pending_operator_receipt"});
      const missing=path.join(path.dirname(f.file),"not-yet-provisioned.sqlite");
      expect(UnifiedMutationJournal.inspectProvisioning({...f.options("open"),databasePath:missing}))
        .toMatchObject({kind:"absent_verified"});
      const reopened=f.reopen();
      try{expect(reopened.inspect(f.scope,"unknown")).toMatchObject({legacyBlocked:false});}
      finally{reopened.close();}
    }finally{f.dispose();}
  });
  it("preserves an incomplete pre-COMMIT staged file without installing the final path",()=>{
    const f=setup();
    try{
      const file=path.join(path.dirname(f.file),"precommit.sqlite");
      const spy=vi.spyOn(UnifiedMutationJournal.prototype as any,"checkSchema")
        .mockImplementation(()=>{throw Error("simulated schema failure before commit");});
      const attempted=UnifiedMutationJournal.open({...f.options("initialize",f.proof),databasePath:file});
      expect(attempted).toMatchObject({kind:"refused"});
      spy.mockRestore();
      expect(()=>readFileSync(file)).toThrow();
      expect(readdirSync(path.dirname(file)).some(name=>name.startsWith("precommit.sqlite.staged-"))).toBe(true);
      expect(UnifiedMutationJournal.inspectProvisioning({...f.options("open"),databasePath:file}))
        .toMatchObject({kind:"unknown_hold",reason:"staged_provisioning_requires_native_reconciliation"});
      expect(UnifiedMutationJournal.open({...f.options("initialize",f.proof),databasePath:file}))
        .toMatchObject({kind:"refused",reason:"unresolved provisioning stage; operator reconciliation required"});
    }finally{vi.restoreAllMocks();f.dispose();}
  });
  it("never replaces an existing final journal during a second initialization",()=>{
    const f=setup();
    try{
      const file=path.join(path.dirname(f.file),"existing.sqlite");
      const original=Buffer.from("operator-preserved prior bytes");
      writeFileSync(file,original);
      expect(UnifiedMutationJournal.open({...f.options("initialize",f.proof),databasePath:file}))
        .toMatchObject({kind:"refused",reason:"journal already exists; do not replace"});
      expect(readFileSync(file)).toEqual(original);
      expect(UnifiedMutationJournal.inspectProvisioning({...f.options("open"),databasePath:file}))
        .toMatchObject({kind:"unknown_hold"});
      expect(readdirSync(path.dirname(file)).filter(s=>s.startsWith("existing.sqlite.staged-"))).toEqual([]);
    }finally{f.dispose();}
  });
});

describe("PR39 v4 single-transaction migration candidate",()=>{
  it("uses one database with all four authoritative tables, never four independent commits",()=>{
    const f=setup();try {
      const db=new DatabaseSync(f.file,{readOnly:true});
      try{
        const names=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(r=>r.name);
        expect(names).toEqual(["migration_fences","mutation_jobs","mutation_meta","mutation_phases"]);
        expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(4);
        expect(db.prepare("SELECT legacy_count FROM mutation_meta").get()?.legacy_count).toBe(0);
      }finally{db.close();}
    }finally{f.dispose();}
  });
  it("commits admission before a CREATE and never grants the same caller key twice",()=>{
    const f=setup();try {
      const result=f.journal.admit(f.intent());expect(result.kind).toBe("admitted");
      if(result.kind!=="admitted")throw Error("missing permit");
      expect(f.journal.admit(f.intent())).toMatchObject({kind:"hold",reason:"immutable_caller_key_already_used"});
      expect(f.journal.admit(f.intent("alpha","render_visual_component"))).toMatchObject({kind:"hold"});
      expect(f.journal.startPhase(result.permit,0)).toBe(true);
      expect(f.journal.startPhase(result.permit,0)).toBe(false);
      expect(f.journal.admit(f.intent("beta"))).toMatchObject({kind:"hold",reason:"prior_mutation_unresolved"});
    }finally{f.dispose();}
  });
  it("preserves CALL_STARTED across process-style reopen without automatic replay",()=>{
    const f=setup();let second:UnifiedMutationJournal|undefined;
    try{
      const result=f.journal.admit(f.intent());if(result.kind!=="admitted")throw Error("missing permit");
      expect(f.journal.startPhase(result.permit,0)).toBe(true);
      second=f.reopen();
      expect(second.inspect(f.scope,"alpha")).toMatchObject({job:{state:"CALL_STARTED"},phases:[{state:"CALL_STARTED",effect_id:null}]});
      expect(second.startPhase(result.permit,0)).toBe(false);
      expect(second.acknowledgePhase(result.permit,0,"not-an-effect-id")).toBe(false);
      expect(second.admit(f.intent("other"))).toMatchObject({kind:"hold",reason:"prior_mutation_unresolved"});
    }finally{second?.close();f.dispose();}
  });
  it("persists provider ACK before and independently of native verification",()=>{
    const f=setup();let second:UnifiedMutationJournal|undefined;
    try{
      const result=f.journal.admit(f.intent());if(result.kind!=="admitted")throw Error("missing permit");
      const effect=id();expect(f.journal.startPhase(result.permit,0)).toBe(true);
      expect(f.journal.acknowledgePhase(result.permit,0,effect)).toBe(true);
      second=f.reopen();
      expect(second.inspect(f.scope,"alpha")).toMatchObject({phases:[{state:"PROVIDER_ACK",effect_id:effect}]});
      expect(second.acknowledgePhase(result.permit,0,effect)).toBe(false);
      expect(second.verifyNativePhase(result.permit,0,id(),true)).toBe(false);
      expect(second.verifyNativePhase(result.permit,0,effect,false)).toBe(false);
      expect(second.verifyNativePhase(result.permit,0,effect,true)).toBe(true);
      expect(second.inspect(f.scope,"alpha")).toMatchObject({job:{state:"VERIFIED",effect_id:effect}});
      expect(second.admit(f.intent())).toMatchObject({kind:"hold"});
    }finally{second?.close();f.dispose();}
  });
  it("advances composite phases and parent cursor in one SQLite transaction",()=>{
    const f=setup();try {
      const result=f.journal.admit(f.intent("composite","apply_dashboard_manifest",["banner","widget"]));
      if(result.kind!=="admitted")throw Error("missing permit");
      expect(f.journal.startPhase(result.permit,1)).toBe(false);
      expect(f.journal.startPhase(result.permit,0)).toBe(true);
      expect(f.journal.acknowledgePhase(result.permit,0,id())).toBe(true);
      const first=f.journal.inspect(f.scope,"composite") as any, effect=first.phases[0].effect_id as string;
      expect(f.journal.verifyNativePhase(result.permit,0,effect,true)).toBe(true);
      expect(f.journal.inspect(f.scope,"composite")).toMatchObject({job:{state:"CALL_STARTED",phase_cursor:1},phases:[{state:"VERIFIED"},{state:"PREPARED"}]});
      expect(f.journal.startPhase(result.permit,1)).toBe(true);
      const last=id();expect(f.journal.acknowledgePhase(result.permit,1,last)).toBe(true);
      expect(f.journal.verifyNativePhase(result.permit,1,last,true)).toBe(true);
      expect(f.journal.inspect(f.scope,"composite")).toMatchObject({job:{state:"VERIFIED",phase_cursor:2,effect_id:last}});
    }finally{f.dispose();}
  });
  it("keeps historical unknown effects fenced, without rereading the live legacy JSON",()=>{
    const f=setup(true);try{
      expect(f.journal.admit(f.intent())).toMatchObject({kind:"hold",reason:"unreconciled_legacy_history"});
      expect(f.journal.inspect(f.scope,"alpha")).toMatchObject({legacyBlocked:true});
      const reopened=f.reopen();try{expect(reopened.admit(f.intent("fresh"))).toMatchObject({kind:"hold"});}finally{reopened.close();}
      expect(readFileSync(f.file).length).toBeGreaterThan(0);
    }finally{f.dispose();}
  });
  it("refuses false migration completeness and does not create a new database",()=>{
    const f=setup();try{
      const other=path.join(path.dirname(f.file),"invalid.sqlite");
      const options={...f.options("initialize"),databasePath:other,migration:{...f.proof,count:8}};
      expect(UnifiedMutationJournal.open(options)).toMatchObject({kind:"refused"});
      expect(()=>readFileSync(other)).toThrow();
    }finally{f.dispose();}
  });
  it("only permits definitive no-write before any provider send",()=>{
    const f=setup();try{
      const result=f.journal.admit(f.intent());if(result.kind!=="admitted")throw Error("missing permit");
      expect(f.journal.markNoWriteBeforeSend(result.permit)).toBe(true);
      expect(f.journal.startPhase(result.permit,0)).toBe(false);
      expect(f.journal.markNoWriteBeforeSend(result.permit)).toBe(false);
      expect(f.journal.admit(f.intent("next"))).toMatchObject({kind:"admitted"});
    }finally{f.dispose();}
  });
});

it("actual child process exit after CALL_STARTED cannot grant another CREATE",()=>{
  const f=setup();let reopened:UnifiedMutationJournal|undefined;
  try {
    const moduleUrl=unitModuleUrl;
    const code=[
      "import {UnifiedMutationJournal} from "+JSON.stringify(moduleUrl)+";",
      "const scope="+JSON.stringify(f.scope)+";",
      "const file="+JSON.stringify(f.file)+";",
      "const options={databasePath:file,mode:'open',verifyLocalPath:p=>p===file,verifyScope:s=>s.workspaceId===scope.workspaceId&&s.principalId===scope.principalId};",
      "const {DatabaseSync}=await import('node:sqlite'),{statSync}=await import('node:fs');",
      "const st=statSync(file),db=new DatabaseSync(file);db.exec('PRAGMA foreign_keys=ON;PRAGMA synchronous=FULL;PRAGMA trusted_schema=OFF');",
      "const r={kind:'opened',journal:new UnifiedMutationJournal(db,options,file,String(st.dev)+':'+String(st.ino))};",
      "const p=r.journal.admit({scope,callerKey:'child',operation:'create_view',fingerprint:"+JSON.stringify(hash("child-intent"))+",phases:[{kind:'create_widget',digest:"+JSON.stringify(hash("child-phase"))+"}]});",
      "if(p.kind!=='admitted')process.exit(12);",
      "if(!r.journal.startPhase(p.permit,0))process.exit(13);",
      "process.exit(23);"
    ].join("\n");
    const child=spawnSync(process.execPath,["--experimental-transform-types","--input-type=module","-e",code],{encoding:"utf8",timeout:10000});
    expect(child.status,child.stderr).toBe(23);
    reopened=f.reopen();
    expect(reopened.inspect(f.scope,"child")).toMatchObject({job:{state:"CALL_STARTED"},phases:[{state:"CALL_STARTED"}]});
    expect(reopened.admit(f.intent("unrelated"))).toMatchObject({kind:"hold",reason:"prior_mutation_unresolved"});
  } finally {reopened?.close();f.dispose();}
});

describe("review repair: transaction and identity boundaries",()=>{
  it("never converts a post-COMMIT identity loss into an ordinary refusal",()=>{
    const f=setup();let reopened:UnifiedMutationJournal|undefined;
    try{
      const original=(f.journal as any).checkBackend.bind(f.journal);
      let checks=0;
      const spy=vi.spyOn(f.journal as any,"checkBackend").mockImplementation(()=>{
        if(++checks===2)throw Error("simulated post-commit identity replacement");
        original();
      });
      expect(()=>f.journal.admit(f.intent())).toThrow(CommitOutcomeUnknown);
      spy.mockRestore();
      reopened=f.reopen();
      expect(reopened.inspect(f.scope,"alpha")).toMatchObject({job:{state:"PREPARED"}});
      expect(reopened.admit(f.intent())).toMatchObject({kind:"hold"});
      expect(f.journal.admit(f.intent("other"))).toMatchObject({kind:"hold"});
    }finally{reopened?.close();vi.restoreAllMocks();f.dispose();}
  });
  it("reports initialization post-commit identity loss as committed-unknown",()=>{
    const f=setup();
    try{
      const file=path.join(path.dirname(f.file),"postcommit.sqlite");
      const original=(UnifiedMutationJournal.prototype as any).checkBackend;
      const spy=vi.spyOn(UnifiedMutationJournal.prototype as any,"checkBackend")
        .mockImplementation(()=>{throw Error("synthetic post-commit path replacement");});
      const result=UnifiedMutationJournal.open({...f.options("initialize",f.proof),databasePath:file});
      expect(result).toMatchObject({kind:"committed_unknown",reason:"staged_commit_uninstalled_or_unverified"});
      spy.mockRestore();
      expect(()=>readFileSync(file)).toThrow();
      expect(UnifiedMutationJournal.open({...f.options("open"),databasePath:file})).toMatchObject({
        kind:"refused",reason:"unresolved provisioning stage; operator reconciliation required"});
      expect(UnifiedMutationJournal.open({...f.options("initialize",f.proof),databasePath:file})).toMatchObject({
        kind:"refused",reason:"unresolved provisioning stage; operator reconciliation required"});
      (UnifiedMutationJournal.prototype as any).checkBackend=original;
    }finally{vi.restoreAllMocks();f.dispose();}
  });
  it("schemas bind phases to full principal identity, not just workspace and key",()=>{
    const f=setup();let second:UnifiedMutationJournal|undefined;
    try{
      const first=f.journal.admit(f.intent("same"));if(first.kind!=="admitted")throw Error("permit missing");
      const otherPrincipal=id();
      const db=new DatabaseSync(f.file);
      try{
        db.exec("PRAGMA foreign_keys=ON");
        expect(()=>db.prepare("INSERT INTO mutation_phases VALUES(?,?,?,?,?,?,'PREPARED',NULL)")
          .run(f.scope.workspaceId,otherPrincipal,first.permit.keyDigest,2,"forged_phase",hash("forged"))).toThrow();
      }finally{db.close();}
      expect(f.journal.markNoWriteBeforeSend(first.permit)).toBe(true);
      const options={...f.options("open"),verifyScope:(s:typeof f.scope)=>s.workspaceId===f.scope.workspaceId&&s.principalId===otherPrincipal};
      second=offlineUnitJournal(options);
      const own=second.admit({...f.intent("same"),scope:{workspaceId:f.scope.workspaceId,principalId:otherPrincipal}});
      expect(own.kind).toBe("admitted");
      expect(second.inspect({workspaceId:f.scope.workspaceId,principalId:otherPrincipal},"same")).toMatchObject({job:{state:"PREPARED"}});
      expect(f.journal.inspect(f.scope,"same")).toMatchObject({job:{state:"NO_WRITE"}});
    }finally{second?.close();f.dispose();}
  });
  it("reconciles an exact durable ACK without a prior permit and never resends CREATE",async()=>{
    const f=setup();let reopened:UnifiedMutationJournal|undefined;
    try{
      const request=f.intent(),effect=id(),admitted=f.journal.admit(request);
      if(admitted.kind!=="admitted")throw Error("permit missing");
      expect(f.journal.startPhase(admitted.permit,0)).toBe(true);
      expect(f.journal.acknowledgePhase(admitted.permit,0,effect)).toBe(true);
      reopened=f.reopen();
      const verify=vi.fn(async(id:string)=>id===effect);
      const witness={scope:f.scope,callerKey:"alpha",operation:"create_view",fingerprint:request.fingerprint,
        index:0,effectId:effect,verifyNative:verify};
      expect(await reopened.reconcileAcknowledgedPhase({...witness,effectId:id()})).toBe(false);
      expect(await reopened.reconcileAcknowledgedPhase({...witness,verifyNative:async()=>false})).toBe(false);
      expect(await reopened.reconcileAcknowledgedPhase(witness)).toBe(true);
      expect(verify).toHaveBeenCalledTimes(1);
      expect(await reopened.reconcileAcknowledgedPhase(witness)).toBe(false);
      expect(reopened.inspect(f.scope,"alpha")).toMatchObject({job:{state:"VERIFIED",effect_id:effect}});
      expect(reopened.admit(f.intent())).toMatchObject({kind:"hold"});
    }finally{reopened?.close();f.dispose();}
  });
  it("settles phased ACKs atomically, and refuses concurrent duplicate reconciliation",async()=>{
    const f=setup();let second:UnifiedMutationJournal|undefined;
    try{
      const request=f.intent("comp","apply_dashboard_manifest",["banner","widget"]);
      const admitted=f.journal.admit(request);if(admitted.kind!=="admitted")throw Error("permit missing");
      expect(f.journal.startPhase(admitted.permit,0)).toBe(true);
      const effect=id();
      expect(f.journal.acknowledgePhase(admitted.permit,0,effect)).toBe(true);
      second=f.reopen();
      const witness={scope:f.scope,callerKey:"comp",operation:request.operation,fingerprint:request.fingerprint,
        index:0,effectId:effect,verifyNative:async()=>true};
      const results=await Promise.all([f.journal.reconcileAcknowledgedPhase(witness),second.reconcileAcknowledgedPhase(witness)]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(second.inspect(f.scope,"comp")).toMatchObject({job:{state:"CALL_STARTED",phase_cursor:1},phases:[{state:"VERIFIED"},{state:"PREPARED"}]});
      expect(second.startPhase(admitted.permit,1)).toBe(true);
      const last=id();expect(second.acknowledgePhase(admitted.permit,1,last)).toBe(true);
      expect(await second.reconcileAcknowledgedPhase({...witness,index:1,effectId:last})).toBe(true);
      expect(second.inspect(f.scope,"comp")).toMatchObject({job:{state:"VERIFIED",phase_cursor:2,effect_id:last}});
    }finally{second?.close();f.dispose();}
  });
});

it("actual child process exits after committed provider ACK; fresh process settles without its permit",async()=>{
  const f=setup();let reopened:UnifiedMutationJournal|undefined;
  try{
    const moduleUrl=unitModuleUrl;
    const effect=id(),request=f.intent("post-crash");
    const code=[
      "import {UnifiedMutationJournal} from "+JSON.stringify(moduleUrl)+";",
      "const scope="+JSON.stringify(f.scope)+",file="+JSON.stringify(f.file)+";",
      "const o={databasePath:file,mode:'open',verifyLocalPath:p=>p===file,verifyScope:s=>s.workspaceId===scope.workspaceId&&s.principalId===scope.principalId};",
      "const {DatabaseSync}=await import('node:sqlite'),{statSync}=await import('node:fs');",
      "const st=statSync(file),db=new DatabaseSync(file);db.exec('PRAGMA foreign_keys=ON;PRAGMA synchronous=FULL;PRAGMA trusted_schema=OFF');",
      "const r={kind:'opened',journal:new UnifiedMutationJournal(db,o,file,String(st.dev)+':'+String(st.ino))};",
      "const p=r.journal.admit("+JSON.stringify(request)+");if(p.kind!=='admitted')process.exit(12);",
      "if(!r.journal.startPhase(p.permit,0))process.exit(13);",
      "if(!r.journal.acknowledgePhase(p.permit,0,"+JSON.stringify(effect)+"))process.exit(14);",
      "process.exit(24);"
    ].join("\n");
    const child=spawnSync(process.execPath,["--experimental-transform-types","--input-type=module","-e",code],
      {encoding:"utf8",timeout:10000});
    expect(child.status,child.stderr).toBe(24);
    reopened=f.reopen();
    expect(reopened.inspect(f.scope,"post-crash")).toMatchObject({job:{state:"CALL_STARTED"},phases:[{state:"PROVIDER_ACK",effect_id:effect}]});
    const verify=vi.fn(async(value:string)=>value===effect);
    const reconciliation={scope:f.scope,callerKey:"post-crash",operation:request.operation,
      fingerprint:request.fingerprint,index:0,effectId:effect,verifyNative:verify};
    expect(await reopened.reconcileAcknowledgedPhase({...reconciliation,verifyNative:async()=>false})).toBe(false);
    expect(await reopened.reconcileAcknowledgedPhase(reconciliation)).toBe(true);
    expect(verify).toHaveBeenCalledOnce();
    expect(reopened.inspect(f.scope,"post-crash")).toMatchObject({job:{state:"VERIFIED",effect_id:effect}});
  }finally{reopened?.close();f.dispose();}
});
it("historical indeterminate evidence never becomes eligible through ACK reconciliation",async()=>{
  const f=setup(true);
  try{
    const verify=vi.fn(async()=>true);
    expect(await f.journal.reconcileAcknowledgedPhase({scope:f.scope,callerKey:"alpha",operation:"create_view",
      fingerprint:f.intent().fingerprint,index:0,effectId:id(),verifyNative:verify})).toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(f.journal.admit(f.intent())).toMatchObject({kind:"hold",reason:"unreconciled_legacy_history"});
  }finally{f.dispose();}
});

it("ACK post-commit identity loss remains recoverable, never a false rejected send",async()=>{
  const f=setup();let reopened:UnifiedMutationJournal|undefined;
  try{
    const intent=f.intent("ack-identity"),admitted=f.journal.admit(intent),effect=id();
    if(admitted.kind!=="admitted")throw Error("permit missing");
    expect(f.journal.startPhase(admitted.permit,0)).toBe(true);
    const original=(f.journal as any).checkBackend.bind(f.journal);
    let count=0;const spy=vi.spyOn(f.journal as any,"checkBackend").mockImplementation(()=>{
      if(++count===2)throw Error("synthetic identity lost after ACK COMMIT");
      original();
    });
    expect(()=>f.journal.acknowledgePhase(admitted.permit,0,effect)).toThrow(CommitOutcomeUnknown);
    spy.mockRestore();
    reopened=f.reopen();
    expect(reopened.inspect(f.scope,"ack-identity")).toMatchObject({phases:[{state:"PROVIDER_ACK",effect_id:effect}]});
    expect(await reopened.reconcileAcknowledgedPhase({scope:f.scope,callerKey:"ack-identity",
      operation:intent.operation,fingerprint:intent.fingerprint,index:0,effectId:effect,
      verifyNative:async value=>value===effect})).toBe(true);
  }finally{reopened?.close();vi.restoreAllMocks();f.dispose();}
});
it("rejects altered legacy history and does not initialize any successor file",()=>{
  const f=setup(true);
  try{
    const old=f.proof.rawLegacy,altered=Buffer.from(old.toString("utf8").replace("118","119"));
    expect(altered.equals(old)).toBe(false);
    const fake={...f.proof,rawLegacy:altered};
    const newFile=path.join(path.dirname(f.file),"tampered.sqlite");
    expect(UnifiedMutationJournal.open({...f.options("initialize",fake),databasePath:newFile})).toMatchObject({kind:"refused"});
    expect(()=>readFileSync(newFile)).toThrow();
  }finally{f.dispose();}
});

// Migration provenance must account for reserved targets independently of the
// recorded operation count; a zero-entry snapshot is not necessarily clear.
it("fences legacy target claims even when the operation-entry count is zero",()=>{
  const f=setup(false,{"reserved-target":"historical-claim"});
  try {
    expect(f.journal.inspect(f.scope,"alpha")).toMatchObject({legacyBlocked:true});
    expect(f.journal.admit(f.intent())).toMatchObject({kind:"hold",reason:"unreconciled_legacy_history"});
    const reopened=f.reopen();
    try {expect(reopened.admit(f.intent("fresh"))).toMatchObject({kind:"hold",reason:"unreconciled_legacy_history"});}
    finally {reopened.close();}
  } finally {f.dispose();}
});
it("refuses malformed or absent legacy target-claim inventory before creating a journal",()=>{
  const f=setup();
  try {
    for(const [index,claims] of [undefined,null,[],true] .entries()){
      const legacy=JSON.parse(f.proof.rawLegacy.toString("utf8"));
      if(claims===undefined)delete legacy.target_claims;else legacy.target_claims=claims;
      const rawLegacy=Buffer.from(JSON.stringify(legacy,null,2)+"\n");
      const file=path.join(path.dirname(f.file),`invalid-claims-${index}.sqlite`);
      const result=UnifiedMutationJournal.open({...f.options("initialize"),databasePath:file,
        migration:{...f.proof,rawLegacy,sha256:hash(rawLegacy.toString("utf8"))}});
      expect(result.kind).toBe("refused");
      expect(()=>readFileSync(file)).toThrow();
    }
  }finally{f.dispose();}
});
