// Independently attest EVERY packaged file against a manifest whose SHA-256
// and archive SHA-256 must be supplied from the separately approved receipt.
// Read-only: this never starts, mutates, or deploys the protected service.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync,
         readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const [manifestArg, archiveArg, manifestPin, archivePin] = process.argv.slice(2);
const hashPattern = /^[A-Fa-f0-9]{64}$/;
if (!manifestArg || !archiveArg || !hashPattern.test(manifestPin ?? "") ||
    !hashPattern.test(archivePin ?? "") || process.argv.length !== 6) {
  throw new Error("Usage: node verify-packed-protected-artifact.mjs MANIFEST TARBALL EXPECTED_MANIFEST_SHA256 EXPECTED_ARCHIVE_SHA256");
}
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex").toUpperCase();
const manifestBytes = readFileSync(resolve(manifestArg));
const archiveBytes = readFileSync(resolve(archiveArg));
assert.equal(sha256(manifestBytes), manifestPin.toUpperCase(), "untrusted manifest digest");
assert.equal(sha256(archiveBytes), archivePin.toUpperCase(), "untrusted archive digest");
assert.ok(archiveBytes.length < 4 * 1024 * 1024, "unexpectedly large package");
const manifest = JSON.parse(manifestBytes.toString("utf8"));
assert.equal(manifest.schema_version, 2);
assert.equal(manifest.compiled_source_verified, true);
assert.equal(manifest.locked_compiler_clean_install, true);
assert.equal(manifest.composed_module_count, 83);
const expected = new Map();
for (const item of manifest.modules) {
  const name = "package/build/" + item.path;
  assert.ok(!expected.has(name), "duplicate module");
  expected.set(name, { hash: item.sha256, bytes: item.bytes });
}
for (const item of manifest.package_envelope) {
  const name = "package/" + item.path;
  assert.ok(!expected.has(name), "duplicate envelope path");
  expected.set(name, { hash: item.sha256, bytes: item.bytes });
}
assert.equal(expected.size, 86);
const temporary = mkdtempSync(join(tmpdir(), "notion-pinned-package-"));
const archivedSnapshot = join(temporary, "pinned-input.tgz");
const tar = resolve(process.env.SystemRoot || "C:/Windows", "System32/tar.exe");
assert.ok(lstatSync(tar).isFile(), "trusted Windows tar not found");
try {
  // One exact byte buffer, snapshotted into an unpredictable private directory:
  // listing and extraction never reopen the original mutable archive pathname.
  const fd = openSync(archivedSnapshot, "wx", 0o600);
  try { writeFileSync(fd, archiveBytes); fsyncSync(fd); } finally { closeSync(fd); }
  const listing = execFileSync(tar, ["-tf", archivedSnapshot],
    { encoding: "utf8", timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  const entries = listing.trim().split(/\r?\n/);
  assert.equal(entries.length, expected.size, "unexpected package entry count");
  for (const item of entries) {
    assert.ok(/^package\/[a-zA-Z0-9._/-]+$/.test(item), "unsafe entry syntax");
    assert.ok(!item.split("/").includes(".."), "unsafe parent path");
    assert.ok(expected.has(item), "unapproved package entry: " + item);
  }
  assert.equal(new Set(entries).size, entries.length, "duplicate archive path");
  const verbose = execFileSync(tar, ["-tvf", archivedSnapshot],
    { encoding: "utf8", timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  const types = verbose.trim().split(/\r?\n/);
  assert.equal(types.length, expected.size, "archive type count mismatch");
  assert.ok(types.every((line) => line.startsWith("-")), "archive link/special entry forbidden");
  const extracted = join(temporary, "extracted");
  mkdirSync(extracted);
  execFileSync(tar, ["-xf", archivedSnapshot, "-C", extracted],
    { encoding: "utf8", timeout: 15000 });
  let filesFound = 0;
  function verifyDirectory(dir) {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, item.name);
      const stat = lstatSync(full);
      assert.ok(!stat.isSymbolicLink(), "symlink forbidden");
      if (stat.isDirectory()) { verifyDirectory(full); continue; }
      assert.ok(stat.isFile(), "unexpected special file");
      filesFound++;
    }
  }
  verifyDirectory(join(extracted, "package"));
  assert.equal(filesFound, expected.size, "unexpected extracted content");
  for (const [name, spec] of expected) {
    const bytes = readFileSync(join(extracted, ...name.split("/")));
    assert.equal(bytes.length, spec.bytes, "size mismatch: " + name);
    assert.equal(sha256(bytes), spec.hash, "hash mismatch: " + name);
  }
  const pkg = JSON.parse(readFileSync(join(extracted, "package/package.json"), "utf8"));
  const contract = manifest.runtime_contract;
  assert.equal(pkg.name, contract.name);
  assert.equal(pkg.version, contract.version);
  assert.equal(pkg.type, contract.type);
  assert.equal(pkg.bin?.["notion-mcp-server"], contract.bin);
  assert.deepEqual(pkg.files, contract.files);
  assert.equal(pkg.scripts?.prepare, "npm run build");
  assert.equal(pkg.dependencies?.["@notionhq/client"], "5.32.0");
  process.stdout.write("PINNED_PACKED_ARTIFACT_86_FILES_PASS archive_sha256=" +
    sha256(archiveBytes) + " manifest_sha256=" + sha256(manifestBytes) + "\n");
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
