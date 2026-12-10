import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { composeFullCandidate, inventory } from "../scripts/compose-full-native-release.mjs";

const head=execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim();
function temp() {
  const root=mkdtempSync(join(tmpdir(),"pr39-full-native-report-"));
  return {root, dispose:()=>rmSync(root,{recursive:true,force:true})};
}
describe("PR39 worker candidate inventory is never release approval",()=>{
  it("records every build byte but explicitly refuses source provenance and activation",()=>{
    const f=temp();try{
      const output=join(f.root,"candidate.json");
      const result=composeFullCandidate({repo:process.cwd(),build:resolve("build"),native:"-",output,head});
      expect(result.report.source_sha).toBe(head);
      expect(result.report.activation_authorized).toBe(false);
      expect(result.report.status).toBe("SOURCE_CANDIDATE_ONLY");
      expect(result.report.native_filename_present).toBe(false);
      expect(result.report.build_source_verified).toBe(false);
      expect(result.report.native_executable_verified).toBe(false);
      expect(result.report.compiled_count).toBeGreaterThan(70);
      expect(result.report.package_version).toBe("3.6.1");
      expect(result.report.service_name).toBe("NotionAwkoyDashboardMutation");
      expect(result.report.source_metadata_sha256.package_json).toMatch(/^[a-f0-9]{64}$/);
      const bytes=readFileSync(output);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(result.sha256);
      expect(JSON.parse(bytes.toString("utf8")).compiled_build).toEqual(result.report.compiled_build);
      expect(()=>composeFullCandidate({repo:process.cwd(),build:resolve("build"),native:"-",output,head})).toThrow("manifest output");
    }finally{f.dispose();}
  });
  it("does not infer SCM approval from a candidate executable filename",()=>{
    const f=temp();try{
      const native=join(f.root,"native"),output=join(f.root,"candidate.json");
      mkdirSync(native);writeFileSync(join(native,"NotionAwkoyDashboardMutation.exe"),Buffer.from("synthetic test only"));
      const result=composeFullCandidate({repo:process.cwd(),build:resolve("build"),native,output,head});
      expect(result.report.native_filename_present).toBe(true);
      expect(result.report.native_count).toBe(1);
      expect(result.report.native_executable_verified).toBe(false);
      expect(result.report.activation_authorized).toBe(false);
      expect(result.report.remaining_gates).toContain("operator-signed SCM identity, ACL, credential and migration receipt");
    }finally{f.dispose();}
  });
  it("rejects an arbitrary Git revision before writing a manifest",()=>{
    const f=temp();try{
      const output=join(f.root,"candidate.json");
      expect(()=>composeFullCandidate({repo:process.cwd(),build:resolve("build"),native:"-",output,head:"0".repeat(40)}))
        .toThrow("source HEAD drift");
      expect(existsSync(output)).toBe(false);
    }finally{f.dispose();}
  });
  it("rejects path links within a native artifact",()=>{
    const f=temp();try{
      const native=join(f.root,"native"),output=join(f.root,"candidate.json");
      mkdirSync(native);writeFileSync(join(f.root,"outside"),"outside");
      symlinkSync(join(f.root,"outside"),join(native,"redirect.txt"));
      expect(()=>inventory(native)).toThrow("symbolic-link inventory refused");
      expect(()=>composeFullCandidate({repo:process.cwd(),build:resolve("build"),native,output,head}))
        .toThrow("symbolic-link inventory refused");
      expect(existsSync(output)).toBe(false);
    }finally{f.dispose();}
  });
  it("rejects a linked inventory root",()=>{
    const f=temp();try {
      const real=join(f.root,"native"),linked=join(f.root,"linked-native");
      mkdirSync(real);writeFileSync(join(real,"item.dll"),"synthetic");
      symlinkSync(real,linked,"junction");
      expect(()=>inventory(linked)).toThrow("symlinked inventory path refused");
    }finally{f.dispose();}
  });
  it("rejects a linked output parent that resolves into the Git checkout",()=>{
    const f=temp();try{
      const linked=join(f.root,"linked-output");
      symlinkSync(process.cwd(),linked,"junction");
      const output=join(linked,"should-never-create-"+randomUUID()+".json");
      expect(()=>composeFullCandidate({repo:process.cwd(),build:resolve("build"),native:"-",output,head}))
        .toThrow("symlinked manifest output path refused");
      expect(existsSync(output)).toBe(false);
    }finally{f.dispose();}
  });
  it("rejects a Git subdirectory masquerading as the checkout root",()=>{
    const f=temp();try{
      const output=join(f.root,"candidate.json");
      expect(()=>composeFullCandidate({repo:resolve("scripts"),build:resolve("build"),native:"-",output,head}))
        .toThrow("repo is not the Git checkout root");
      expect(existsSync(output)).toBe(false);
    }finally{f.dispose();}
  });
  it("accepts a deliberately wrong-source build only as explicitly unverified bytes",()=>{
    const f=temp();
    const build=join(process.cwd(),".pr39-synthetic-compiled-"+randomUUID());
    try{
      mkdirSync(build);writeFileSync(join(build,"index.js"),"// unrelated synthetic build");
      const result=composeFullCandidate({repo:process.cwd(),build,native:"-",output:join(f.root,"candidate.json"),head});
      expect(result.report.compiled_count).toBe(1);
      expect(result.report.compiled_build[0].sha256).toBe(
        createHash("sha256").update("// unrelated synthetic build").digest("hex"));
      expect(result.report.build_source_verified).toBe(false);
      expect(result.report.activation_authorized).toBe(false);
    }finally{rmSync(build,{recursive:true,force:true});f.dispose();}
  });
  it("rejects reserved Windows output names before opening any file",()=>{
    const f=temp();try{
      for(const bad of ["CON.txt","NUL","COM1.log","LPT9","trailing.","name?.json"]) {
        expect(()=>composeFullCandidate({
          repo:process.cwd(),build:resolve("build"),native:"-",
          output:join(f.root,bad),head
        })).toThrow("Windows filesystem name collision");
      }
    }finally{f.dispose();}
  });
  it("refuses a directory swapped for a junction between traversal checks",async()=>{
    const f=temp();
    const native=join(f.root,"native"),sub=join(native,"sub");
    const outside=join(f.root,"outside");
    const injectedFile=join(process.cwd(),".pr39-race-test-"+randomUUID()+".mjs");
    try {
      mkdirSync(native);mkdirSync(sub);mkdirSync(outside);
      writeFileSync(join(sub,"real.dll"),"original");
      writeFileSync(join(outside,"foreign.dll"),"foreign");
      const source=readFileSync(resolve("scripts/compose-full-native-release.mjs"),"utf8");
      const targetLine="        visit(full);";
      expect(source.split(targetLine)).toHaveLength(2);
      const replacement="        renameSync(full,full+'.original'); symlinkSync("+JSON.stringify(outside)+",full,'junction');\n"+targetLine;
      const injected="import {renameSync,symlinkSync} from 'node:fs';\n"+source.replace(targetLine,replacement);
      writeFileSync(injectedFile,injected);
      const loaded=await import(pathToFileURL(injectedFile).href);
      expect(()=>loaded.inventory(native)).toThrow(/identity changed|symlink|junction/);
    }finally{rmSync(injectedFile,{force:true});f.dispose();}
  });
  it("rejects a non-NFC filename on the Windows target",()=>{
    const f=temp();try{
      const native=join(f.root,"native");
      mkdirSync(native);writeFileSync(join(native,"e\u0301.txt"),"synthetic");
      expect(()=>inventory(native)).toThrow("Windows filesystem name collision");
    }finally{f.dispose();}
  });
});
