// Read-only candidate inventory for PR39; NOT proof of a reproducible build,
// service authorization, credential custody or native release acceptance.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync,
  openSync, readFileSync, readdirSync, realpathSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const SHA=/^[a-f0-9]{40}$/;
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const same=(a,b)=>process.platform==="win32"?a.toLowerCase()===b.toLowerCase():a===b;
function childOf(parent,child) {
  const difference=relative(parent,child);
  return difference!==""&&!isAbsolute(difference)&&difference!==".."&&!difference.startsWith(".."+sep);
}
function git(root,...args) {
  return execFileSync("git",["-C",root,...args],{encoding:"utf8",timeout:12000}).trim();
}
function checkedPath(input,kind) {
  const full=resolve(input);
  let part=full;
  while (true) {
    const st=lstatSync(part);
    if (st.isSymbolicLink()) throw Error("symlinked "+kind+" path refused");
    const parent=dirname(part);
    if (part===parent) break;
    part=parent;
  }
  return realpathSync.native(full);
}
function validWindowsName(relativePath) {
  for (const segment of relativePath.split("/")) {
    if (!segment||segment!==segment.normalize("NFC")||/[ .]$/.test(segment)||
        /[<>:"|?*\x00-\x1f]/.test(segment)||/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(segment))
      throw Error("Windows filesystem name collision or invalid segment");
  }
}
export function inventory(directory,maxFiles=10000) {
  const root=checkedPath(directory,"inventory");
  if (!lstatSync(root).isDirectory()) throw Error("not a directory");
  const files=[];
  function visit(dir) {
    for(const entry of readdirSync(dir,{withFileTypes:true})) {
      const full=join(dir,entry.name);
      if(entry.isSymbolicLink()) throw Error("symbolic-link inventory refused");
      if(entry.isDirectory()) {
        if(lstatSync(full).isSymbolicLink())throw Error("symbolic-link inventory refused");
        visit(full);continue;
      }
      if(!entry.isFile())throw Error("nonregular inventory entry");
      const rel=relative(root,full).replaceAll("\\","/");
      if(!rel||rel.startsWith("../")||rel.includes("\0"))throw Error("invalid relative path");
      validWindowsName(rel);
      const before=lstatSync(full);
      if(!before.isFile()||before.isSymbolicLink())throw Error("file identity changed before read");
      const flags=constants.O_RDONLY|(constants.O_NOFOLLOW??0);
      const fd=openSync(full,flags);
      let bytes,inside;
      try {
        inside=fstatSync(fd);
        if(!inside.isFile()||inside.size>256*1024*1024)throw Error("invalid opened file");
        bytes=readFileSync(fd);
      }finally{closeSync(fd);}
      const after=lstatSync(full);
      if(after.isSymbolicLink()||!after.isFile()||after.dev!==inside.dev||after.ino!==inside.ino||
         before.dev!==inside.dev||before.ino!==inside.ino||bytes.length!==inside.size||after.size!==inside.size)
        throw Error("file identity or byte length changed while inventorying");
      files.push({path:rel,bytes:bytes.length,sha256:digest(bytes)});
      if(files.length>maxFiles)throw Error("inventory limit exceeded");
    }
  }
  visit(root);
  files.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  if(new Set(files.map(f=>f.path.toLowerCase())).size!==files.length)throw Error("case-colliding package entries");
  return Object.freeze(files);
}
export function composeFullCandidate({repo,build,native,output,head}) {
  if(!SHA.test(head))throw Error("invalid exact source SHA");
  const sourceRoot=checkedPath(repo,"repository");
  const gitRoot=checkedPath(git(sourceRoot,"rev-parse","--show-toplevel"),"repository");
  if(!same(sourceRoot,gitRoot))throw Error("repo is not the Git checkout root");
  const buildRoot=checkedPath(build,"build");
  if(!childOf(sourceRoot,buildRoot))throw Error("build must be within exact checkout");
  if(git(sourceRoot,"rev-parse","HEAD")!==head)throw Error("source HEAD drift");
  if(git(sourceRoot,"status","--porcelain","--untracked-files=no")!=="")throw Error("dirty tracked source");
  const tree=git(sourceRoot,"rev-parse","HEAD^{tree}");
  if(!SHA.test(tree))throw Error("source tree unavailable");
  const packageFile=join(sourceRoot,"package.json");
  const serviceFile=join(sourceRoot,"native/protected-mutation-pipe/ScmServiceDispatcher.cs");
  const packageVersion=JSON.parse(readFileSync(packageFile,"utf8")).version;
  const serviceCode=readFileSync(serviceFile,"utf8");
  const serviceMatch=/public const string ServiceName = "([A-Za-z0-9._-]+)";/.exec(serviceCode);
  if(packageVersion!=="3.6.1"||serviceMatch?.[1]!=="NotionAwkoyDashboardMutation")
    throw Error("source metadata not supported by this preflight");
  const compiled=inventory(buildRoot);
  if(!compiled.some(f=>f.path==="index.js"))throw Error("compiled entrypoint missing");
  const nativeFiles=native==="-"?[]:inventory(native);
  const nativeFilenamePresent=nativeFiles.some(f=>f.path==="NotionAwkoyDashboardMutation.exe");
  const target=resolve(output);
  const parent=checkedPath(dirname(target),"manifest output");
  if(existsSync(target)||same(parent,sourceRoot)||childOf(sourceRoot,parent))
    throw Error("manifest output must be new and outside source");
  validWindowsName(target.substring(target.lastIndexOf(sep)+1));
  const report={
    schema:"notionawkoy-pr39-worker-candidate-inventory-v2",
    status:"SOURCE_CANDIDATE_ONLY",
    source_sha:head,source_tree:tree,
    source_metadata_sha256:{package_json:digest(readFileSync(packageFile)),
      scm_service_source:digest(readFileSync(serviceFile))},
    package_version:packageVersion,service_name:serviceMatch[1],
    compiled_build:compiled,native_artifacts:nativeFiles,
    compiled_count:compiled.length,native_count:nativeFiles.length,
    native_filename_present:nativeFilenamePresent,
    build_source_verified:false,native_executable_verified:false,
    activation_authorized:false,
    caveat:"Inventoried files are NOT independently proven to come from source_sha; no reproducible build or native/credential acceptance is claimed.",
    remaining_gates:[
      "whole-PR exact-head technical PASS",
      "reproducible build and complete executable artifact attestation",
      "operator-signed SCM identity, ACL, credential and migration receipt",
      "quiesce old provider writer and retain unresolved historical mutations",
      "one native-owned mutation authority and actual provider acceptance",
      "approved rollback and independent release readback"
    ]
  };
  const payload=Buffer.from(JSON.stringify(report,null,2)+"\n");
  const fd=openSync(target,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY,0o600);
  try {writeSync(fd,payload);fsyncSync(fd);}finally {closeSync(fd);}
  return {report,sha256:digest(payload)};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const [repo,build,native,output,head]=process.argv.slice(2);
  if(!repo||!build||!native||!output||!head||process.argv.length!==7)
    throw Error("Usage: compose-full-native-release.mjs REPO BUILD NATIVE_OR_DASH REPORT EXACT_SHA");
  const result=composeFullCandidate({repo,build,native,output,head});
  process.stdout.write(JSON.stringify({sha256:result.sha256,compiled_count:result.report.compiled_count,
    native_count:result.report.native_count,activation_authorized:false,build_source_verified:false})+"\n");
}
