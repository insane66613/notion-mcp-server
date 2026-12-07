// Reject a packaged artifact unless every byte matches the source-attested
// preflight manifest. Read-only verification; never activates a service.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const [manifestArg, archiveArg] = process.argv.slice(2);
if (!manifestArg || !archiveArg || process.argv.length !== 4) {
  throw new Error("Usage: node verify-packed-protected-artifact.mjs MANIFEST TARBALL");
}
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex").toUpperCase();
const archive = resolve(archiveArg);
const manifestBytes = readFileSync(resolve(manifestArg));
const manifest = JSON.parse(manifestBytes.toString("utf8"));
assert.equal(manifest.schema_version, 2);
assert.equal(manifest.compiled_source_verified, true);
assert.equal(manifest.locked_compiler_clean_install, true);
assert.equal(manifest.composed_module_count, 83);
const expected = new Map();
for (const item of manifest.modules) {
  const name = "package/build/" + item.path;
  assert.ok(!expected.has(name), "duplicate manifest path");
  expected.set(name, { hash: item.sha256, bytes: item.bytes });
}
for (const item of manifest.package_envelope) {
  const name = "package/" + item.path;
  assert.ok(!expected.has(name), "duplicate envelope path");
  expected.set(name, { hash: item.sha256, bytes: item.bytes });
}
assert.equal(expected.size, 86);
const listing = execFileSync("tar", ["-tf", archive],
  { encoding: "utf8", timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
const entries = listing.trim().split(/\r?\n/);
assert.equal(entries.length, expected.size, "unexpected package entry count");
for (const item of entries) {
  assert.ok(/^package\/[a-zA-Z0-9._/-]+$/.test(item), "unsafe entry syntax");
  assert.ok(!item.split("/").includes(".."), "unsafe parent path");
  assert.ok(expected.has(item), "unapproved package entry: " + item);
}
assert.equal(new Set(entries).size, entries.length, "duplicate archive path");
const temporary = mkdtempSync(join(tmpdir(), "notion-protected-package-attest-"));
try {
  execFileSync("tar", ["-xf", archive, "-C", temporary],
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
  verifyDirectory(join(temporary, "package"));
  assert.equal(filesFound, expected.size, "unexpected extracted content");
  for (const [name, spec] of expected) {
    const bytes = readFileSync(join(temporary, ...name.split("/")));
    assert.equal(bytes.length, spec.bytes, "size mismatch: " + name);
    assert.equal(sha256(bytes), spec.hash, "hash mismatch: " + name);
  }
  const pkg = JSON.parse(readFileSync(join(temporary, "package/package.json"), "utf8"));
  const contract = manifest.runtime_contract;
  assert.equal(pkg.name, contract.name);
  assert.equal(pkg.version, contract.version);
  assert.equal(pkg.type, contract.type);
  assert.equal(pkg.bin?.["notion-mcp-server"], contract.bin);
  assert.deepEqual(pkg.files, contract.files);
  assert.equal(pkg.scripts?.prepare, "npm run build");
  assert.equal(pkg.dependencies?.["@notionhq/client"], "5.32.0");
  process.stdout.write("PACKED_ARTIFACT_ALL_86_FILES_ATTESTED archive_sha256=" +
    sha256(readFileSync(archive)) + " manifest_sha256=" + sha256(manifestBytes) + "\n");
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
