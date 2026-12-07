// Reproducible preflight composition against the independently approved
// NotionAwkoy incumbent. This does NOT stage, authorize or activate a release.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync,
         readdirSync, readFileSync, openSync, writeSync, fsyncSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

const [liveArg, buildArg, manifestArg, sourceSha] = process.argv.slice(2);
if (!liveArg || !buildArg || !manifestArg || !/^[a-f0-9]{40}$/.test(sourceSha ?? "") || process.argv.length !== 6) {
  throw new Error("Usage: node compose-protected-notion-build.mjs LIVE_BUILD CANDIDATE_BUILD MANIFEST_JSON SOURCE_SHA");
}
const liveRoot = resolve(liveArg);
const buildRoot = resolve(buildArg);
const manifestPath = resolve(manifestArg);
const repoRoot = dirname(buildRoot);
const git = (ref) => execFileSync("git", ["-C", repoRoot, "rev-parse", ref], { encoding: "utf8", timeout: 10000 }).trim();
if (git("HEAD") !== sourceSha || execFileSync("git", ["-C", repoRoot, "status", "--porcelain"], { encoding: "utf8" }).trim()) {
  throw new Error("Source checkout SHA differs from approved candidate or is dirty");
}
const sourceTree = git("HEAD^{tree}");
if (liveRoot.toLowerCase() === buildRoot.toLowerCase()) throw new Error("Live and candidate builds must be separate");
if (!existsSync(liveRoot) || !existsSync(buildRoot) || existsSync(manifestPath)) {
  throw new Error("Required build root missing or manifest already exists");
}

const pinLiveOnly = new Map([
  ["dispatch/storm.js", "0C96442CCA1C2312A456D58331243C2E35945D5B3E416ADFBB22B4672B6C7A71"],
  ["operations/sanitycloud-public-api.js", "9692C0BAA208ADD6623D12146E2C38AC3EBAE05C04BC091BEE734F89ADCA9F78"],
]);
const approvedChanges = new Set([
  "dispatch/index.js", "operations/pages.js", "operations/views.js", "schema/public-https-url.js",
]);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex").toUpperCase();
function inventory(root) {
  const result = new Map();
  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error("No symlinks allowed in package build");
      if (entry.isDirectory()) { visit(absolute); continue; }
      if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
      const path = relative(root, absolute).replaceAll("\\", "/");
      const bytes = readFileSync(absolute);
      result.set(path, { sha256: sha256(bytes), bytes: bytes.length });
    }
  }
  visit(root);
  return result;
}
const live = inventory(liveRoot);
const before = inventory(buildRoot);
// Independently compile exact checked-in source to a NEW temporary output
// directory. Every candidate byte must match this fresh compiler output;
// otherwise an altered, stale or manually patched allowed module could pass
// the incumbent drift allowlist without source provenance.
const compiler = resolve(repoRoot, "node_modules", "typescript", "bin", "tsc");
const compilerVersion = execFileSync(process.execPath, [compiler, "--version"], {
  cwd: repoRoot, encoding: "utf8", timeout: 15000,
}).trim();
const compilerSha256 = sha256(readFileSync(compiler));
const lockfileSha256 = sha256(readFileSync(resolve(repoRoot, "package-lock.json")));
const independentBuildDir = mkdtempSync(join(tmpdir(), "notion-protected-rebuild-"));
try {
  execFileSync(process.execPath, [compiler,
    "--project", resolve(repoRoot, "tsconfig.json"),
    "--outDir", independentBuildDir,
  ], { cwd: repoRoot, encoding: "utf8", timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
  const rebuilt = inventory(independentBuildDir);
  if (rebuilt.size !== before.size) {
    throw new Error("Clean source rebuild module count does not match candidate build");
  }
  for (const [file, reference] of before) {
    if (rebuilt.get(file)?.sha256 !== reference.sha256 ||
        rebuilt.get(file)?.bytes !== reference.bytes) {
      throw new Error("Candidate compiled JavaScript lacks exact-source provenance: " + file);
    }
  }
} finally {
  rmSync(independentBuildDir, { recursive: true, force: true });
}
if (live.size !== 83 || before.size !== 81) {
  throw new Error("Unexpected module census: live=" + live.size + " candidate=" + before.size);
}
for (const [file, reference] of live) {
  const existing = before.get(file);
  if (!existing) {
    if (pinLiveOnly.get(file) !== reference.sha256) {
      throw new Error("Missing unexpected module or live-only pin mismatch: " + file);
    }
    continue;
  }
  if (reference.sha256 !== existing.sha256 && !approvedChanges.has(file)) {
    throw new Error("Unapproved compiled-module change: " + file);
  }
  if (reference.sha256 === existing.sha256 && approvedChanges.has(file)) {
    throw new Error("Expected reviewed module does not differ: " + file);
  }
}
for (const file of before.keys()) {
  if (!live.has(file)) throw new Error("Unexpected new compiled module: " + file);
}
for (const file of pinLiveOnly.keys()) {
  const origin = join(liveRoot, ...file.split("/"));
  const destination = join(buildRoot, ...file.split("/"));
  if (existsSync(destination)) throw new Error("Refusing to overwrite candidate module: " + file);
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(origin, destination);
}
const composed = inventory(buildRoot);
if (composed.size !== 83) throw new Error("Composed module count mismatch");
for (const [file, expected] of live) {
  const value = composed.get(file);
  if (!value) throw new Error("Missing composed module: " + file);
  if (pinLiveOnly.has(file) && value.sha256 !== expected.sha256) {
    throw new Error("Protected sidecar hash changed: " + file);
  }
  if (!approvedChanges.has(file) && value.sha256 !== expected.sha256) {
    throw new Error("Unapproved composed module drift: " + file);
  }
}
const output = {
  schema_version: 1,
  status: "COMPOSED_CANDIDATE_NOT_APPROVED_NOT_DEPLOYED",
  incumbent_release: "notionnow-20261206-controlled-dashboard-ae6fc42",
  source_commit: sourceSha,
  source_tree: sourceTree,
  compiled_source_verified: true,
  compiler_version: compilerVersion,
  compiler_entry_sha256: compilerSha256,
  package_lock_sha256: lockfileSha256,
  incumbent_module_count: live.size,
  candidate_module_count: before.size,
  composed_module_count: composed.size,
  protected_preserved_module_count: live.size - approvedChanges.size,
  changed_files: [...approvedChanges].sort(),
  preserved_live_only: [...pinLiveOnly.keys()].sort(),
  modules: [...composed].sort((a,b)=>a[0].localeCompare(b[0]))
    .map(([path,info]) => ({ path, ...info, origin: pinLiveOnly.has(path)
      ? "PINNED_APPROVED_INCUMBENT_ONLY"
      : approvedChanges.has(path) ? "SOURCE_BUILT_AND_VERIFIED" : "INCUMBENT_BYTE_IDENTICAL" })),
  limitations: [
    "Release authority and credentialed native acceptance are separate",
    "Ledger protection requires a stable client-supplied idempotency key",
    "Different keys, other hosts and external writers are not globally coordinated",
  ],
};
mkdirSync(dirname(manifestPath), { recursive: true });
const fd = openSync(manifestPath, "wx");
try { writeSync(fd, JSON.stringify(output, null, 2) + "\n"); fsyncSync(fd); }
finally { closeSync(fd); }
const saved = JSON.parse(readFileSync(manifestPath, "utf8"));
if (saved.composed_module_count !== 83 || saved.changed_files.length !== 4) {
  throw new Error("Manifest readback mismatches composition");
}
process.stdout.write("PROTECTED_COMPOSE_PREFLIGHT_PASS modules=83 changed=4 preserved=79\n");