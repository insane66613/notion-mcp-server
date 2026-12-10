// @ts-nocheck
// Incumbent NotionAwkoy 93204d5 production safety overlay; body intentionally preserved.
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { promises as fs, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";
import { acquireWindowsLedgerMutex } from "./windows-mutex.js";
import { currentAdmission, assertAdmissionActive, awaitAdmission, markAdmissionCommitStage,
    ADMISSION_HARD_CEILING_MS, ADMISSION_COMMIT_RESERVE_MS } from "./admission-deadline.js";

const LEDGER_VERSION = 1;
const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 2048;
const MAX_TARGET_CLAIMS = 2048; // No silent eviction of unresolved source/target ownership.
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;
const ADMISSION_MAX_LOCK_BUDGET_MS = ADMISSION_HARD_CEILING_MS;
const WRITE_RETRIES = 6;
const RETRY_BASE_MS = 40;
const ENFORCING_LAYER = "sanity-cloud-portal:notion-awkoy:dispatch-v1";
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
// Process identity supplements PID to detect a restarted process generation.
const RUNTIME_INSTANCE = randomUUID();
const BATCH_RESUME_POLICY = "notionnow-crashsafe-v1";
let mutationQueue = Promise.resolve();
const phaseContext = new AsyncLocalStorage();

function sleep(ms) {
    return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function nowIso() {
    return new Date().toISOString();
}

function positiveInteger(value, fallback) {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function statePath() {
    const configured = process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH?.trim();
    if (configured) return resolve(configured);
    return resolve(MODULE_DIR, "../../../../state/notion-idempotency-ledger.json");
}

// The authenticated immutable service manifest pins the exact executable
// wrapper, package source and package tarball. A ledger path alone does NOT
// identify the code that interprets a previous checkpoint.
function deploymentIdentity() {
    // Production ALWAYS binds to the protected package's actual immutable
    // manifest. A caller environment variable cannot override those bytes.
    try {
        const manifestPath = resolve(MODULE_DIR, "../../../../releases/active-release.json");
        const bytes = readFileSync(manifestPath);
        if (bytes.length < 32 || bytes.length > 1_000_000) return null;
        const manifest = JSON.parse(bytes.toString("utf8"));
        if (!/^[a-f0-9]{40}$/i.test(manifest?.source_sha) ||
            !/^[a-f0-9]{40}$/i.test(manifest?.package_source_sha) ||
            !/^[a-f0-9]{64}$/i.test(manifest?.package_tarball_sha256)) return null;
        return sha256(bytes);
    } catch {
        // The SHA override is ONLY for isolated test processes without a
        // protected runtime manifest. Never accept it for production.
        if (process.env.NODE_ENV !== "test") return null;
        const supplied = process.env.NOTIONNOW_RESUME_DEPLOYMENT_SHA256?.trim();
        return supplied && /^[a-f0-9]{64}$/i.test(supplied)
            ? supplied.toLowerCase() : null;
    }
}
function resumeScope() {
    const deployment = deploymentIdentity();
    if (!deployment) return null;
    return sha256(stableJson({
        ledger: statePath(), deployment, policy: BATCH_RESUME_POLICY,
    }));
}

function canonicalize(value) {
    if (value === null || typeof value === "boolean" || typeof value === "string") return value;
    if (typeof value === "number") {
        if (!Number.isFinite(value)) return String(value);
        return value;
    }
    if (typeof value === "bigint") return value.toString();
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.map(canonicalize);
    if (typeof value === "object") {
        const out = {};
        for (const key of Object.keys(value).sort()) {
            if (key === "idempotency_key" || key === "resume_pending") continue;
            const member = value[key];
            if (member === undefined || typeof member === "function" || typeof member === "symbol") continue;
            out[key] = canonicalize(member);
        }
        return out;
    }
    return String(value);
}

function stableJson(value) {
    return JSON.stringify(canonicalize(value));
}

function sha256(value) {
    return createHash("sha256").update(value).digest("hex");
}

function requestFingerprint(operation, payload) {
    return `sha256:${sha256(stableJson({ operation, payload }))}`;
}

function collectTargets(value, out = []) {
    if (Array.isArray(value)) {
        for (const member of value) collectTargets(member, out);
        return out;
    }
    if (value === null || typeof value !== "object") return out;
    for (const [key, member] of Object.entries(value)) {
        if (key === "idempotency_key" || key === "resume_pending") continue;
        if (/^(id|page_id|block_id|database_id|data_source_id|parent_id|target_id)$/i.test(key)) {
            out.push([key, canonicalize(member)]);
        }
        collectTargets(member, out);
    }
    return out;
}

function targetFingerprint(operation, payload) {
    const targets = collectTargets(payload);
    return `sha256:${sha256(stableJson({ operation, targets }))}`;
}

// One target admission index INSIDE the incumbent protected ledger, guarded
// by the same process queue, file lock and atomic fsync/rename. Not a second
// lease/receipt store. No caller-controlled account ID can weaken this fence.
const TARGETED_OPERATIONS = new Set([
    "render_visual_component", "apply_dashboard_manifest",
    "reconcile_dashboard", "create_view", "ensure_dashboard_widget",
]);
function normalizedTargetId(value, kind = "object") {
    if (typeof value !== "string" || !value.trim()) return null;
    const raw = value.trim();
    const compact = raw.toLowerCase().replace(/-/g, "");
    if (/^[0-9a-f]{32}$/.test(compact)) return compact;
    // Match schema/id.ts Notion links before reserving a durable claim.
    // The dispatcher reserves before the Zod preprocessor runs; otherwise a
    // UUID and its Share-link form could evade the same-target conflict.
    if (/^(?:https?|notion):\/\//i.test(raw)) {
        let url;
        try { url = new URL(raw); } catch { return null; }
        const last = (value) => {
            const runs = value.match(/[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi);
            return runs ? runs[runs.length - 1].toLowerCase().replace(/-/g, "") : null;
        };
        if (kind === "block") {
            const fragment = last(url.hash);
            if (fragment) return fragment;
        }
        if (kind === "view") {
            const selected = url.searchParams.get("v");
            if (selected && /^[0-9a-f]{32}$/.test(selected.replace(/-/g, ""))) {
                return selected.toLowerCase().replace(/-/g, "");
            }
        }
        return last(url.pathname);
    }
    // Notion UUIDs and Share links are canonicalized above. Logical
    // dashboard/component IDs are case-sensitive; do not strip punctuation.
    // Invalid names must be rejected before allocating a durable target claim.
    if (kind !== "object") return null;
    const logical = raw.normalize("NFKC");
    return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(logical) ? logical : null;
}
function targetedMutationScopes(operation, payload) {
    if (!TARGETED_OPERATIONS.has(operation)) return [];
    const items = Array.isArray(payload?.items) ? payload.items : [payload];
    const found = new Set();
    const add = (...parts) => {
        if (!parts.every((p) => typeof p === "string" && p.length > 0)) {
            throw Object.assign(new Error("Protected mutation target identity is invalid."), {
                code: "target_claim_invalid",
            });
        }
        found.add(`sha256:${sha256(stableJson(parts))}`);
    };
    for (const item of items) {
        if (!item || typeof item !== "object" || Array.isArray(item) || item.dry_run === true) continue;
        if (operation === "render_visual_component") {
            const page = normalizedTargetId(item.attach_to_page_id, "block");
            const component = item.props?.component_id ?? `visual-${item.component_type ?? ""}`;
            if (page) add("visual-component", page, normalizedTargetId(component));
        } else if (operation === "apply_dashboard_manifest" || operation === "reconcile_dashboard") {
            const m = item.manifest;
            const page = normalizedTargetId(m?.target_page_id, "block");
            if (!page) continue;
            add("dashboard", page, normalizedTargetId(m.dashboard_id));
            for (const v of Array.isArray(m.visuals) ? m.visuals : []) {
                add("visual-component", page, normalizedTargetId(v?.component_id));
            }
        } else if (typeof item.view_id === "string" && item.view_id.trim()) {
            // Reserve a logical widget name, not the entire Dashboard. Two
            // different widgets on one Dashboard must remain independently
            // creatable; same-name cross-operation writes must be fenced.
            const view = normalizedTargetId(item.view_id, "view");
            const name = typeof item.name === "string"
                ? item.name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase() : null;
            if (!name || name.length > 256 || /\p{C}/u.test(name)) {
                throw Object.assign(new Error("Protected Dashboard widget name is invalid."), {
                    code: "target_claim_invalid",
                });
            }
            add("dashboard-widget", view, name);
        }
    }
    return [...found].sort();
}

// The single approved QA target is pinned in reviewed source. Broadening this
// exception requires a separately reviewed and released exact target decision.
const AUTHORIZED_POSTLEGACY_QA_VIEW = "431e8db4692681d2a2d5000c9fe2091a";
// The service itself authenticates two native provider reads inside the
// incumbent lock. No caller-supplied witness, ledger migration, or new lease.
function unattributedTargetHistory(ledger) {
    return Object.entries(ledger.entries).filter(([, e]) =>
        TARGETED_OPERATIONS.has(e.operation) && e.downstream_write_attempted &&
        !Array.isArray(e.target_claim_scopes));
}
function nativeViewMatches(record, view, newerThan) {
    if (!record || record.type !== "dashboard" ||
        normalizedTargetId(record.id, "view") !== view ||
        record.parent?.type !== "database_id" ||
        !/^[a-f0-9]{32}$/.test(normalizedTargetId(record.parent.database_id, "block") ?? "") ||
        record.configuration?.type !== "dashboard" ||
        !Array.isArray(record.configuration.rows) || record.configuration.rows.length !== 0) return false;
    const created = Date.parse(record.created_time);
    return Number.isFinite(created) && created > newerThan + 86400000 &&
        created <= Date.now() + 60000;
}
export async function nativePosthistoryViewAdmission(ledger, operation, payload, retrieve, history = unattributedTargetHistory(ledger)) {
    if (operation !== "ensure_dashboard_widget" || !history.length ||
        !validProtectedHistory(ledger.entries) || history.some(([, e]) => e.state !== "completed" ||
            typeof e.operation_result_ok !== "boolean" ||
            !Number.isFinite(Date.parse(e.updated_at)))) return false;
    const newest = Math.max(...history.map(([, e]) => Date.parse(e.updated_at)));
    const items = Array.isArray(payload?.items) ? payload.items : [payload];
    if (!items.length || items.length > 20) return false;
    const views = new Set();
    for (const item of items) {
        const view = normalizedTargetId(item?.view_id, "view");
        if (!view || view !== AUTHORIZED_POSTLEGACY_QA_VIEW.replace(/-/g, "")) return false;
        views.add(view);
    }
    // One target view per admission prevents unbounded network time under
    // the incumbent process+file lock (staleness threshold: 30 seconds).
    if (views.size !== 1) return false;
    for (const view of views) {
        try {
            const first = await retrieve(view);
            const second = await retrieve(view);
            if (!nativeViewMatches(first, view, newest) ||
                !nativeViewMatches(second, view, newest) ||
                first.created_time !== second.created_time ||
                first.last_edited_time !== second.last_edited_time ||
                first.parent.database_id !== second.parent.database_id) return false;
        } catch { return false; }
    }
    return true;
}
async function nativeReadNewView(ledger, operation, payload, history, admissionDeadlineAt) {
    if (operation !== "ensure_dashboard_widget") return false;
    // One deadline covers import, provider selection, both GETs, and the
    // final account check. Abort flows through SDK pacing and the HTTP fetch.
    const remaining = Math.min(7000, admissionDeadlineAt - Date.now() - ADMISSION_COMMIT_RESERVE_MS);
    if (!Number.isFinite(remaining) || remaining <= 0) return false;
    const controller = new AbortController();
    let timer;
    let abortListener;
    const timedOut = new Promise((resolveTimeout) => {
        abortListener = () => resolveTimeout(false);
        controller.signal.addEventListener("abort", abortListener, { once: true });
    });
    timer = setTimeout(() => controller.abort(new Error("native_proof_deadline")), remaining);
    try {
        const [{ getClientForToken, withNativeProofSignal, currentPinnedNotionToken }, { authProvider }] = await Promise.all([
            import("../services/notion.js"), import("../services/auth.js"),
        ]);
        if (controller.signal.aborted) return false;
        const work = withNativeProofSignal(controller.signal, async () => {
            const token = await currentPinnedNotionToken();
            if (controller.signal.aborted) return false;
            // getClientForToken is synchronous and binds both reads to the
            // original credential. The old getClient() re-read a second token.
            const client = getClientForToken(token);
            const proof = await nativePosthistoryViewAdmission(ledger, operation, payload,
                (id) => client.views.retrieve({ view_id: id }), history);
            if (!proof || controller.signal.aborted) return false;
            const confirmed = await authProvider.getToken();
            return !controller.signal.aborted && confirmed === token;
        });
        return await Promise.race([work, timedOut]);
    } catch { return false; }
    finally {
        controller.abort(new Error("native_proof_complete"));
        if (timer) clearTimeout(timer);
        if (abortListener) controller.signal.removeEventListener("abort", abortListener);
    }
}

function newLedger() {
    return {
        version: LEDGER_VERSION,
        hash_salt: randomBytes(32).toString("hex"),
        created_at: nowIso(),
        updated_at: nowIso(),
        entries: {},
        target_claims: {},
    };
}

// Legacy target history is a safety barrier, not disposable cache. Reject
// malformed candidate entries BEFORE pruning or scope admission.
function validProtectedHistory(entries) {
    for (const [key, entry] of Object.entries(entries)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
        const candidate = TARGETED_OPERATIONS.has(entry.operation) ||
            (entry.downstream_write_attempted === true &&
                (typeof entry.operation !== "string" || !entry.operation));
        if (!candidate) continue;
        if (!/^[a-f0-9]{64}$/i.test(key) ||
            typeof entry.operation !== "string" ||
            typeof entry.downstream_write_attempted !== "boolean" ||
            !["completed", "pending", "indeterminate", "failed"].includes(entry.state) ||
            !Number.isFinite(Date.parse(entry.updated_at)) ||
            (entry.state === "completed" && typeof entry.operation_result_ok !== "boolean") ||
            (entry.operation === "ensure_dashboard_widget" &&
                Array.isArray(entry.target_claim_scopes) && entry.target_claim_scopes.length > 0 &&
                !/^[a-f0-9]{64}$/.test(entry.credential_binding_hash ?? "")) ||
            (entry.target_claim_scopes !== undefined &&
                (!Array.isArray(entry.target_claim_scopes) ||
                 !entry.target_claim_scopes.every((s) => /^sha256:[a-f0-9]{64}$/.test(s))))) return false;
    }
    return true;
}

function validateLedger(value) {
    return Boolean(
        value &&
        typeof value === "object" &&
        value.version === LEDGER_VERSION &&
        typeof value.hash_salt === "string" &&
        value.hash_salt.length >= 32 &&
        value.entries &&
        typeof value.entries === "object" &&
        !Array.isArray(value.entries) &&
        validProtectedHistory(value.entries) &&
        (value.target_claims === undefined ||
            (value.target_claims && typeof value.target_claims === "object" &&
             !Array.isArray(value.target_claims) &&
             Object.entries(value.target_claims).every(([scope, owner]) =>
                 /^sha256:[a-f0-9]{64}$/i.test(scope) &&
                 typeof owner === "string" && /^[a-f0-9]{64}$/i.test(owner)))) &&
        value.target_admission_witnesses === undefined,
    );
}

function keyHash(rawKey, salt) {
    return createHmac("sha256", salt).update(rawKey).digest("hex");
}

function publicKeyHash(fullHash) {
    return `hmac-sha256:${fullHash.slice(0, 24)}`;
}

async function readJsonCandidate(path) {
    try {
        const [text, stat] = await Promise.all([fs.readFile(path, "utf8"), fs.stat(path)]);
        const value = JSON.parse(text);
        if (!validateLedger(value)) return null;
        return { path, value, mtimeMs: stat.mtimeMs };
    }
    catch (error) {
        if (error?.code === "ENOENT") return null;
        return null;
    }
}

function assertAdmissionDeadline(deadlineAt, reserveMs = 0) {
    assertAdmissionActive(deadlineAt, reserveMs);
}

async function atomicWriteJson(path, value, options = {}) {
    assertAdmissionDeadline(options.deadlineAt);
    const rename = options.rename ?? fs.rename.bind(fs);
    const delay = options.sleep ?? sleep;
    await fs.mkdir(dirname(path), { recursive: true });
    assertAdmissionDeadline(options.deadlineAt);
    const tempPath = `${path}.tmp-${process.pid}-${Date.now()}-${randomUUID()}`;
    const serialized = `${JSON.stringify(value, null, 2)}\n`;
    const expectedSha = sha256(serialized);
    // Capture the exact pre-rename generation for a fail-closed comparison.
    // Do not infer a successful replacement solely from an OS error code.
    let priorSha = null;
    if (options.deadlineAt) {
        try { priorSha = sha256(await fs.readFile(path)); }
        catch (error) { if (error?.code !== "ENOENT") throw error; }
        assertAdmissionDeadline(options.deadlineAt);
    }
    const handle = await fs.open(tempPath, "wx");
    try {
        await handle.writeFile(serialized, "utf8");
        await handle.sync();
    }
    finally {
        await handle.close();
    }
    assertAdmissionDeadline(options.deadlineAt);
    let lastError;
    let confirmedAbsent = false;
    for (let attempt = 0; attempt < WRITE_RETRIES; attempt++) {
        assertAdmissionDeadline(options.deadlineAt);
        try {
            // Rename is the durable admission's linearization point. Never
            // claim "not admitted" merely because the clock elapsed AFTER it.
            markAdmissionCommitStage("rename_inflight");
            await rename(tempPath, path);
            markAdmissionCommitStage("committed");
            return;
        } catch (error) {
            lastError = error;
            let observedSha = null, observedMissing = false;
            try { observedSha = sha256(await fs.readFile(path)); }
            catch (readError) { observedMissing = readError?.code === "ENOENT"; }
            if (observedSha === expectedSha) {
                // An OS error after a successful replacement is still a
                // committed reservation, verified by exact canonical bytes.
                markAdmissionCommitStage("committed");
                return;
            }
            confirmedAbsent = (priorSha !== null && observedSha === priorSha) ||
                (priorSha === null && observedMissing);
            if (!confirmedAbsent) {
                // An unproven canonical generation is an unknown commit, even
                // for a Windows error traditionally considered retryable.
                // NEVER replay a rename after an ambiguous provider/OS effect.
                markAdmissionCommitStage("outcome_unknown");
                break;
            }
            // Exact canonical readback proves the target was not replaced.
            // Retry is permissible only before a new, proven commit attempt.
            markAdmissionCommitStage("not_started");
            if (!["EPERM", "EACCES", "EBUSY", "EEXIST"].includes(error?.code) ||
                attempt === WRITE_RETRIES - 1) break;
            await delay(RETRY_BASE_MS * (attempt + 1));
        }
    }
    throw Object.assign(new Error(confirmedAbsent
        ? "Protected ledger replacement was rejected; canonical generation is unchanged."
        : "Protected ledger replacement outcome is uncertain; reconcile canonical bytes."), {
        code: confirmedAbsent ? "idempotency_persistence_failed" : "idempotency_commit_outcome_unknown",
        temp_path: tempPath,
        cause: lastError,
    });
}

function isProcessAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (pid === process.pid) return true;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return error?.code === "EPERM";
    }
}

async function acquireFileLock(path, admissionDeadlineAt = 0) {
    // On Windows, bind exclusion to a kernel mutex rather than a mutable
    // pathname. This removes the stale-cleanup and predecessor-unlink races.
    if (process.platform === "win32") {
        return acquireWindowsLedgerMutex(path, admissionDeadlineAt);
    }
    const lockPath = `${path}.lock`;
    await fs.mkdir(dirname(path), { recursive: true });
    assertAdmissionDeadline(admissionDeadlineAt);
    const deadline = Math.min(Date.now() + LOCK_WAIT_MS, admissionDeadlineAt || Infinity);
    while (Date.now() < deadline) {
        assertAdmissionDeadline(admissionDeadlineAt);
        let handle;
        try { handle = await fs.open(lockPath, "wx"); }
        catch (error) {
            if (error?.code !== "EEXIST") throw error;
            try {
                const [stat, rawLock] = await Promise.all([fs.stat(lockPath), fs.readFile(lockPath, "utf8")]);
                assertAdmissionDeadline(admissionDeadlineAt);
                let ownerPid = null;
                try { ownerPid = JSON.parse(rawLock)?.pid ?? null; } catch {}
                const stale = Date.now() - stat.mtimeMs > LOCK_STALE_MS;
                const ownerKnown = Number.isInteger(ownerPid) && ownerPid > 0;
                const ownerAlive = ownerKnown && isProcessAlive(ownerPid);
                if ((ownerKnown && !ownerAlive) || (!ownerKnown && stale)) {
                    await fs.unlink(lockPath);
                    continue;
                }
            } catch (statError) {
                if (statError?.code !== "ENOENT") throw statError;
            }
            await awaitAdmission(sleep(Math.min(RETRY_BASE_MS, Math.max(1, deadline - Date.now()))));
            continue;
        }
        // Release ONLY the lock generation we acquired. Closing a stale
        // handle then blindly unlinking the pathname can delete a successor
        // lock after a pathname replacement or a concurrent recovery.
        const nonce = randomUUID();
        let ownedStat;
        let wrote = false;
        const releaseOwned = async () => {
            try { await handle.close(); } catch {}
            if (!ownedStat) return;
            try {
                const current = await fs.lstat(lockPath);
                if (current.dev !== ownedStat.dev || current.ino !== ownedStat.ino ||
                    !current.isFile()) return;
                const raw = await fs.readFile(lockPath, "utf8");
                let observed;
                try { observed = JSON.parse(raw); } catch {}
                if ((wrote && observed?.nonce === nonce) ||
                    (!wrote && raw === "")) await fs.unlink(lockPath);
            } catch {
                // Missing/replaced/unreadable locks never authorize unlink.
            }
        };
        try {
            ownedStat = await handle.stat();
            assertAdmissionDeadline(admissionDeadlineAt);
            await handle.writeFile(JSON.stringify({
                pid: process.pid, nonce, created_at: nowIso(),
            }), "utf8");
            wrote = true;
            assertAdmissionDeadline(admissionDeadlineAt);
            return releaseOwned;
        } catch (error) {
            await releaseOwned();
            throw error;
        }
    }
    assertAdmissionDeadline(admissionDeadlineAt);
    throw Object.assign(new Error("Timed out waiting for the idempotency ledger lock."), {
        code: "idempotency_lock_timeout",
    });
}

async function loadLedgerUnlocked(path, allowTempRecovery = true) {
    let canonicalExists = true;
    try { await fs.access(path); } catch { canonicalExists = false; }
    const canonical = await readJsonCandidate(path);
    // A present malformed canonical file may contain newer protected claims
    // than any crash-temp. Never silently roll it back to an older candidate.
    if (canonicalExists && !canonical) {
        throw Object.assign(new Error("Canonical idempotency ledger requires owner reconciliation."), {
            code: "idempotency_state_corrupt",
        });
    }
    const directory = dirname(path);
    const prefix = `${basename(path)}.tmp-`;
    let names = [];
    try { names = await fs.readdir(directory); } catch (error) {
        if (error?.code !== "ENOENT") throw error;
    }
    const tempCandidates = (await Promise.all(
        names.filter((name) => name.startsWith(prefix)).map((name) => readJsonCandidate(resolve(directory, name))),
    )).filter(Boolean);
    // An existing validated canonical generation is authoritative regardless
    // of an orphaned temp file with a newer timestamp.
    const candidates = canonical ? [canonical] :
        tempCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (candidates.length === 0) {
        if (canonicalExists) {
            throw Object.assign(new Error("The idempotency ledger exists but no valid canonical or recovery file could be parsed."), {
                code: "idempotency_state_corrupt",
            });
        }
        return newLedger();
    }
    const selected = candidates[0];
    if (selected.path !== path) {
        if (!allowTempRecovery) {
            throw Object.assign(new Error("A protected admission cannot self-promote an orphaned recovery file."), {
                code: "idempotency_recovery_required",
            });
        }
        await atomicWriteJson(path, selected.value);
    }
    // Preserve orphaned temp candidates as recovery evidence; never erase
    // them merely because a newer validated canonical snapshot exists.
    return selected.value;
}

function pruneLedger(ledger) {
    const ttlMs = positiveInteger(process.env.NOTION_MCP_IDEMPOTENCY_TTL_MS, DEFAULT_TTL_MS);
    const maxEntries = positiveInteger(process.env.NOTION_MCP_IDEMPOTENCY_MAX_ENTRIES, DEFAULT_MAX_ENTRIES);
    // A target claim must never outlive the only entry that explains its
    // original provider attempt. Keep the evidence until owner-led native
    // reconciliation; no TTL/size eviction of claimed history is safe.
    const claimedOwners = new Set(Object.values(ledger.target_claims ?? {}));
    // Historical unattributed writes remain evidence for unrelated targets.
    // Evicting them would silently remove the very guard the witness narrows.
    for (const [hash] of unattributedTargetHistory(ledger)) claimedOwners.add(hash);
    const cutoff = Date.now() - ttlMs;
    for (const [hash, entry] of Object.entries(ledger.entries)) {
        if (entry.state !== "completed" || claimedOwners.has(hash)) continue;
        const completedMs = Date.parse(entry.completed_at ?? entry.updated_at ?? "");
        if (Number.isFinite(completedMs) && completedMs < cutoff) delete ledger.entries[hash];
    }
    const completed = Object.entries(ledger.entries)
        .filter(([hash, entry]) => entry.state === "completed" && !claimedOwners.has(hash))
        .sort(([, left], [, right]) => Date.parse(left.updated_at) - Date.parse(right.updated_at));
    while (Object.keys(ledger.entries).length > maxEntries && completed.length > 0) {
        const [hash] = completed.shift();
        delete ledger.entries[hash];
    }
}

async function withLedgerMutation(mutator, admissionDeadlineAt = 0) {
    const run = mutationQueue.then(async () => {
        // A previously timed-out waiter may remain queued in the process.
        // It must never acquire a lock or write after its caller has expired.
        assertAdmissionDeadline(admissionDeadlineAt);
        const path = statePath();
        const release = await acquireFileLock(path, admissionDeadlineAt);
        try {
            assertAdmissionDeadline(admissionDeadlineAt, ADMISSION_COMMIT_RESERVE_MS);
            const ledger = await loadLedgerUnlocked(path, !admissionDeadlineAt);
            assertAdmissionDeadline(admissionDeadlineAt, ADMISSION_COMMIT_RESERVE_MS);
            normalizeLedgerPrivacy(ledger);
            pruneLedger(ledger);
            assertAdmissionDeadline(admissionDeadlineAt, ADMISSION_COMMIT_RESERVE_MS);
            const result = await mutator(ledger);
            assertAdmissionDeadline(admissionDeadlineAt, ADMISSION_COMMIT_RESERVE_MS);
            ledger.updated_at = nowIso();
            await atomicWriteJson(path, ledger, { deadlineAt: admissionDeadlineAt });
            return result;
        }
        finally {
            await release();
        }
    });
    mutationQueue = run.catch(() => undefined);
    return admissionDeadlineAt ? awaitAdmission(run) : run;
}

const SENSITIVE_KEY = /(token|secret|authorization|cookie|password|credential|signed|content|markdown|rich_text|plain_text|caption|title|name|url|href)/i;
const SAFE_LITERAL_STRING_KEY = /^(code|type|object|status|state|decision|operation)$/i;
const SAFE_IDENTIFIER_KEY = /^(id|ids|page_id|block_id|database_id|data_source_id|receipt_id|replay_of)$/i;
const SAFE_IDENTIFIER_VALUE = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function isSafeIdentifier(value) {
    return typeof value === "string" && SAFE_IDENTIFIER_VALUE.test(value);
}

function sanitizeResult(value, key = "") {
    if (value === null || typeof value === "boolean" || typeof value === "number") return value;
    if (typeof value === "string") {
        if (SENSITIVE_KEY.test(key)) return "[redacted]";
        if (SAFE_LITERAL_STRING_KEY.test(key) || (SAFE_IDENTIFIER_KEY.test(key) && isSafeIdentifier(value))) return value;
        return "[redacted]";
    }
    if (Array.isArray(value)) return value.slice(0, 200).map((member) => sanitizeResult(member, key));
    if (typeof value === "object") {
        const out = {};
        for (const [memberKey, member] of Object.entries(value)) {
            if (SENSITIVE_KEY.test(memberKey)) {
                out[memberKey] = "[redacted]";
                continue;
            }
            out[memberKey] = sanitizeResult(member, memberKey);
        }
        return out;
    }
    return "[redacted]";
}

function collectEffectIdentifiers(value, out = new Set()) {
    if (Array.isArray(value)) {
        for (const member of value) collectEffectIdentifiers(member, out);
        return out;
    }
    if (value === null || typeof value !== "object") return out;
    for (const [key, member] of Object.entries(value)) {
        if (/^(id|ids|page_id|block_id|database_id|data_source_id)$/i.test(key)) {
            const values = Array.isArray(member) ? member : [member];
            for (const candidate of values) {
                if (isSafeIdentifier(candidate)) out.add(candidate);
            }
        }
        collectEffectIdentifiers(member, out);
    }
    return out;
}

function normalizeLedgerPrivacy(ledger) {
    for (const entry of Object.values(ledger.entries ?? {})) {
        if (Object.prototype.hasOwnProperty.call(entry, "stored_result")) {
            entry.stored_result = sanitizeResult(entry.stored_result);
        }
        entry.effect_identifiers = Array.isArray(entry.effect_identifiers)
            ? entry.effect_identifiers.filter(isSafeIdentifier).slice(0, 100)
            : [];
    }
}

function receiptFrom(entry, attempt) {
    const isOriginAttempt = entry.attempts[0]?.receipt_id === attempt.receipt_id;
    const currentAttemptWriteCount = Number.isInteger(attempt.downstream_write_count)
        ? attempt.downstream_write_count
        : (isOriginAttempt ? entry.downstream_write_count : 0);
    const currentAttemptWriteAttempted = typeof attempt.downstream_write_attempted === "boolean"
        ? attempt.downstream_write_attempted
        : (isOriginAttempt ? entry.downstream_write_attempted : false);
    const safeEffectIdentifiers = Array.isArray(entry.effect_identifiers)
        ? entry.effect_identifiers.filter(isSafeIdentifier).slice(0, 100)
        : [];
    return {
        receipt_id: attempt.receipt_id,
        operation: entry.operation,
        key_hash: publicKeyHash(entry.key_hash),
        request_fingerprint: entry.request_fingerprint,
        target_fingerprint: entry.target_fingerprint,
        decision: attempt.decision,
        enforcing_layer: ENFORCING_LAYER,
        submitted_attempt_count: entry.submitted_attempt_count,
        downstream_write_attempted: entry.downstream_write_attempted,
        downstream_write_count: entry.downstream_write_count,
        current_attempt_downstream_write_attempted: currentAttemptWriteAttempted,
        current_attempt_downstream_write_count: currentAttemptWriteCount,
        cumulative_downstream_write_attempted: entry.downstream_write_attempted,
        cumulative_downstream_write_count: entry.downstream_write_count,
        effect_identifiers: safeEffectIdentifiers,
        replay_of: attempt.replay_of ?? null,
        created_at: attempt.created_at,
        updated_at: entry.updated_at,
        durable: true,
        operation_result_ok: entry.operation_result_ok ?? null,
        verification_limitations: [
            "downstream_write_count is retained for compatibility and represents cumulative key-history handler invocations, not the current attempt",
            "current_attempt_downstream_write_count identifies handler invocations attributable to this receipt attempt",
            "cumulative_downstream_write_count counts operation-handler invocations, including retries; it does not prove Notion server commit count",
            "durable replay returns a sanitized stored result and may omit content-bearing fields",
            "cross-process coordination uses a local lock file and does not coordinate separate hosts",
            "completed entries may expire or be evicted under configured retention limits; key protection is not indefinite",
            "downstream_write_count includes handler retries and rollback attempts and may conservatively overcount a crash between ledger reservation and invocation",
            "explicit recovery is scoped to the same protected ledger path and verified immutable release manifest; an unpinned or migrated ledger does not authorize replay",
        ],
    };
}

function appendAttempt(entry, decision, replayOf = null) {
    const attempt = {
        receipt_id: randomUUID(),
        decision,
        replay_of: replayOf,
        downstream_write_attempted: false,
        downstream_write_count: 0,
        created_at: nowIso(),
    };
    entry.attempts.push(attempt);
    entry.submitted_attempt_count += 1;
    entry.updated_at = nowIso();
    return attempt;
}

export async function beginIdempotentRequest(operation, payload, rawKey) {
    const configured = positiveInteger(process.env.NOTION_MCP_ADMISSION_LOCK_BUDGET_MS,
        ADMISSION_MAX_LOCK_BUDGET_MS);
    const admissionDeadlineAt = currentAdmission()?.deadlineAt ??
        Date.now() + Math.min(ADMISSION_MAX_LOCK_BUDGET_MS, configured);
    // Read the invoking request's pinned credential OUTSIDE the global ledger
    // lock. Only its keyed HMAC enters durable storage, never the bearer.
    let credentialToken = null;
    if (operation === "ensure_dashboard_widget") {
        const { currentPinnedNotionToken } = await import("../services/notion.js");
        credentialToken = await awaitAdmission(currentPinnedNotionToken());
        assertAdmissionDeadline(admissionDeadlineAt);
        if (typeof credentialToken !== "string" || !credentialToken) {
            throw Object.assign(new Error("Protected Dashboard account identity is unavailable."), {
                code: "credential_scope_unavailable",
            });
        }
    }
    if (typeof rawKey !== "string" || rawKey.trim() === "") {
        throw Object.assign(new Error("idempotency_key must be a non-empty string."), { code: "invalid_idempotency_key" });
    }
    return withLedgerMutation(async (ledger) => {
        const fullKeyHash = keyHash(rawKey, ledger.hash_salt);
        const credentialHash = credentialToken === null ? null :
            createHmac("sha256", ledger.hash_salt).update("notion-dashboard-account-v1:")
                .update(credentialToken).digest("hex");
        const fingerprint = requestFingerprint(operation, payload);
        const target = targetFingerprint(operation, payload);
        let entry = ledger.entries[fullKeyHash];
        if (entry?.operation === "ensure_dashboard_widget" &&
            (!credentialHash || entry.credential_binding_hash !== credentialHash)) {
            return { action: "rejected", error: {
                code: "credential_scope_mismatch",
                message: "This protected idempotency key belongs to a different or unverified Notion account.",
                fix: "Reconcile in the original verified account; never resume or deduplicate across account boundaries.",
            }, receipt: ephemeralIndeterminateReceipt(operation, payload,
                "credential_scope_mismatch", { key_hash: fullKeyHash }) };
        }
        if (!entry && payload?.resume_pending === true) {
            // A recovery marker cannot authorize the FIRST invocation of
            // an unknown key. Reject without creating a pending ledger entry.
            return {
                action: "rejected",
                receipt: ephemeralIndeterminateReceipt(operation, payload,
                    "resume_key_not_found", {
                        key_hash: fullKeyHash, request_fingerprint: fingerprint,
                    }),
                error: {
                    code: "resume_key_not_found",
                    message: "No prior durable batch exists for this recovery key.",
                    fix: "Do not use resume_pending for first submissions. Start a new request only after verifying Notion state.",
                },
            };
        }
        // Reserve all overlapping component/dashboard identities in the SAME
        // fsynced ledger transaction that admits the raw idempotency key.
        // Different keys, processes, accounts and versions cannot silently
        // publish onto an already-claimed component even after a prior success.
        // A missing/pruned owner entry or legacy unclaimed write is HOLD, never
        // evidence that a previously committed Notion effect disappeared.
        const scopes = targetedMutationScopes(operation, payload);
        if (scopes.length) {
            ledger.target_claims ??= {};
            const newClaims = scopes.filter((scope) => !ledger.target_claims[scope]);
            if (Object.keys(ledger.target_claims).length + newClaims.length > MAX_TARGET_CLAIMS) {
                return { action: "rejected",
                    receipt: { ...ephemeralIndeterminateReceipt(operation, payload,
                        "target_claim_capacity_reached"), decision: "rejected",
                        downstream_write_attempted: false, downstream_write_count: 0 },
                    error: { code: "target_claim_capacity_reached",
                        message: "The protected target registry is at its immutable safety limit.",
                        fix: "Reconcile and retire verified historical target claims under an approved owner procedure; never evict unknown writes." } };
            }
            const legacyHistory = unattributedTargetHistory(ledger);
            // Existing exact-key retries follow their recorded state. Rechecking
            // "empty view" after our own first success would break deduplication.
            const legacyBlocked = legacyHistory.length > 0 && !entry &&
                !await nativeReadNewView(ledger, operation, payload, legacyHistory, admissionDeadlineAt);
            const collision = scopes.find((scope) =>
                ledger.target_claims[scope] && ledger.target_claims[scope] !== fullKeyHash);
            const orphan = !entry && scopes.some((scope) => ledger.target_claims[scope] === fullKeyHash);
            if (legacyBlocked || collision || orphan) {
                return {
                    action: "rejected",
                    receipt: { ...ephemeralIndeterminateReceipt(operation, payload,
                        "target_reconciliation_required",
                        { key_hash: fullKeyHash, request_fingerprint: fingerprint }),
                        decision: "rejected", downstream_write_attempted: false,
                        downstream_write_count: 0 },
                    error: {
                        code: "target_reconciliation_required",
                        message: "Another durable operation or unverified legacy history already claims a target.",
                        fix: "Reconcile the exact native target and original ledger evidence; do not submit a different key to bypass a prior write.",
                    },
                };
            }
        }
        if (!entry) {
            const attempt = {
                receipt_id: randomUUID(),
                decision: "indeterminate",
                replay_of: null,
                downstream_write_attempted: false,
                downstream_write_count: 0,
                created_at: nowIso(),
            };
            entry = {
                key_hash: fullKeyHash,
                operation,
                request_fingerprint: fingerprint,
                target_fingerprint: target,
                ...(credentialHash ? { credential_binding_hash: credentialHash } : {}),
                target_claim_scopes: scopes,
                state: "pending",
                submitted_attempt_count: 1,
                downstream_write_attempted: false,
                downstream_write_count: 0,
                effect_identifiers: [],
                // Persist each attempted item separately before and after
                // the handler. Missing outcome always means uncertain.
                item_progress: {},
                item_count: Array.isArray(payload?.items) ? payload.items.length : null,
                owner_pid: process.pid,
                owner_instance: RUNTIME_INSTANCE,
                owner_epoch: 1,
                resume_policy: BATCH_RESUME_POLICY,
                resume_deployment_sha256: deploymentIdentity(),
                resume_scope: resumeScope(),
                attempts: [attempt],
                created_at: nowIso(),
                updated_at: nowIso(),
            };
            ledger.entries[fullKeyHash] = entry;
            for (const scope of scopes) ledger.target_claims[scope] = fullKeyHash;
            return {
                action: "execute",
                context: { key_hash: fullKeyHash, receipt_id: attempt.receipt_id,
                    request_fingerprint: fingerprint, credential_binding_hash: credentialHash,
                    owner_epoch: 1, phase_sequence: 0 },
                receipt: receiptFrom(entry, attempt),
            };
        }
        const firstReceiptId = entry.attempts[0]?.receipt_id ?? null;
        if (entry.operation !== operation || entry.request_fingerprint !== fingerprint || entry.target_fingerprint !== target) {
            const attempt = appendAttempt(entry, "rejected", firstReceiptId);
            return {
                action: "rejected",
                receipt: receiptFrom(entry, attempt),
                error: {
                    code: "idempotency_conflict",
                    message: "The idempotency key was already bound to a different operation, target, or payload fingerprint.",
                    fix: "Use the original payload or generate a new idempotency key.",
                },
            };
        }
        if (entry.state === "completed" && payload?.resume_pending !== true) {
            const attempt = appendAttempt(entry, "deduplicated", firstReceiptId);
            return {
                action: "deduplicated",
                receipt: receiptFrom(entry, attempt),
                stored_result: sanitizeResult(entry.stored_result),
            };
        }
        // A recovered batch may skip known-settled items, but ONLY if the old
        // owner is dead and every previously started item has a safe durable
        // checkpoint. The payload, target and operation must match the key.
        if (payload?.resume_pending === true &&
            (entry.state === "pending" || entry.state === "completed")) {
            const items = Array.isArray(payload.items) ? payload.items : [];
            const checkpoints = entry.item_progress;
            const oldGenerationGone = entry.state === "completed" ||
                (Number.isInteger(entry.owner_pid) && entry.owner_pid > 0 &&
                    entry.owner_instance && entry.owner_instance !== RUNTIME_INSTANCE &&
                    !isProcessAlive(entry.owner_pid));
            const records = checkpoints && typeof checkpoints === "object" && !Array.isArray(checkpoints)
                ? Object.entries(checkpoints) : [];
            const wellFormed = records.every(([rawIndex, progress]) => {
                const index = Number(rawIndex);
                return Number.isSafeInteger(index) && index >= 0 && index < items.length &&
                    progress?.status === "settled" && progress?.safe_for_resume === true &&
                    progress.item_sha256 === sha256(stableJson(items[index])) &&
                    progress.outcome && typeof progress.outcome.ok === "boolean" &&
                    progress.outcome.index === index;
            });
            const fullyAccounted = entry.downstream_write_count === records.length;
            const phaseRecords = Object.entries(entry.phase_progress ?? {});
            const phasesSettled = phaseRecords.every(([raw, phase]) =>
                Number.isSafeInteger(Number(raw)) && Number(raw) > 0 &&
                PROTECTED_PHASES.has(phase?.phase) && phase.status === "response_verified");
            const phaseSequence = Math.max(0, ...phaseRecords.map(([raw]) => Number(raw)));
            const legacyUnaccountedAttempt = entry.downstream_write_attempted && records.length === 0;
            const priorCompleted = entry.state === "completed";
            const partial = entry.stored_result?.manual_resume;
            const completedHasSafeSuffix = !priorCompleted ||
                (Array.isArray(partial?.not_started_indices) && partial.not_started_indices.length > 0 &&
                    Array.isArray(partial?.reconcile_before_resume_indices) &&
                    partial.reconcile_before_resume_indices.length === 0);
            // No automatic replay of a completed result, an uncertain item, a
            // legacy pre-checkpoint write, or an unowned process generation.
            if (!payload.atomic && oldGenerationGone && wellFormed && phasesSettled && !legacyUnaccountedAttempt &&
                entry.resume_policy === BATCH_RESUME_POLICY &&
                entry.resume_deployment_sha256 &&
                entry.resume_deployment_sha256 === deploymentIdentity() &&
                entry.resume_scope === resumeScope() && fullyAccounted &&
                Number.isSafeInteger(entry.owner_epoch) && entry.owner_epoch > 0 &&
                completedHasSafeSuffix) {
                const attempt = appendAttempt(entry, "resumed", firstReceiptId);
                entry.state = "pending";
                entry.owner_pid = process.pid;
                entry.owner_instance = RUNTIME_INSTANCE;
                entry.owner_epoch += 1;
                return {
                    action: "resume",
                    context: { key_hash: fullKeyHash, receipt_id: attempt.receipt_id,
                        request_fingerprint: fingerprint, credential_binding_hash: credentialHash,
                        owner_epoch: entry.owner_epoch, phase_sequence: phaseSequence },
                    resume_items: Object.fromEntries(records.map(([index, state]) =>
                        [index, state.outcome])),
                    receipt: receiptFrom(entry, attempt),
                };
            }
            const attempt = appendAttempt(entry, "indeterminate", firstReceiptId);
            return {
                action: "indeterminate", receipt: receiptFrom(entry, attempt),
                error: {
                    code: "resume_reconciliation_required",
                    message: "The previous generation may be alive or an item lacks a safe durable outcome. Automatic replay is blocked.",
                    fix: "Verify the previous owner is gone and reconcile started or uncertain items in Notion.",
                },
            };
        }
        // Observing a pending key must not poison the original generation.
        const attempt = appendAttempt(entry, "indeterminate", firstReceiptId);
        return {
            action: "indeterminate",
            receipt: receiptFrom(entry, attempt),
            error: {
                code: "idempotency_indeterminate",
                message: "A prior request with this key reached a pending or indeterminate state. Automatic replay is blocked.",
                fix: "Reconcile the authoritative Notion state, then use an explicitly authorized new key if another mutation is required.",
            },
        };
    }, admissionDeadlineAt);
}

function assertProtectedAccountBinding(entry, context) {
    if (entry?.operation === "ensure_dashboard_widget" &&
        (!/^[a-f0-9]{64}$/.test(entry.credential_binding_hash ?? "") ||
            entry.credential_binding_hash !== context?.credential_binding_hash)) {
        throw Object.assign(new Error("Protected Dashboard account binding no longer matches."), {
            code: "idempotency_account_scope_mismatch",
        });
    }
}

export async function markDownstreamAttempt(context, itemIndex: number | undefined = undefined, itemPayload: unknown = undefined) {
    return withLedgerMutation(async (ledger) => {
        const entry = ledger.entries[context.key_hash];
        if (!entry || entry.request_fingerprint !== context.request_fingerprint) {
            throw Object.assign(new Error("Idempotency context no longer matches the durable ledger."), {
                code: "idempotency_context_mismatch",
            });
        }
        assertProtectedAccountBinding(entry, context);
        if (entry.state !== "pending") {
            throw Object.assign(new Error(`Cannot invoke the downstream handler while idempotency state is ${entry.state}.`), {
                code: "idempotency_state_not_pending",
            });
        }
        const attempt = entry.attempts.find((candidate) => candidate.receipt_id === context.receipt_id);
        if (!attempt) throw Object.assign(new Error("The originating idempotency attempt is missing."), { code: "idempotency_attempt_missing" });
        if (entry.owner_instance !== RUNTIME_INSTANCE || entry.owner_pid !== process.pid ||
            entry.owner_epoch !== context.owner_epoch) {
            throw Object.assign(new Error("Durable owner generation changed."), {
                code: "idempotency_owner_changed",
            });
        }
        if (itemIndex !== undefined) {
            if (!Number.isSafeInteger(itemIndex) || itemIndex < 0) {
                throw Object.assign(new Error("Invalid durable item checkpoint."), {
                    code: "idempotency_item_index_invalid",
                });
            }
            entry.item_progress ??= {};
            if (entry.item_progress[itemIndex]) {
                throw Object.assign(new Error("Cannot re-invoke an item with a prior durable attempt."), {
                    code: "idempotency_item_already_started",
                });
            }
            entry.item_progress[itemIndex] = {
                status: "started", item_sha256: sha256(stableJson(itemPayload)),
                started_at: nowIso(),
            };
        }
        attempt.downstream_write_attempted = true;
        attempt.downstream_write_count = (attempt.downstream_write_count ?? 0) + 1;
        entry.downstream_write_attempted = true;
        entry.downstream_write_count += 1;
        entry.updated_at = nowIso();
        return entry.downstream_write_count;
    });
}

// Nested Notion upload/append phases share the incumbent fsynced ledger.
// AsyncLocalStorage supplies only the currently admitted key/generation, not a
// new coordinator or caller-controlled reservation. Every phase START is
// persisted BEFORE the provider call; a missing response is never replayable.
export function withProtectedMutationPhases(context, handler) {
    const initial = Number.isSafeInteger(context?.phase_sequence)
        ? context.phase_sequence : 0;
    return phaseContext.run({ context, sequence: initial }, handler);
}
const PROTECTED_PHASES = new Set([
    "file_upload.create", "file_upload.send", "file_upload.complete",
    "file_upload.embed_append", "dashboard.embed_update", "dashboard.widget_create",
]);
function checkedPhaseContext(entry, context) {
    assertProtectedAccountBinding(entry, context);
    if (!entry || entry.state !== "pending" ||
        entry.request_fingerprint !== context.request_fingerprint ||
        entry.owner_pid !== process.pid || entry.owner_instance !== RUNTIME_INSTANCE ||
        entry.owner_epoch !== context.owner_epoch) {
        throw Object.assign(new Error("Protected write phase lost its durable owner."), {
            code: "idempotency_phase_owner_mismatch",
        });
    }
}
export async function beginProtectedMutationPhase(phase, details = {}) {
    const active = phaseContext.getStore();
    if (!active) return null;
    if (!PROTECTED_PHASES.has(phase)) {
        throw Object.assign(new Error("Unknown protected write phase."), {
            code: "idempotency_phase_invalid",
        });
    }
    const sequence = ++active.sequence;
    if (sequence > 256) throw Object.assign(
        new Error("Protected operation exceeded durable phase budget."),
        { code: "idempotency_phase_budget" },
    );
    const safeId = typeof details.file_upload_id === "string" && isSafeIdentifier(details.file_upload_id)
        ? details.file_upload_id : null;
    const blockId = typeof details.block_id === "string" && isSafeIdentifier(details.block_id)
        ? details.block_id : null;
    const part = Number.isInteger(details.part_number) && details.part_number > 0
        ? details.part_number : null;
    await withLedgerMutation(async (ledger) => {
        const entry = ledger.entries[active.context.key_hash];
        checkedPhaseContext(entry, active.context);
        entry.phase_progress ??= {};
        if (entry.phase_progress[sequence]) {
            throw Object.assign(new Error("Protected write phase already started."), {
                code: "idempotency_phase_duplicate",
            });
        }
        entry.phase_progress[sequence] = {
            phase, status: "started",
            ...(safeId ? { file_upload_id: safeId } : {}),
            ...(blockId ? { block_id: blockId } : {}),
            ...(part ? { part_number: part } : {}),
            started_at: nowIso(),
        };
        entry.updated_at = nowIso();
    });
    return sequence;
}
// Provider acknowledgment is durable evidence, not final Dashboard verification.
// A lost SQLite ACK or native readback cannot be represented as a completed
// JSON phase. The known provider UUID must remain available for reconciliation.
export async function acknowledgeProtectedDashboardMutationPhase(sequence, providerViewId) {
    if (sequence === null) return;
    const active = phaseContext.getStore();
    if (!active || !Number.isSafeInteger(sequence) || sequence <= 0 ||
        typeof providerViewId !== "string" ||
        !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(providerViewId)) {
        throw Object.assign(new Error("Invalid Dashboard provider acknowledgment."), {
            code: "idempotency_dashboard_provider_ack_invalid",
        });
    }
    const providerId = providerViewId.replace(/-/g, "").toLowerCase();
    await withLedgerMutation(async (ledger) => {
        const entry = ledger.entries[active.context.key_hash];
        checkedPhaseContext(entry, active.context);
        const phase = entry.phase_progress?.[sequence];
        if (!phase || phase.phase !== "dashboard.widget_create" || phase.status !== "started") {
            throw Object.assign(new Error("Dashboard provider acknowledgment phase mismatch."), {
                code: "idempotency_dashboard_provider_ack_mismatch",
            });
        }
        entry.phase_progress[sequence] = {
            ...phase, status: "provider_acknowledged", block_id: providerId,
            acknowledged_at: nowIso(),
        };
        entry.updated_at = nowIso();
    });
}

export async function settleProtectedMutationPhase(sequence, details = {}) {
    if (sequence === null) return;
    const active = phaseContext.getStore();
    if (!active || !Number.isInteger(sequence) || sequence <= 0) {
        throw Object.assign(new Error("Invalid protected write phase context."), {
            code: "idempotency_phase_context_invalid",
        });
    }
    const fileId = typeof details.file_upload_id === "string" && isSafeIdentifier(details.file_upload_id)
        ? details.file_upload_id : null;
    const blockId = typeof details.block_id === "string" && isSafeIdentifier(details.block_id)
        ? details.block_id : null;
    await withLedgerMutation(async (ledger) => {
        const entry = ledger.entries[active.context.key_hash];
        checkedPhaseContext(entry, active.context);
        const progress = entry.phase_progress?.[sequence];
        const dashboard = progress?.phase === "dashboard.widget_create";
        const acknowledgedId = typeof blockId === "string"
            ? blockId.replace(/-/g, "").toLowerCase() : null;
        if (!progress ||
            (dashboard
                ? progress.status !== "provider_acknowledged" ||
                    !acknowledgedId || progress.block_id !== acknowledgedId
                : progress.status !== "started")) {
            throw Object.assign(new Error("Protected write phase is not verified or has the wrong native ID."), {
                code: "idempotency_phase_not_started",
            });
        }
        entry.phase_progress[sequence] = {
            ...progress,
            status: "response_verified",
            ...(fileId ? { file_upload_id: fileId } : {}),
            ...(blockId ? { block_id: blockId } : {}),
            settled_at: nowIso(),
        };
        entry.updated_at = nowIso();
    });
}

// Persist the observation before allowing the batch to proceed to another item.
// If this write fails, the ledger still says "started", so crash recovery HOLDS.
export async function recordItemOutcome(context, index, result) {
    return withLedgerMutation(async (ledger) => {
        const entry = ledger.entries[context.key_hash];
        const progress = entry?.item_progress?.[index];
        assertProtectedAccountBinding(entry, context);
        if (!entry || entry.request_fingerprint !== context.request_fingerprint ||
            entry.state !== "pending" || entry.owner_pid !== process.pid ||
            entry.owner_instance !== RUNTIME_INSTANCE ||
            entry.owner_epoch !== context.owner_epoch || !progress ||
            progress.status !== "started") {
            throw Object.assign(new Error("Durable item checkpoint is not pending in this owner generation."), {
                code: "idempotency_item_checkpoint_invalid",
            });
        }
        const error = result?.ok === false ? result.error : undefined;
        const safeForResume = result?.ok === true ||
            (result?.ok === false && error?.partly_applied !== true &&
                (error?.send_state === "not_sent" ||
                    (error?.send_state === "response_received" &&
                        Number.isInteger(error?.http_status) &&
                        (error.http_status < 500 || error.http_status === 529))));
        entry.item_progress[index] = {
            ...progress, status: "settled", safe_for_resume: safeForResume,
            outcome: sanitizeResult(result), settled_at: nowIso(),
        };
        entry.updated_at = nowIso();
        return safeForResume;
    });
}

export async function completeIdempotentRequest(context, result) {
    return withLedgerMutation(async (ledger) => {
        const entry = ledger.entries[context.key_hash];
        assertProtectedAccountBinding(entry, context);
        if (!entry || entry.request_fingerprint !== context.request_fingerprint) {
            throw Object.assign(new Error("Idempotency context no longer matches the durable ledger."), {
                code: "idempotency_context_mismatch",
            });
        }
        const attempt = entry.attempts.find((candidate) => candidate.receipt_id === context.receipt_id);
        if (!attempt || entry.owner_epoch !== context.owner_epoch ||
            entry.owner_instance !== RUNTIME_INSTANCE || entry.owner_pid !== process.pid) {
            throw Object.assign(new Error("The completing idempotency owner generation has changed."), {
                code: "idempotency_owner_changed",
            });
        }
        // Terminal completion is an independent trust transition. Never turn
        // started item/phase history into a deduplicated success merely because
        // a caller supplied a final-looking result.
        const itemCount = entry.item_count;
        const items = Object.entries(entry.item_progress ?? {});
        const validItems = (itemCount === null ||
            (Number.isSafeInteger(itemCount) && itemCount >= 0)) &&
            items.every(([rawIndex, progress]) => {
                const index = Number(rawIndex);
                return Number.isSafeInteger(index) && index >= 0 &&
                    String(index) === rawIndex &&
                    (itemCount === null || index < itemCount) &&
                    progress?.status === "settled" &&
                    (progress.safe_for_resume === true ||
                        // An explicit pre-provider Dashboard coordination HOLD
                        // is safe to cache only as a negative result with no
                        // protected write phases. It does not authorize resume.
                        (result?.ok === false && progress.outcome?.ok === false &&
                         progress.outcome?.error?.code === "dashboard_widget_coordination_hold" &&
                         Object.keys(entry.phase_progress ?? {}).length === 0)) &&
                    typeof progress.item_sha256 === "string" &&
                    /^[a-f0-9]{64}$/.test(progress.item_sha256) &&
                    progress.outcome && typeof progress.outcome.ok === "boolean" &&
                    progress.outcome.index === index;
            });
        // Do not trust an aggregate status independent of the durable item
        // observations. A final success requires a full contiguous item set,
        // and every recorded item must have succeeded.
        const finalSuccess = result?.ok === true;
        const settled = entry.item_progress ?? {};
        const contiguous = itemCount === null || (items.length === itemCount &&
            Array.from({ length: itemCount }, (_, index) =>
                Object.prototype.hasOwnProperty.call(settled, String(index))).every(Boolean));
        const successEvidence = !finalSuccess || (contiguous &&
            items.every(([, progress]) => progress?.outcome?.ok === true));
        // A negative partial batch may be cached only if every missing item
        // has an explicit, indexed, non-mutating failure in the final batch.
        // This exception never authorizes success or replay of unknown sends.
        const negativePartial = !finalSuccess && itemCount !== null &&
            Array.isArray(result?.results) && result.results.length === itemCount &&
            result?.summary?.total === itemCount &&
            result.results.every((item, index) =>
                item?.index === index && typeof item.ok === "boolean" &&
                (Object.prototype.hasOwnProperty.call(settled, String(index))
                    ? settled[index]?.outcome?.ok === item.ok
                    : item.ok === false && typeof item.error?.code === "string" &&
                      !item.error?.partly_applied &&
                      (item.error.code === "validation_error" ||
                       item.error.code.startsWith("not_started_"))));
        const completeItems = contiguous || negativePartial;
        const reportedMatches = !Array.isArray(result?.results) ||
            result.results.every((item) => !item || !Number.isSafeInteger(item.index) ||
                !Object.prototype.hasOwnProperty.call(settled, String(item.index)) ||
                settled[item.index]?.outcome?.ok === item.ok);
        const phases = Object.entries(entry.phase_progress ?? {});
        const validPhases = phases.every(([rawSequence, phase]) => {
            const sequence = Number(rawSequence);
            return Number.isSafeInteger(sequence) && sequence > 0 &&
                PROTECTED_PHASES.has(phase?.phase) &&
                phase.status === "response_verified" &&
                typeof phase.settled_at === "string";
        });
        if (!validItems || !validPhases || !completeItems ||
            !successEvidence || !reportedMatches ||
            entry.downstream_write_count !== items.length) {
            throw Object.assign(new Error(
                "Durable item or provider-phase evidence is not settled; completion requires reconciliation."),
            { code: "idempotency_completion_unsettled" });
        }
        attempt.decision = "accepted";
        entry.state = "completed";
        entry.operation_result_ok = result?.ok === true;
        entry.stored_result = sanitizeResult(result);
        entry.effect_identifiers = [...collectEffectIdentifiers(result)].slice(0, 100);
        entry.completed_at = nowIso();
        entry.updated_at = nowIso();
        return receiptFrom(entry, attempt);
    });
}

export function attachIdempotencyReceipt(result, receipt) {
    return { ...(result ?? { ok: false }), idempotency_receipt: receipt };
}

export function ephemeralIndeterminateReceipt(operation, payload, reason, context = {}) {
    return {
        receipt_id: context.receipt_id ?? randomUUID(),
        operation,
        key_hash: context.key_hash ? publicKeyHash(context.key_hash) : "unavailable",
        request_fingerprint: context.request_fingerprint ?? requestFingerprint(operation, payload),
        target_fingerprint: targetFingerprint(operation, payload),
        decision: "indeterminate",
        enforcing_layer: ENFORCING_LAYER,
        submitted_attempt_count: null,
        downstream_write_attempted: null,
        downstream_write_count: null,
        current_attempt_downstream_write_attempted: null,
        current_attempt_downstream_write_count: null,
        cumulative_downstream_write_attempted: null,
        cumulative_downstream_write_count: null,
        effect_identifiers: [],
        replay_of: null,
        created_at: nowIso(),
        updated_at: nowIso(),
        durable: false,
        operation_result_ok: null,
        verification_limitations: [reason, "the durable receipt could not be finalized; authoritative state reconciliation is required"],
    };
}

export function isIdempotencyInfrastructureError(error) {
    return Boolean(
        error &&
        typeof error === "object" &&
        typeof error.code === "string" &&
        error.code.startsWith("idempotency_")
    );
}

// This is a non-authorizing recovery map, not a substitute for the original
// payload digests or native provider state. No operation body is exposed.
function recoveryFrom(entry) {
    const total = Number.isSafeInteger(entry.item_count) && entry.item_count > 0 &&
        entry.item_count <= 20 ? entry.item_count : null;
    const raw = entry.item_progress;
    const progress = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
    const settled = [], unresolved = [], started = new Set();
    let invalid = !progress;
    if (progress) {
        for (const [key, state] of Object.entries(progress)) {
            const index = Number(key);
            if (!Number.isSafeInteger(index) || index < 0 ||
                String(index) !== key || total === null || index >= total ||
                !state || typeof state !== "object" ||
                !/^[a-f0-9]{64}$/i.test(state.item_sha256 ?? "") ||
                !["started", "settled"].includes(state.status)) {
                invalid = true;
                continue;
            }
            started.add(index);
            if (state.status === "settled" && state.safe_for_resume === true &&
                state.outcome && typeof state.outcome.ok === "boolean" &&
                state.outcome.index === index) {
                settled.push(index);
            } else {
                unresolved.push(index);
            }
        }
    }
    settled.sort((a, b) => a - b);
    unresolved.sort((a, b) => a - b);
    const withoutCheckpoint = !invalid && total !== null
        ? Array.from({ length: total }, (_, index) => index).filter(index => !started.has(index))
        : [];
    // Read-only classification is necessarily weaker than beginIdempotentRequest:
    // only that path verifies the full original item digests and fences the owner.
    const sameRelease = Boolean(entry.resume_policy === BATCH_RESUME_POLICY &&
        entry.resume_deployment_sha256 &&
        entry.resume_deployment_sha256 === deploymentIdentity() &&
        entry.resume_scope && entry.resume_scope === resumeScope());
    const ownerRunning = entry.state === "pending" && Number.isInteger(entry.owner_pid) &&
        entry.owner_pid > 0 ? isProcessAlive(entry.owner_pid) : false;
    const incompleteHistory = invalid || total === null || !sameRelease ||
        entry.downstream_write_count !== started.size;
    const storedReconcile = Array.isArray(entry.stored_result?.manual_resume?.reconcile_before_resume_indices) &&
        entry.stored_result.manual_resume.reconcile_before_resume_indices.length > 0;
    const phaseStarted = [], phaseResponseObserved = [];
    let invalidPhases = false;
    for (const [raw, phase] of Object.entries(entry.phase_progress ?? {})) {
        const index = Number(raw);
        if (!Number.isSafeInteger(index) || index <= 0 || !phase ||
            !PROTECTED_PHASES.has(phase.phase) ||
            !["started", "provider_acknowledged", "response_verified"].includes(phase.status) ||
            (phase.status === "provider_acknowledged" &&
                (phase.phase !== "dashboard.widget_create" ||
                 typeof phase.block_id !== "string" ||
                 !/^[a-f0-9]{32}$/.test(phase.block_id)))) {
            invalidPhases = true;
            continue;
        }
        if (phase.status === "started" || phase.status === "provider_acknowledged")
            phaseStarted.push(index);
        else phaseResponseObserved.push(index);
    }
    const classification = incompleteHistory || invalidPhases ? "insufficient_history" :
        unresolved.length || storedReconcile || phaseStarted.length ? "native_reconciliation_required" :
        ownerRunning ? "owner_still_running" :
        withoutCheckpoint.length ? "potential_safe_suffix" : "no_unstarted_items";
    return {
        classification,
        total_items: total,
        settled_checkpoint_indices: settled,
        unresolved_started_indices: unresolved,
        unresolved_provider_phase_indices: phaseStarted.sort((a, b) => a - b),
        observed_provider_response_phase_indices: phaseResponseObserved.sort((a, b) => a - b),
        without_started_checkpoint_indices: withoutCheckpoint,
        same_immutable_release: sameRelease,
        owner_process_running: ownerRunning,
        authoritative_resume_authorized: false,
        limitations: [
            "checkpoint classification does not verify the original item payload hashes",
            "no checkpoint is not proof of a remote Notion effect or its absence",
            "provider uncertainty requires independent Notion reconciliation; never automatically replay a started item",
            "only a separately authorized original-key resume_pending:true request can attempt the durable owner-fencing gate",
        ],
    };
}

export async function getReceiptById(receiptId) {
    const path = statePath();
    const release = await acquireFileLock(path);
    try {
        const ledger = await loadLedgerUnlocked(path);
        for (const entry of Object.values(ledger.entries)) {
            const attempt = entry.attempts.find((candidate) => candidate.receipt_id === receiptId);
            if (attempt) return { ok: true, data: { idempotency_receipt: receiptFrom(entry, attempt), recovery: recoveryFrom(entry) } };
        }
        return { ok: false, error: { code: "receipt_not_found", message: "No durable idempotency receipt matched that receipt_id." } };
    }
    finally {
        await release();
    }
}

export const _internal = {
    acquireFileLock, // Test-only inspection of lock-generation fencing.
    atomicWriteJson,
    canonicalize,
    collectEffectIdentifiers,
    loadLedgerUnlocked,
    requestFingerprint,
    sanitizeResult,
    statePath,
    targetFingerprint,
    recoveryFrom,
};
