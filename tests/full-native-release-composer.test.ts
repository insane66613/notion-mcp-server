import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { composeFullCandidate, inventory } from "../scripts/compose-full-native-release.mjs";

const head=execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim();
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const input=(native="-",build=resolve("build"))=>({repo:process.cwd(),build,native,head});
function temp() {
  const root=mkdtempSync(join(tmpdir(),"pr39-pure-worker-report-"));
  return {root,dispose:()=>rmSync(root,{recursive:true,force:true})};
}
describe("PR39 worker inventory is pure candidate data, not release approval",()=>{
  it("returns exact candidate bytes and pinned Git-object metadata without writing an output",()=>{
    const r=composeFullCandidate(input());
    const pkg=execFileSync("git",["show",head+":package.json"]);
    const scm=execFileSync("git",["show",head+":native/protected-mutation-pipe/ScmServiceDispatcher.cs"]);
    expect(r.sha256).toBe(digest(r.buffer));
    expect(JSON.parse(r.buffer.toString("utf8"))).toEqual(r.report);
    expect(r.report.source_sha).toBe(head);
    expect(r.report.source_tree).toBe(execFileSync("git",["rev-parse",head+"^{tree}"],{encoding:"utf8"}).trim());
    expect(r.report.source_metadata_from_pinned_git_objects).toBe(true);
    expect(r.report.source_metadata_sha256.package_json).toBe(digest(pkg));
    expect(r.report.source_metadata_sha256.scm_service_source).toBe(digest(scm));
    expect(r.report.activation_authorized).toBe(false);
    expect(r.report.build_source_verified).toBe(false);
    expect(r.report.native_executable_verified).toBe(false);
    expect(r.report.native_filename_present).toBe(false);
    expect(r.report.compiled_count).toBeGreaterThan(70);
  });
  it("CLI emits a complete report only through stdout, no output-path argument",()=>{
    const args=[resolve("scripts/compose-full-native-release.mjs"),process.cwd(),resolve("build"),"-",head];
    const call=spawnSync(process.execPath,args,{encoding:"utf8",timeout:20000,maxBuffer:2*1024*1024});
    expect(call.status,call.stderr).toBe(0);
    const report=JSON.parse(call.stdout);
    expect(report.source_sha).toBe(head);
    expect(report.activation_authorized).toBe(false);
    expect(call.stderr).toContain("UNAPPROVED_SOURCE_INVENTORY_SHA256=");
    expect(call.stderr).toContain(digest(Buffer.from(call.stdout)));
    const invalid=spawnSync(process.execPath,[...args.slice(0,4),resolve("unused.json"),head],
      {encoding:"utf8",timeout:20000,maxBuffer:2*1024*1024});
    expect(invalid.status).not.toBe(0);
  });
  it("does not authorize an arbitrary file named like a native worker",()=>{
    const f=temp();try{
      const native=join(f.root,"native");
      mkdirSync(native);
      writeFileSync(join(native,"NotionAwkoyDashboardMutation.exe"),"synthetic test only");
      const r=composeFullCandidate(input(native));
      expect(r.report.native_filename_present).toBe(true);
      expect(r.report.native_executable_verified).toBe(false);
      expect(r.report.activation_authorized).toBe(false);
    }finally{f.dispose();}
  });
  it("rejects the legacy writable output parameter without any new file",()=>{
    const f=temp();try{
      const target=join(f.root,"unapproved.json");
      expect(()=>composeFullCandidate({...input(),output:target}))
        .toThrow("manifest output path prohibited");
      expect(existsSync(target)).toBe(false);
      const linked=join(f.root,"linked-to-source");
      symlinkSync(process.cwd(),linked,"junction");
      const another=join(linked,"should-not-appear-"+randomUUID()+".json");
      expect(()=>composeFullCandidate({...input(),output:another}))
        .toThrow("manifest output path prohibited");
      expect(existsSync(another)).toBe(false);
    }finally{f.dispose();}
  });
  it("rejects a mismatched Git HEAD without a report",()=>{
    expect(()=>composeFullCandidate({...input(),head:"0".repeat(40)})).toThrow("source HEAD drift");
  });
  it("rejects a Git subdirectory masquerading as the checkout root",()=>{
    expect(()=>composeFullCandidate({...input(),repo:resolve("scripts")}))
      .toThrow("repo is not the Git checkout root");
  });
  it("treats a deliberately unrelated build as unverified bytes, never source proof",()=>{
    const path=join(process.cwd(),".pr39-wrong-build-"+randomUUID());
    try{
      mkdirSync(path);
      writeFileSync(join(path,"index.js"),"// unrelated build bytes");
      const r=composeFullCandidate(input("-",path));
      expect(r.report.compiled_count).toBe(1);
      expect(r.report.compiled_build[0].sha256).toBe(digest(Buffer.from("// unrelated build bytes")));
      expect(r.report.build_source_verified).toBe(false);
      expect(r.report.activation_authorized).toBe(false);
    }finally{rmSync(path,{recursive:true,force:true});}
  });
  it("rejects symlinked inventory roots and descendant links",()=>{
    const f=temp();try{
      const native=join(f.root,"native"),linked=join(f.root,"linked");
      mkdirSync(native);
      writeFileSync(join(native,"test.dll"),"test");
      symlinkSync(native,linked,"junction");
      expect(()=>inventory(linked)).toThrow("symlinked inventory path refused");
      symlinkSync(join(native,"test.dll"),join(native,"redirect.dll"));
      expect(()=>inventory(native)).toThrow("symbolic-link inventory refused");
    }finally{f.dispose();}
  });
  it("detects a directory replaced with a junction between traversal checks",async()=>{
    const f=temp(),native=join(f.root,"native"),sub=join(native,"sub"),outside=join(f.root,"outside");
    const injectedFile=join(process.cwd(),".pr39-race-test-"+randomUUID()+".mjs");
    try{
      mkdirSync(native);mkdirSync(sub);mkdirSync(outside);
      writeFileSync(join(sub,"real.dll"),"original");
      writeFileSync(join(outside,"foreign.dll"),"foreign");
      const source=readFileSync(resolve("scripts/compose-full-native-release.mjs"),"utf8");
      const anchor="        visit(full);";
      expect(source.split(anchor)).toHaveLength(2);
      const inject="        renameSync(full,full+'.original'); symlinkSync("+JSON.stringify(outside)+",full,'junction');\n"+anchor;
      writeFileSync(injectedFile,"import {renameSync,symlinkSync} from 'node:fs';\n"+source.replace(anchor,inject));
      const loaded=await import(pathToFileURL(injectedFile).href);
      expect(()=>loaded.inventory(native)).toThrow(/identity changed|symlink|junction/);
    }finally{rmSync(injectedFile,{force:true});f.dispose();}
  });
  it("rejects non-NFC paths within an inventory on Windows",()=>{
    const f=temp();try{
      const native=join(f.root,"native");
      mkdirSync(native);writeFileSync(join(native,"e\u0301.txt"),"synthetic");
      expect(()=>inventory(native)).toThrow("Windows filesystem name collision");
    }finally{f.dispose();}
  });
});
