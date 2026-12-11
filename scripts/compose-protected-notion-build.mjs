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
// A clean source and a second compilation alone cannot attest the installed
// compiler: a modified local TypeScript package could generate both outputs.
// Install exact pinned dependencies from the lockfile into a disposable
// directory (no lifecycle scripts), then compare the ENTIRE installed
// TypeScript package with that independently installed reference. Compile
// using its own compiler implementation, not the mutable checkout copy.
function inventoryAllFiles(root) {
  const out = new Map();
  function visit(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error("Symlink forbidden in compiler attestation");
      if (entry.isDirectory()) { visit(full); continue; }
      if (!entry.isFile()) throw new Error("Unsupported compiler package entry");
      out.set(relative(root, full).replaceAll("\\", "/"), sha256(readFileSync(full)));
    }
  }
  visit(root);
  return out;
}
const lockfileBytes = readFileSync(resolve(repoRoot, "package-lock.json"));
const lockfile = JSON.parse(lockfileBytes.toString("utf8"));
const lockedTs = lockfile.packages?.["node_modules/typescript"];
if (lockedTs?.version !== "7.0.2" ||
    lockedTs.integrity !== "sha512-8FYau96o3NKOhbjKi/qNvG/W5jhzxkbdm5sj9AbZ/5T5sWqn3hJgLfGx27sRKZWTvyzCP8dLRBTf5tBTSRVUNA==") {
  throw new Error("Unexpected or missing pinned TypeScript package integrity");
}
const lockfileSha256 = sha256(lockfileBytes);
const isolatedInstall = mkdtempSync(join(tmpdir(), "notion-protected-lock-install-"));
let compilerVersion, compilerSha256, compilerPackageSha256, compilerPackageFileCount;
let npmVersion, npmPackageSha256, npmPackageFileCount, sourceArchiveSha256, envelopeSourceHashes;
let exactSourceRebuild;
try {
  // The archive is created from the immutable Git commit, not mutable working
  // files. Source/dependencies are subsequently compiled inside this snapshot.
  const gitArchive = execFileSync("git", ["-C", repoRoot, "archive", "--format=tar", sourceSha],
    { maxBuffer: 64 * 1024 * 1024, timeout: 15000 });
  sourceArchiveSha256 = sha256(gitArchive);
  const systemTar = resolve(process.env.SystemRoot || "C:/Windows", "System32/tar.exe");
  if (!existsSync(systemTar)) throw new Error("Trusted Windows tar utility not found");
  execFileSync(systemTar, ["-xf", "-", "-C", isolatedInstall],
    { input: gitArchive, timeout: 15000, maxBuffer: 8 * 1024 * 1024 });
  if (sha256(readFileSync(resolve(isolatedInstall, "package-lock.json"))) !== lockfileSha256) {
    throw new Error("Git source archive lockfile differs from checked-out source");
  }
  envelopeSourceHashes = new Map(["LICENSE", "README.md", "package.json"]
    .map((file) => [file, sha256(readFileSync(resolve(isolatedInstall, file)))]));
  // Invoke npm through an explicit location bound to the running Node binary.
  // Never resolve npm or the command processor from PATH/ComSpec.
  const npmRoot = resolve(dirname(process.execPath), "node_modules/npm");
  const npmCli = resolve(npmRoot, "bin/npm-cli.js");
  const npmPkg = JSON.parse(readFileSync(resolve(npmRoot, "package.json"), "utf8"));
  if (npmPkg.version !== "11.12.1") throw new Error("Unexpected Node-bundled npm version for protected build");
  npmVersion = npmPkg.version;
  const npmFiles = inventoryAllFiles(npmRoot);
  npmPackageFileCount = npmFiles.size;
  npmPackageSha256 = sha256(Buffer.from([...npmFiles].sort((a,b) => a[0].localeCompare(b[0]))
    .map(([path, hash]) => path + ":" + hash).join("\n")));
  execFileSync(process.execPath, [npmCli, "ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: isolatedInstall, encoding: "utf8", timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
  const cleanTs = resolve(isolatedInstall, "node_modules/typescript");
  const localTs = resolve(repoRoot, "node_modules/typescript");
  const cleanFiles = inventoryAllFiles(cleanTs);
  const localFiles = inventoryAllFiles(localTs);
  if (!cleanFiles.size || cleanFiles.size !== localFiles.size) {
    throw new Error("Installed TypeScript package file census mismatch");
  }
  for (const [path, hash] of cleanFiles) {
    if (localFiles.get(path) !== hash) {
      throw new Error("Locally installed TypeScript compiler differs from pinned lockfile package: " + path);
    }
  }
  compilerPackageFileCount = cleanFiles.size;
  compilerPackageSha256 = sha256(Buffer.from([...cleanFiles].sort((a,b) => a[0].localeCompare(b[0]))
    .map(([path, hash]) => path + ":" + hash).join("\n")));
  const compiler = resolve(cleanTs, "bin/tsc");
  compilerVersion = execFileSync(process.execPath, [compiler, "--version"], {
    cwd: isolatedInstall, encoding: "utf8", timeout: 15000,
  }).trim();
  compilerSha256 = sha256(readFileSync(compiler));
  const independentBuildDir = resolve(isolatedInstall, "rebuild");
  mkdirSync(independentBuildDir, { recursive: true });
  execFileSync(process.execPath, [compiler,
    "--project", resolve(isolatedInstall, "tsconfig.json"),
    "--outDir", independentBuildDir,
  ], { cwd: isolatedInstall, encoding: "utf8", timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
  const cleanFilesAfterCompile = inventoryAllFiles(cleanTs);
  if (cleanFilesAfterCompile.size !== cleanFiles.size ||
      [...cleanFiles].some(([path, hash]) => cleanFilesAfterCompile.get(path) !== hash)) {
    throw new Error("Locked compiler package mutated during isolated build");
  }
  const rebuilt = inventory(independentBuildDir);
  exactSourceRebuild = rebuilt;
  if (rebuilt.size !== before.size) {
    throw new Error("Clean compiler source rebuild module count does not match candidate build");
  }
  for (const [file, reference] of before) {
    if (rebuilt.get(file)?.sha256 !== reference.sha256 ||
        rebuilt.get(file)?.bytes !== reference.bytes) {
      throw new Error("Candidate JavaScript lacks locked-compiler source provenance: " + file);
    }
  }
} finally {
  rmSync(isolatedInstall, { recursive: true, force: true });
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
  if (approvedChanges.has(file) && value.sha256 !== exactSourceRebuild.get(file)?.sha256) {
    throw new Error("Reviewed module changed since immutable source rebuild: " + file);
  }
}
// Bind the complete published package envelope, not only its JavaScript.
// npm pack is run with lifecycle scripts disabled; the archive verifier must
// compare these exact source bytes and all 83 compiled modules after extraction.
const packageEnvelope = ["LICENSE", "README.md", "package.json"].map((path) => {
  const bytes = readFileSync(resolve(repoRoot, path));
  const hash = sha256(bytes);
  if (envelopeSourceHashes.get(path) !== hash) {
    throw new Error("Published package envelope differs from exact Git source: " + path);
  }
  return { path, sha256: hash, bytes: bytes.length };
});
const pkg = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8"));
if (pkg.name !== "notion-mcp-server" || pkg.version !== "3.6.1" ||
    pkg.type !== "module" || pkg.bin?.["notion-mcp-server"] !== "build/index.js" ||
    pkg.files?.length !== 1 || pkg.files[0] !== "build" ||
    pkg.scripts?.prepare !== "npm run build" ||
    pkg.dependencies?.["@notionhq/client"] !== "5.32.0") {
  throw new Error("Published package runtime contract differs from approved protected baseline");
}
const output = {
  schema_version: 2,
  status: "COMPOSED_CANDIDATE_NOT_APPROVED_NOT_DEPLOYED",
  incumbent_release: "notionnow-20261206-controlled-dashboard-ae6fc42",
  source_commit: sourceSha,
  source_tree: sourceTree,
  compiled_source_verified: true,
  compiler_version: compilerVersion,
  compiler_entry_sha256: compilerSha256,
  compiler_package_sha256: compilerPackageSha256,
  compiler_package_file_count: compilerPackageFileCount,
  npm_version: npmVersion,
  npm_package_sha256: npmPackageSha256,
  npm_package_file_count: npmPackageFileCount,
  exact_source_git_archive_sha256: sourceArchiveSha256,
  locked_typescript_version: lockedTs.version,
  locked_typescript_integrity: lockedTs.integrity,
  locked_compiler_clean_install: true,
  package_lock_sha256: lockfileSha256,
  package_envelope: packageEnvelope,
  runtime_contract: {
    name: pkg.name, version: pkg.version, type: pkg.type,
    bin: pkg.bin["notion-mcp-server"], files: pkg.files,
  },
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