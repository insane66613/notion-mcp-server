import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { composeFullCandidate, inventory } from "../scripts/compose-full-native-release.mjs";

const head=execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim();
function temp() {
  const root=mkdtempSync(join(tmpdir(),"pr39-full-native-report-"));
  return {root, dispose:()=>rmSync(root,{recursive:true,force:true})};
}
describe("PR39 full worker candidate manifest is never release approval",()=>{
  it("attests every build byte from an exact source checkout but denies activation",()=>{
    const f=temp();try{
      const output=join(f.root,"candidate.json");
      const result=composeFullCandidate({repo:process.cwd(),build:resolve("build"),native:"-",output,head});
      expect(result.report.source_sha).toBe(head);
      expect(result.report.activation_authorized).toBe(false);
      expect(result.report.status).toBe("SOURCE_CANDIDATE_ONLY");
      expect(result.report.native_entrypoint_present).toBe(false);
      expect(result.report.compiled_count).toBeGreaterThan(70);
      const bytes=readFileSync(output);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(result.sha256);
      expect(JSON.parse(bytes.toString("utf8")).compiled_build).toEqual(result.report.compiled_build);
      expect(()=>composeFullCandidate({repo:process.cwd(),build:resolve("build"),native:"-",output,head})).toThrow("manifest target");
    }finally{f.dispose();}
  });
  it("does not infer SCM approval from a candidate executable filename",()=>{
    const f=temp();try{
      const native=join(f.root,"native"),output=join(f.root,"candidate.json");
      mkdirSync(native);writeFileSync(join(native,"NotionAwkoyDashboardMutation.exe"),Buffer.from("synthetic test only"));
      const result=composeFullCandidate({repo:process.cwd(),build:resolve("build"),native,output,head});
      expect(result.report.native_entrypoint_present).toBe(true);
      expect(result.report.native_count).toBe(1);
      expect(result.report.activation_authorized).toBe(false);
      expect(result.report.remaining_gates).toContain("service SID, ACL and credential custody independent readback");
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
  it("forbids symlinks inside any native package inventory",()=>{
    const f=temp();try{
      const native=join(f.root,"native"),output=join(f.root,"candidate.json");
      mkdirSync(native);
      writeFileSync(join(f.root,"outside"),"out-of-tree source");
      symlinkSync(join(f.root,"outside"),join(native,"redirect.txt"));
      expect(()=>inventory(native)).toThrow("symbolic-link inventory refused");
      expect(()=>composeFullCandidate({repo:process.cwd(),build:resolve("build"),native,output,head}))
        .toThrow("symbolic-link inventory refused");
      expect(existsSync(output)).toBe(false);
    }finally{f.dispose();}
  });
});
