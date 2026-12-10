import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { UnifiedMutationJournal, type JournalOptions, type MigrationWitness } from "../src/coordination/unified-mutation-journal.js";
const id = () => randomUUID().replace(/-/g, "");
const hash = (s:string) => createHash("sha256").update(s).digest("hex");
function setup(historical=false) {
  const dir=realpathSync.native(mkdtempSync(path.join(tmpdir(),"pr39-v4-journal-")));
  const scope={workspaceId:id(),principalId:id()},file=path.join(dir,"journal.sqlite");
  const data={version:1,hash_salt:"operator-evidence-01234567890123456789",
    entries:historical?{[hash("old")]:{state:"indeterminate",downstream_write_count:118}}:{},target_claims:{}};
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
  const opened=UnifiedMutationJournal.open(options("initialize",proof));
  if(opened.kind!=="opened")throw Error("fixture init: "+opened.reason);
  const journal=opened.journal;
  return {file,scope,proof,intent,journal,options,
    reopen(){const v=UnifiedMutationJournal.open(options("open"));if(v.kind!=="opened")throw Error(v.reason);return v.journal;},
    dispose(){journal.close();rmSync(dir,{recursive:true,force:true});}};
}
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
    const moduleUrl=pathToFileURL(path.resolve("src/coordination/unified-mutation-journal.ts")).href;
    const code=[
      "import {UnifiedMutationJournal} from "+JSON.stringify(moduleUrl)+";",
      "const scope="+JSON.stringify(f.scope)+";",
      "const file="+JSON.stringify(f.file)+";",
      "const options={databasePath:file,mode:'open',verifyLocalPath:p=>p===file,verifyScope:s=>s.workspaceId===scope.workspaceId&&s.principalId===scope.principalId};",
      "const r=UnifiedMutationJournal.open(options);if(r.kind!=='opened')process.exit(11);",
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
