// Offline, fail-closed reconciliation of pre-target-claim Dashboard test history.
// Never run --apply while the NotionNow service is listening or an owner lease is unknown.
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { resolve, join, dirname, basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import net from "node:net";
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const TARGETED = new Set([
  "ensure_dashboard_widget", "render_visual_component",
  "apply_dashboard_manifest", "reconcile_dashboard",
]);
const digest = (x) => createHash("sha256").update(x).digest("hex");
const fail = (code) => { throw new Error(code); };
const iso = (x) => { const n = Date.parse(x); return Number.isFinite(n) ? n : NaN; };
function assertWitness(w) {
  if (!w || !UUID.test(w.view_id) || !UUID.test(w.native_request_a) ||
      !UUID.test(w.native_request_b) || w.native_request_a === w.native_request_b ||
      !w.empty_a || !w.empty_b || !Number.isFinite(iso(w.created_time)) ||
      !Number.isFinite(iso(w.read_time_a)) || !Number.isFinite(iso(w.read_time_b)) ||
      iso(w.read_time_a) <= iso(w.created_time) || iso(w.read_time_b) <= iso(w.created_time)) {
    fail("NATIVE_WITNESS_INVALID");
  }
}
export function planReconciliation(ledger, witness, originalSha) {
  assertWitness(witness);
  if (!ledger || ledger.version !== 1 || !ledger.entries ||
      typeof ledger.entries !== "object" || Array.isArray(ledger.entries) ||
      !ledger.hash_salt || typeof ledger.hash_salt !== "string" ||
      !ledger.target_claims || Object.keys(ledger.target_claims).length !== 0 ||
      ledger.legacy_widget_reconciliation) fail("LEDGER_BASELINE_UNEXPECTED");
  const legacy = Object.entries(ledger.entries).filter(([, e]) =>
    TARGETED.has(e?.operation) && e.downstream_write_attempted &&
    !Array.isArray(e.target_claim_scopes));
  if (!legacy.length) fail("NO_UNATTRIBUTED_HISTORY");
  let maxAttempt = 0;
  for (const [key, entry] of legacy) {
    if (entry.state !== "completed" || typeof entry.operation_result_ok !== "boolean" ||
        !entry.stored_result) fail("UNRESOLVED_LEGACY_ITEM");
    const attempt = iso(entry.updated_at);
    if (!Number.isFinite(attempt)) fail("BAD_HISTORY_TIMESTAMP");
    maxAttempt = Math.max(maxAttempt, attempt);
    // A completed historical operation may have changed a different view.
    // Never alter that entry or claim it had no external effects.
  }
  if (maxAttempt + 24 * 3600000 >= iso(witness.created_time)) fail("TARGET_NOT_NEWER_THAN_HISTORY");
  const history = legacy.map(([key, e]) =>
    [key, e.operation, e.updated_at, e.state]).sort((a, b) => a[0].localeCompare(b[0]));
  const historyDigest = digest(JSON.stringify(history));
  const next = structuredClone(ledger);
  const viewKey = witness.view_id.replace(/-/g, "").toLowerCase();
  next.target_admission_witnesses ??= {};
  if (Object.hasOwn(next.target_admission_witnesses, viewKey)) fail("TARGET_ALREADY_WITNESSED");
  next.target_admission_witnesses[viewKey] = {
    version: 1, evidence_kind: "operator_native_posthistory_empty_view",
    view_id: viewKey, target_created_time: witness.created_time,
    native_request_ids: [witness.native_request_a, witness.native_request_b],
    native_read_times: [witness.read_time_a, witness.read_time_b],
    original_ledger_sha256: originalSha,
    legacy_history_digest: historyDigest,
    legacy_last_updated: new Date(maxAttempt).toISOString(),
  };
  if (JSON.stringify(next.entries) !== JSON.stringify(ledger.entries) ||
      JSON.stringify(next.target_claims) !== JSON.stringify(ledger.target_claims)) {
    fail("HISTORICAL_EVIDENCE_OR_CLAIM_MUTATED");
  }
  return { next, summary: { legacy: legacy.length, originalSha,
    historyDigest, viewId: witness.view_id, newestLegacy: new Date(maxAttempt).toISOString() } };
}
async function serviceStopped() {
  return new Promise((resolvePromise, reject) => {
    const sock = net.connect({ host: "127.0.0.1", port: 3021 });
    sock.once("connect", () => { sock.destroy(); reject(new Error("NOTIONNOW_STILL_LISTENING")); });
    sock.once("error", (error) => { sock.destroy();
      error.code === "ECONNREFUSED" ? resolvePromise() : reject(error); });
    sock.setTimeout(1500, () => { sock.destroy(); reject(new Error("LISTENER_CHECK_UNCERTAIN")); });
  });
}
async function syncDir(path) {
  try { const handle = await fs.open(path, "r"); await handle.sync(); await handle.close(); }
  catch { /* Windows directory handles may not support fsync; file fsync is mandatory. */ }
}
async function writeExclusive(path, bytes) {
  const file = await fs.open(path, "wx", 0o600);
  try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
}
async function run() {
  const args = process.argv.slice(2);
  const get = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const ledgerPath = get("--ledger"), proofPath = get("--witness"), pin = get("--sha256");
  if (!ledgerPath || !proofPath || !/^[a-f0-9]{64}$/i.test(pin || "")) fail("USAGE_LEDGER_WITNESS_SHA256_REQUIRED");
  if (basename(ledgerPath) !== "notion-idempotency-ledger.json") fail("UNEXPECTED_LEDGER_PATH");
  const witness = JSON.parse(await fs.readFile(resolve(proofPath), "utf8"));
  let original = await fs.readFile(resolve(ledgerPath));
  if (digest(original) !== pin.toLowerCase()) fail("LEDGER_SHA_CHANGED");
  let { next, summary } = planReconciliation(JSON.parse(original), witness, pin.toLowerCase());
  if (!args.includes("--apply")) {
    process.stdout.write(JSON.stringify({ dry_run: true, ...summary }) + "\n");
    return;
  }
  if (!get("--backup-dir")) fail("BACKUP_DIRECTORY_REQUIRED");
  await serviceStopped();
  const lockPath = resolve(ledgerPath) + ".lock";
  const lock = await fs.open(lockPath, "wx", 0o600);
  let temp;
  try {
    const reread = await fs.readFile(resolve(ledgerPath));
    if (digest(reread) !== pin.toLowerCase()) fail("LEDGER_CHANGED_DURING_LOCK");
    ({ next, summary } = planReconciliation(JSON.parse(reread), witness, pin.toLowerCase()));
    const archive = resolve(get("--backup-dir"));
    await fs.mkdir(archive, { recursive: true });
    const backup = join(archive, "notion-idempotency-ledger-before-" + pin.slice(0, 16) + ".json");
    await writeExclusive(backup, reread);
    if (digest(await fs.readFile(backup)) !== pin.toLowerCase()) fail("BACKUP_VERIFICATION_FAILED");
    const updated = Buffer.from(JSON.stringify(next, null, 2) + "\n", "utf8");
    temp = resolve(dirname(ledgerPath), "." + basename(ledgerPath) + "." + process.pid + ".tmp");
    await writeExclusive(temp, updated);
    if (digest(await fs.readFile(temp)) !== digest(updated)) fail("STAGED_LEDGER_CORRUPT");
    await fs.rename(temp, resolve(ledgerPath));
    temp = undefined;
    await syncDir(dirname(resolve(ledgerPath)));
    if (digest(await fs.readFile(resolve(ledgerPath))) !== digest(updated)) fail("WRITE_READBACK_FAILED");
    process.stdout.write(JSON.stringify({ applied: true, backup, outputSha: digest(updated), ...summary }) + "\n");
  } finally {
    if (temp) await fs.rm(temp, { force: true });
    await lock.close();
    await fs.rm(lockPath);
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  run().catch((error) => {
    process.stderr.write("HOLD: " + (error?.message || String(error)) + "\n");
    process.exitCode = 1;
  });
}
