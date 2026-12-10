import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { withBoundedAdmission } from "../src/dispatch/admission-deadline.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const native = vi.hoisted(() => ({ retrieve: vi.fn(), token: vi.fn(), boundTokens: [] as string[], signal: null as AbortSignal | null }));
vi.mock("../src/services/notion.js", () => ({
  getClientForToken: (token: string) => { native.boundTokens.push(token); return { views: { retrieve: native.retrieve } }; },
  currentPinnedNotionToken: () => native.token(),
  withNativeProofSignal: (signal: AbortSignal, action: () => Promise<unknown>) => { native.signal = signal; return action(); },
}));
vi.mock("../src/services/auth.js", () => ({
  authProvider: { getToken: native.token },
}));
import {
  beginIdempotentRequest, completeIdempotentRequest, nativePosthistoryViewAdmission, _internal,
} from "../src/dispatch/protected-idempotency.js";
const VIEW = "431e8db4-6926-81d2-a2d5-000c9fe2091a";
const PARENT = "430e8db4-6926-814f-bd6f-cada9a92b1e9";
const ORIGINAL = "a".repeat(64);
const older = () => ({
  operation: "ensure_dashboard_widget", state: "completed",
  downstream_write_attempted: true, downstream_write_count: 1,
  operation_result_ok: true, updated_at: "2026-12-06T21:52:36.146Z",
  stored_result: { ok: true, data: { id: "historical-other-view" } },
});
const originalLedger = () => ({
  version: 1, hash_salt: "b".repeat(64), target_claims: {},
  entries: { [ORIGINAL]: older(), unrelated: { operation: "set_page_properties",
    state: "indeterminate", downstream_write_attempted: true } },
});
const payload = (view_id = VIEW, name = "P0 QA Widget") => ({
  view_id, data_source_id: randomUUID(), name, type: "table",
});
const nativeView = () => ({
  id: VIEW, type: "dashboard", parent: { type: "database_id", database_id: PARENT },
  created_time: "2026-12-09T03:20:08.043Z",
  last_edited_time: "2026-12-09T03:20:08.043Z",
  configuration: { type: "dashboard", rows: [] },
});
let dir: string, path: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "notion-native-admission-"));
  path = join(dir, "notion-idempotency-ledger.json");
  await writeFile(path, JSON.stringify(originalLedger()));
  vi.stubEnv("NOTION_MCP_IDEMPOTENCY_STATE_PATH", path);
  vi.stubEnv("NOTION_MCP_IDEMPOTENCY_TTL_MS", "1");
  native.retrieve.mockReset().mockImplementation(async () => nativeView());
  native.token.mockReset().mockResolvedValue("opaque-matching-profile-token");
  native.boundTokens.length = 0;
  native.signal = null;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});
describe("native posthistory Dashboard view admission", () => {
  it("requires two live native reads and reserves the exact target without deleting history", async () => {
    const request = payload();
    const first = await beginIdempotentRequest("ensure_dashboard_widget", request, "exact-native-key");
    expect(first.action).toBe("execute");
    expect(native.retrieve).toHaveBeenCalledTimes(2);
    expect(native.retrieve).toHaveBeenCalledWith({ view_id: VIEW.replace(/-/g, "") });
    if (first.action !== "execute") throw Error("expected safe execution reservation");
    await completeIdempotentRequest(first.context, { ok: true, data: { id: randomUUID() } });
    const state = JSON.parse(await readFile(path, "utf8"));
    expect(state.entries[ORIGINAL]).toMatchObject({
      operation: "ensure_dashboard_widget", state: "completed",
      downstream_write_attempted: true, downstream_write_count: 1,
    });
    expect(state.entries.unrelated.state).toBe("indeterminate");
    expect(Object.keys(state.target_claims)).toHaveLength(1);
    expect(state.target_admission_witnesses).toBeUndefined();
    // A real first widget makes the native view nonempty. Exact-key retries
    // must deduplicate from their durable receipt, never create another widget.
    native.retrieve.mockImplementation(async () => ({
      ...nativeView(), configuration: { type: "dashboard", rows: [{ widgets: [{}] }] },
    }));
    const again = await beginIdempotentRequest("ensure_dashboard_widget", request, "exact-native-key");
    expect(again.action).toBe("deduplicated");
    const collision = await beginIdempotentRequest("ensure_dashboard_widget", request, "different-key");
    expect(collision.action).toBe("rejected");
    expect(collision.error.code).toBe("target_reconciliation_required");
    const other = await beginIdempotentRequest("ensure_dashboard_widget",
      payload(randomUUID()), "other-target-key");
    expect(other.action).toBe("rejected");
    expect(other.error.code).toBe("target_reconciliation_required");
  });
  it("does not admit other operation types despite native view proof", async () => {
    const yes = await nativePosthistoryViewAdmission(originalLedger(), "ensure_dashboard_widget",
      payload(), async () => nativeView());
    const no = await nativePosthistoryViewAdmission(originalLedger(), "render_visual_component",
      payload(), async () => nativeView());
    expect(yes).toBe(true);
    expect(no).toBe(false);
  });
  it("refuses tampered native view, nonempty rows and older creation", async () => {
    for (const override of [
      { id: randomUUID() }, { type: "table" },
      { configuration: { type: "dashboard", rows: [{}] } },
      { created_time: "2026-12-06T22:00:00.000Z" },
      { parent: { type: "page_id", page_id: PARENT } },
    ]) {
      const response = { ...nativeView(), ...override };
      expect(await nativePosthistoryViewAdmission(originalLedger(),
        "ensure_dashboard_widget", payload(), async () => response)).toBe(false);
    }
  });
  it("refuses unstable two-read response, read errors and multiple targets", async () => {
    let i = 0;
    expect(await nativePosthistoryViewAdmission(originalLedger(), "ensure_dashboard_widget",
      payload(), async () => {
        i += 1; return { ...nativeView(), last_edited_time: String(i) };
      })).toBe(false);
    expect(await nativePosthistoryViewAdmission(originalLedger(), "ensure_dashboard_widget",
      payload(), async () => { throw new Error("provider read unavailable"); })).toBe(false);
    expect(await nativePosthistoryViewAdmission(originalLedger(), "ensure_dashboard_widget",
      { items: [payload(VIEW), payload(randomUUID())] },
      async () => nativeView())).toBe(false);
  });
  it("denies a changed scoped token and leaves ledger unchanged", async () => {
    native.token.mockReset().mockResolvedValueOnce("profile-A").mockResolvedValueOnce("profile-B");
    const result = await beginIdempotentRequest("ensure_dashboard_widget",
      payload(), "changing-profile-key");
    expect(result.action).toBe("rejected");
    expect(result.error.code).toBe("target_reconciliation_required");
    const state = JSON.parse(await readFile(path, "utf8"));
    expect(Object.keys(state.entries)).toHaveLength(2);
  });
  it("refuses user-authored witness fields in ledger", async () => {
    const ledger: any = originalLedger();
    ledger.target_admission_witnesses = { [VIEW.replace(/-/g, "")]: { version: 1 } };
    await writeFile(path, JSON.stringify(ledger));
    await expect(beginIdempotentRequest("ensure_dashboard_widget",
      payload(), "forged-witness-key")).rejects.toMatchObject({
      code: "idempotency_state_corrupt",
    });
  });
  it("retains old history under TTL and size-pressure after a native admission", async () => {
    const populated: any = originalLedger();
    for (let i = 0; i < 2100; i++) populated.entries[`safe-${i}`] = {
      operation: "get_page", state: "completed",
      updated_at: "2026-12-08T00:00:00.000Z",
    };
    await writeFile(path, JSON.stringify(populated));
    const req = payload();
    const first = await beginIdempotentRequest("ensure_dashboard_widget", req, "newview-ttl");
    expect(first.action).toBe("execute");
    if (first.action !== "execute") throw Error("missing durable context");
    await completeIdempotentRequest(first.context, { ok: true });
    const state = JSON.parse(await readFile(path, "utf8"));
    expect(state.entries[ORIGINAL]).toBeDefined();
    expect(state.entries.unrelated).toBeDefined();
  });
});

it("does not admit a perfectly matching but unauthorized second dashboard", async () => {
  const unrelated = randomUUID();
  let reads = 0;
  const admitted = await nativePosthistoryViewAdmission(
    originalLedger(), "ensure_dashboard_widget", payload(unrelated), async () => {
      reads += 1;
      return { ...nativeView(), id: unrelated };
    });
  expect(admitted).toBe(false);
  expect(reads).toBe(0);
});

it("rejects A-to-B-to-A auth rotation and proves both reads use one bound token", async () => {
  native.token.mockReset()
    .mockResolvedValueOnce("profile-A").mockResolvedValueOnce("profile-B")
    .mockResolvedValueOnce("profile-A");
  const decision = await beginIdempotentRequest("ensure_dashboard_widget",
    payload(), "a-b-a-credential-flap");
  expect(decision.action).toBe("rejected");
  // Direct low-level calls without the outer pin may read B, but the
  // stored account binding A and final provider token A cannot authorize B.
  expect(native.boundTokens).toEqual(["profile-B"]);
  expect(native.retrieve).toHaveBeenCalledTimes(2);
  expect(native.token).toHaveBeenCalledTimes(3);
});

it("aborts an unresolved native read by the admission deadline without starting a second", async () => {
  // Isolate native-read cancellation from one-time Windows helper compilation.
  if (process.platform === "win32") {
    const release = await _internal.acquireFileLock(path);
    await release();
  }
  let aborted = false;
  native.retrieve.mockImplementation(() => new Promise((_resolve, reject) => {
    native.signal?.addEventListener("abort", () => {
      aborted = true;
      reject(new Error("native request canceled"));
    }, { once: true });
  }));
  const began = Date.now();
  const decision = await beginIdempotentRequest("ensure_dashboard_widget",
    payload(), "unresolved-read-deadline");
  expect(decision.action).toBe("rejected");
  expect(Date.now() - began).toBeLessThan(8500);
  expect(aborted).toBe(true);
  expect(native.retrieve).toHaveBeenCalledTimes(1);
  const ledger = JSON.parse(await readFile(path, "utf8"));
  expect(ledger.entries[ORIGINAL]).toBeDefined();
  expect(Object.keys(ledger.target_claims)).toHaveLength(0);
}, 10_000);

it("fails closed on malformed historical target records before pruning", async () => {
  const cases = [
    { downstream_write_attempted: "true" },
    { state: "unknown" },
    { updated_at: "unparseable" },
    { operation_result_ok: undefined },
    { target_claim_scopes: "corrupt" },
  ];
  for (const patch of cases) {
    const ledger: any = originalLedger();
    ledger.entries[ORIGINAL] = { ...older(), ...patch };
    await writeFile(path, JSON.stringify(ledger));
    await expect(beginIdempotentRequest("ensure_dashboard_widget",
      payload(), "history-corruption-test")).rejects.toMatchObject({
      code: "idempotency_state_corrupt",
    });
  }
});

it("rejects cross-account exact-key dedup and resume before provider access", async () => {
  native.token.mockReset().mockResolvedValue("account-A");
  const request = payload();
  const first = await beginIdempotentRequest("ensure_dashboard_widget", request, "cross-account-key");
  expect(first.action).toBe("execute");
  if (first.action !== "execute") throw Error("missing original reservation");
  await completeIdempotentRequest(first.context, { ok: true });
  const readsBefore = native.retrieve.mock.calls.length;
  native.token.mockReset().mockResolvedValue("account-B");
  for (const modified of [
    request,
    { ...request, resume_pending: true },
  ]) {
    const other = await beginIdempotentRequest("ensure_dashboard_widget", modified, "cross-account-key");
    expect(other.action).toBe("rejected");
    expect(other.error.code).toBe("credential_scope_mismatch");
  }
  expect(native.retrieve.mock.calls.length).toBe(readsBefore);
  const ledger = JSON.parse(await readFile(path, "utf8"));
  expect(ledger.entries[first.context.key_hash].credential_binding_hash).toMatch(/^[a-f0-9]{64}$/);
});

it("refuses malformed canonical even when a valid older temporary backup exists", async () => {
  const backup = path + ".tmp-valid-older";
  const old = JSON.stringify(originalLedger());
  await writeFile(backup, old);
  const corrupt = originalLedger() as any;
  corrupt.entries[ORIGINAL] = { ...older(), downstream_write_attempted: "true" };
  const badCanonical = JSON.stringify(corrupt);
  await writeFile(path, badCanonical);
  await expect(beginIdempotentRequest("ensure_dashboard_widget",
    payload(), "malformed-canonical-new-key")).rejects.toMatchObject({
    code: "idempotency_state_corrupt",
  });
  expect(await readFile(path, "utf8")).toBe(badCanonical);
  expect(await readFile(backup, "utf8")).toBe(old);
  expect(native.retrieve).not.toHaveBeenCalled();
});

it("enforces admission lock budget before writing a reservation or pruning history", async () => {
  vi.stubEnv("NOTION_MCP_ADMISSION_LOCK_BUDGET_MS", "2900");
  const original = await readFile(path, "utf8");
  native.retrieve.mockImplementation(() => new Promise((_resolve, reject) => {
    native.signal?.addEventListener("abort", () => reject(new Error("deadline abort")), { once: true });
  }));
  const began = Date.now();
  await expect(beginIdempotentRequest("ensure_dashboard_widget",
    payload(), "bounded-admission-key")).rejects.toMatchObject({
    code: "idempotency_admission_deadline_exceeded",
  });
  expect(Date.now() - began).toBeLessThan(4000);
  expect(await readFile(path, "utf8")).toBe(original);
});

it("refuses downstream mutation after credential context is altered", async () => {
  native.token.mockReset().mockResolvedValue("account-A");
  const first = await beginIdempotentRequest("ensure_dashboard_widget",
    payload(), "tampered-context-key");
  expect(first.action).toBe("execute");
  if (first.action !== "execute") throw Error("missing durable context");
  const { markDownstreamAttempt } = await import("../src/dispatch/protected-idempotency.js");
  await expect(markDownstreamAttempt({
    ...first.context, credential_binding_hash: "0".repeat(64),
  }, 0, payload())).rejects.toMatchObject({
    code: "idempotency_account_scope_mismatch",
  });
});

it("fences an expired queued admission before any late ledger write", async () => {
  // Prime Windows named-mutex helper before timing the queued admission.
  if (process.platform === "win32") {
    const release = await _internal.acquireFileLock(path);
    await release();
  }
  let finishRead: (value: unknown) => void = () => {};
  native.retrieve.mockImplementationOnce(() => new Promise((resolve) => {
    finishRead = resolve;
  })).mockImplementation(async () => nativeView());
  const firstPromise = beginIdempotentRequest("ensure_dashboard_widget",
    payload(), "first-queue-holder-key");
  await vi.waitFor(() => expect(native.retrieve).toHaveBeenCalledTimes(1));
  vi.stubEnv("NOTION_MCP_ADMISSION_LOCK_BUDGET_MS", "2850");
  const secondPromise = withBoundedAdmission(() =>
    beginIdempotentRequest("ensure_dashboard_widget", payload(), "expired-queued-key"));
  await expect(secondPromise).rejects.toMatchObject({
    code: "idempotency_admission_deadline_exceeded",
  });
  finishRead(nativeView());
  const first = await firstPromise;
  expect(first.action).toBe("execute");
  await new Promise((resolve) => setTimeout(resolve, 80));
  const ledger = JSON.parse(await readFile(path, "utf8"));
  expect(Object.keys(ledger.entries)).toHaveLength(3);
  expect(ledger.entries[first.context.key_hash]).toBeDefined();
  expect(Object.keys(ledger.target_claims)).toHaveLength(1);
}, 9_000);

it.skipIf(process.platform === "win32")("honors a live legacy file lock within the absolute deadline", async () => {
  const lockFile = path + ".lock";
  const original = await readFile(path, "utf8");
  await writeFile(lockFile, JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() }));
  try {
    vi.stubEnv("NOTION_MCP_ADMISSION_LOCK_BUDGET_MS", "2800");
    const started = Date.now();
    await expect(withBoundedAdmission(() =>
      beginIdempotentRequest("ensure_dashboard_widget", payload(), "contended-lock-key")
    )).rejects.toMatchObject({ code: "idempotency_admission_deadline_exceeded" });
    expect(Date.now() - started).toBeLessThan(3300);
    expect(await readFile(path, "utf8")).toBe(original);
    expect(native.retrieve).not.toHaveBeenCalled();
  } finally {
    await unlink(lockFile);
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(await readFile(path, "utf8")).toBe(original);
}, 7_000);

it.runIf(process.platform === "win32")("holds an incumbent Windows kernel mutex until deadline without ledger mutation", async () => {
  const release = await _internal.acquireFileLock(path);
  const original = await readFile(path, "utf8");
  try {
    vi.stubEnv("NOTION_MCP_ADMISSION_LOCK_BUDGET_MS", "2800");
    const started = Date.now();
    await expect(withBoundedAdmission(() =>
      beginIdempotentRequest("ensure_dashboard_widget", payload(), "kernel-mutex-contended-key")
    )).rejects.toMatchObject({
      code: expect.stringMatching(/^(idempotency_admission_deadline_exceeded|idempotency_lock_timeout)$/),
    });
    expect(Date.now() - started).toBeLessThan(3600);
    expect(await readFile(path, "utf8")).toBe(original);
    expect(native.retrieve).not.toHaveBeenCalled();
  } finally {
    await release();
  }
}, 9_000);

it("expired admission leaves canonical unchanged after delayed ledger disk read", async () => {
  const original = await readFile(path, "utf8");
  const fs = (await import("node:fs")).promises;
  const read = fs.readFile.bind(fs);
  const spy = vi.spyOn(fs, "readFile").mockImplementation((async (...args: unknown[]) => {
    if (String(args[0]) === path) {
      await new Promise((resolve) => setTimeout(resolve, 3250));
    }
    return (read as (...xs: unknown[]) => Promise<unknown>)(...args);
  }) as typeof fs.readFile);
  vi.stubEnv("NOTION_MCP_ADMISSION_LOCK_BUDGET_MS", "2800");
  try {
    await expect(withBoundedAdmission(() =>
      beginIdempotentRequest("ensure_dashboard_widget", payload(), "slow-ledger-read-key")
    )).rejects.toMatchObject({
      code: "idempotency_admission_deadline_exceeded",
    });
  } finally {
    spy.mockRestore();
  }
  await new Promise((resolve) => setTimeout(resolve, 650));
  expect(await readFile(path, "utf8")).toBe(original);
  expect(native.retrieve).not.toHaveBeenCalled();
}, 8_000);

it("reports indeterminate when canonical rename commits but resolves after deadline", async () => {
  // Prime the Windows kernel helper before the bounded write. This test
  // targets a post-commit rename delay, not cold PowerShell startup.
  if (process.platform === "win32") {
    const release = await _internal.acquireFileLock(path);
    await release();
  }
  const fs = (await import("node:fs")).promises;
  const realRename = fs.rename.bind(fs);
  const spy = vi.spyOn(fs, "rename").mockImplementation(async (...args: any[]) => {
    await realRename(args[0], args[1]);
    await new Promise((resolve) => setTimeout(resolve, 3250));
  });
  const original = JSON.parse(await readFile(path, "utf8"));
  try {
    vi.stubEnv("NOTION_MCP_ADMISSION_LOCK_BUDGET_MS", "2850");
    await expect(withBoundedAdmission(() =>
      beginIdempotentRequest("ensure_dashboard_widget", payload(), "late-committed-rename")
    )).rejects.toMatchObject({ code: "idempotency_commit_outcome_unknown" });
  } finally {
    spy.mockRestore();
  }
  await new Promise((resolve) => setTimeout(resolve, 650));
  const canonical = JSON.parse(await readFile(path, "utf8"));
  expect(Object.keys(canonical.entries)).toHaveLength(Object.keys(original.entries).length + 1);
  expect(Object.keys(canonical.target_claims)).toHaveLength(1);
  expect(canonical.entries[ORIGINAL]).toMatchObject({
    operation: "ensure_dashboard_widget", state: "completed",
    downstream_write_attempted: true, operation_result_ok: true,
  });
}, 8_000);

it("returns committed admission if rename reports failure after canonical replacement", async () => {
  const fs = (await import("node:fs")).promises;
  const realRename = fs.rename.bind(fs);
  const spy = vi.spyOn(fs, "rename").mockImplementation(async (...args: any[]) => {
    await realRename(args[0], args[1]);
    throw Object.assign(new Error("fault after durable replacement"), { code: "EIO" });
  });
  try {
    const admission = await withBoundedAdmission(() =>
      beginIdempotentRequest("ensure_dashboard_widget", payload(), "rename-lost-ack"));
    expect(admission.action).toBe("execute");
    const canonical = JSON.parse(await readFile(path, "utf8"));
    expect(canonical.entries[admission.context.key_hash]).toBeDefined();
  } finally {
    spy.mockRestore();
  }
});

it("fails without executable context when rename is rejected before replacement", async () => {
  const original = await readFile(path, "utf8");
  const fs = (await import("node:fs")).promises;
  const spy = vi.spyOn(fs, "rename").mockRejectedValue(
    Object.assign(new Error("access denied"), { code: "EACCES" }));
  try {
    await expect(withBoundedAdmission(() =>
      beginIdempotentRequest("ensure_dashboard_widget", payload(), "rename-definitely-absent")
    )).rejects.toMatchObject({ code: "idempotency_persistence_failed" });
  } finally {
    spy.mockRestore();
  }
  expect(await readFile(path, "utf8")).toBe(original);
  expect(native.retrieve).toHaveBeenCalledTimes(2);
});

it("never retries an ambiguous EBUSY rename when canonical readback fails", async () => {
  const fs = (await import("node:fs")).promises;
  const original = await readFile(path, "utf8");
  const nativeRead = fs.readFile.bind(fs);
  let faultActive = false;
  const rename = vi.spyOn(fs, "rename").mockImplementation(async () => {
    faultActive = true;
    throw Object.assign(new Error("rename outcome uncertain"), { code: "EBUSY" });
  });
  const read = vi.spyOn(fs, "readFile").mockImplementation((async (...args: unknown[]) => {
    if (faultActive && String(args[0]) === path)
      throw Object.assign(new Error("canonical temporarily unreadable"), { code: "EIO" });
    return (nativeRead as (...args: unknown[]) => Promise<unknown>)(...args);
  }) as typeof fs.readFile);
  try {
    await expect(withBoundedAdmission(() =>
      beginIdempotentRequest("ensure_dashboard_widget", payload(), "ambiguous-ebusy")
    )).rejects.toMatchObject({ code: "idempotency_commit_outcome_unknown" });
    expect(rename).toHaveBeenCalledTimes(1);
  } finally { read.mockRestore(); rename.mockRestore(); }
  expect(await readFile(path, "utf8")).toBe(original);
});

it("never retries EBUSY when an unexpected third canonical generation appears", async () => {
  const fs = (await import("node:fs")).promises;
  const nativeRead = fs.readFile.bind(fs);
  let failedRename = false;
  const rename = vi.spyOn(fs, "rename").mockImplementation(async () => {
    failedRename = true;
    throw Object.assign(new Error("conflicting target generation"), { code: "EBUSY" });
  });
  const read = vi.spyOn(fs, "readFile").mockImplementation((async (...args: unknown[]) => {
    if (failedRename && String(args[0]) === path) return Buffer.from("unrecognized-third-generation");
    return (nativeRead as (...args: unknown[]) => Promise<unknown>)(...args);
  }) as typeof fs.readFile);
  try {
    await expect(withBoundedAdmission(() =>
      beginIdempotentRequest("ensure_dashboard_widget", payload(), "third-generation")
    )).rejects.toMatchObject({ code: "idempotency_commit_outcome_unknown" });
    expect(rename).toHaveBeenCalledTimes(1);
  } finally { read.mockRestore(); rename.mockRestore(); }
});

it("permits an EBUSY retry only after exact prior canonical readback", async () => {
  const fs = (await import("node:fs")).promises;
  const originalRename = fs.rename.bind(fs);
  let calls = 0;
  const rename = vi.spyOn(fs, "rename").mockImplementation(async (...args: any[]) => {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error("no replacement yet"), { code: "EBUSY" });
    return originalRename(args[0], args[1]);
  });
  try {
    const admitted = await withBoundedAdmission(() =>
      beginIdempotentRequest("ensure_dashboard_widget", payload(), "proven-unchanged-retry")
    );
    expect(admitted.action).toBe("execute");
    expect(rename).toHaveBeenCalledTimes(2);
    const saved = JSON.parse(await readFile(path, "utf8"));
    expect(saved.entries[admitted.context.key_hash]).toBeDefined();
  } finally { rename.mockRestore(); }
});
