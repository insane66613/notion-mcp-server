// PR39 complete-source release inventory. NOT an installer or release approval.
// This exact-Git and byte-inventory report cannot confer provider/SCM authority.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, writeSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const SHA = /^[a-f0-9]{40}$/;
function digest(bytes) { return createHash("sha256").update(bytes).digest("hex"); }
function within(parent, child) {
  const difference = relative(parent, child);
  return difference !== "" && !isAbsolute(difference) && !difference.startsWith(".."+sep) && difference !== ".." && !difference.startsWith(sep);
}
function git(root, ...args) {
  return execFileSync("git", ["-C", root, ...args], { encoding:"utf8", timeout:12000 }).trim();
}
export function inventory(directory, maxFiles=10000) {
  const root = realpathSync.native(resolve(directory));
  if (!lstatSync(root).isDirectory()) throw Error("not a directory");
  const files = [];
  function visit(dir) {
    const names = readdirSync(dir,{withFileTypes:true});
    for (const entry of names) {
      const full = join(dir,entry.name);
      if (entry.isSymbolicLink()) throw Error("symbolic-link inventory refused");
      if (entry.isDirectory()) { visit(full); continue; }
      if (!entry.isFile()) throw Error("nonregular inventory entry");
      const rel = relative(root,full).replaceAll("\\","/");
      if (!rel || rel.startsWith("../") || rel.includes("\0")) throw Error("invalid relative path");
      const stat = lstatSync(full);
      if (stat.size>256*1024*1024) throw Error("oversized file");
      const bytes = readFileSync(full);
      files.push({path:rel,bytes:stat.size,sha256:digest(bytes)});
      if (files.length>maxFiles) throw Error("inventory size exceeded");
    }
  }
  visit(root);
  files.sort((a,b)=>a.path.localeCompare(b.path,"en"));
  if (new Set(files.map(x=>x.path.toLowerCase())).size!==files.length) throw Error("case collision");
  return Object.freeze(files);
}
export function composeFullCandidate({repo,build,native,output,head}) {
  if (!SHA.test(head)) throw Error("invalid exact source SHA");
  const sourceRoot=realpathSync.native(resolve(repo));
  const buildRoot=realpathSync.native(resolve(build));
  if (!within(sourceRoot,buildRoot)) throw Error("build must be inside exact source checkout");
  if (git(sourceRoot,"rev-parse","HEAD")!==head) throw Error("source HEAD drift");
  if (git(sourceRoot,"status","--porcelain","--untracked-files=no")!=="") throw Error("dirty tracked source");
  const tree=git(sourceRoot,"rev-parse","HEAD^{tree}");
  if (!SHA.test(tree)) throw Error("source tree unavailable");
  const buildFiles=inventory(buildRoot);
  if (!buildFiles.some(f=>f.path==="index.js")) throw Error("compiled entrypoint missing");
  let nativeFiles=[];
  if (native !== "-") nativeFiles=inventory(native);
  const executable = nativeFiles.find(f=>f.path==="NotionAwkoyDashboardMutation.exe");
  const sourceOnly=executable===undefined;
  const target=resolve(output);
  if (existsSync(target) || target===sourceRoot || within(sourceRoot,target)) throw Error("manifest target must be new and outside repository");
  // Even with native files this report is UNAPPROVED. An operator-signed
  // credential/service/ACL/migration receipt and native acceptance are required.
  const report={
    schema:"notionawkoy-pr39-full-native-candidate-v1",
    source_sha:head,source_tree:tree,
    package_version:"3.6.1",service_name:"NotionAwkoyDashboardMutation",
    compiled_build:buildFiles,native_artifacts:nativeFiles,
    compiled_count:buildFiles.length,native_count:nativeFiles.length,
    native_entrypoint_present:!sourceOnly,
    activation_authorized:false,
    status:"SOURCE_CANDIDATE_ONLY",
    remaining_gates:[
      "exact-current-head whole-PR Copilot PASS",
      "approved executable and native operator-signed receipt",
      "service SID, ACL and credential custody independent readback",
      "quiesced incumbent ledger with historical unknown-effect fencing",
      "exclusive single-worker provider authority",
      "native provider acceptance and protected rollback"
    ]
  };
  const encoded=Buffer.from(JSON.stringify(report,null,2)+"\n");
  const fd=openSync(target,"wx",0o600);
  try{writeSync(fd,encoded);fsyncSync(fd);}finally{closeSync(fd);}
  return {report,sha256:digest(encoded)};
}
if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const [repo,build,native,output,head]=process.argv.slice(2);
  if (!repo||!build||!native||!output||!head||process.argv.length!==7)
    throw Error("Usage: node compose-full-native-release.mjs REPO BUILD NATIVE_DIR_OR_DASH OUTPUT_JSON EXACT_SHA");
  const result=composeFullCandidate({repo,build,native,output,head});
  process.stdout.write(JSON.stringify({sha256:result.sha256,compiled_count:result.report.compiled_count,native_count:result.report.native_count,activation_authorized:false})+"\n");
}
