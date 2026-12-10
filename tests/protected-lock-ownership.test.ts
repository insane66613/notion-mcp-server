import { afterEach, describe, expect, it } from "vitest";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _internal } from "../src/dispatch/protected-idempotency.js";

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { force: true, recursive: true });
  dir = undefined;
});

describe.skipIf(process.platform === "win32")("legacy non-Windows lock-generation fencing", () => {
  it("releases an unchanged lock owned by its acquisition", async () => {
    dir = await mkdtemp(join(tmpdir(), "notion-lock-owner-"));
    const state = join(dir, "ledger.json");
    const release = await _internal.acquireFileLock(state);
    const lockPath = state + ".lock";
    const lock = JSON.parse(await readFile(lockPath, "utf8"));
    expect(lock.pid).toBe(process.pid);
    expect(lock.nonce).toMatch(/^[0-9a-f-]{36}$/i);
    await release();
    await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not unlink a lock whose generation token has changed", async () => {
    dir = await mkdtemp(join(tmpdir(), "notion-lock-owner-"));
    const state = join(dir, "ledger.json");
    const release = await _internal.acquireFileLock(state);
    const lockPath = state + ".lock";
    const foreign = { pid: process.pid, nonce: "replacement-owner", created_at: new Date().toISOString() };
    await writeFile(lockPath, JSON.stringify(foreign), "utf8");
    await release();
    expect(JSON.parse(await readFile(lockPath, "utf8"))).toEqual(foreign);
  });

  it("cannot delete a successor lock after the original release", async () => {
    dir = await mkdtemp(join(tmpdir(), "notion-lock-owner-"));
    const state = join(dir, "ledger.json");
    const lockPath = state + ".lock";
    const release = await _internal.acquireFileLock(state);
    await release();
    const otherRelease = await _internal.acquireFileLock(state);
    const observed = await readFile(lockPath, "utf8");
    await release();
    expect(await readFile(lockPath, "utf8")).toBe(observed);
    await otherRelease();
  });
});

describe.runIf(process.platform === "win32")("Windows kernel-mutex ledger admission", () => {
  it("does not create or delete a mutable .lock pathname", async () => {
    dir = await mkdtemp(join(tmpdir(), "notion-kernel-owner-"));
    const state = join(dir, "ledger.json");
    const legacyLock = state + ".lock";
    const release = await _internal.acquireFileLock(state);
    await expect(access(legacyLock)).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(legacyLock, "foreign-lock-generation", "utf8");
    await release();
    expect(await readFile(legacyLock, "utf8")).toBe("foreign-lock-generation");
  });

  it("serializes competing owners", async () => {
    dir = await mkdtemp(join(tmpdir(), "notion-kernel-owner-"));
    const state = join(dir, "ledger.json");
    const releaseA = await _internal.acquireFileLock(state);
    let acquiredB = false;
    const waitingB = _internal.acquireFileLock(state).then(async (releaseB: () => Promise<void>) => {
      acquiredB = true;
      await releaseB();
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(acquiredB).toBe(false);
    await releaseA();
    await waitingB;
    expect(acquiredB).toBe(true);
  });

  it("preserves kernel exclusion despite adversarial fake stale path replacement", async () => {
    dir = await mkdtemp(join(tmpdir(), "notion-kernel-owner-"));
    const state = join(dir, "ledger.json");
    const release = await _internal.acquireFileLock(state);
    const lockPath = state + ".lock";
    await writeFile(lockPath, JSON.stringify({ pid: 1, nonce: "fake-dead" }), "utf8");
    await rm(lockPath);
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, nonce: "successor" }), "utf8");
    let acquired = false;
    const queued = _internal.acquireFileLock(state).then(async (unlock: () => Promise<void>) => {
      acquired = true;
      await unlock();
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(acquired).toBe(false);
    await release();
    await queued;
    expect(JSON.parse(await readFile(lockPath, "utf8")).nonce).toBe("successor");
  });

  it("leaves a durable HOLD witness when the helper dies during an owned mutation", async () => {
    const { _windowsMutexTest } = await import("../src/dispatch/windows-mutex.js");
    dir = await mkdtemp(join(tmpdir(), "notion-kernel-crash-"));
    const state = join(dir, "ledger.json");
    const release = await _internal.acquireFileLock(state);
    const witness = state + ".mutex-intent";
    expect((await readFile(witness, "utf8")).length).toBeGreaterThan(20);
    const helperPid = _windowsMutexTest.helperPid(state);
    expect(helperPid).toBeGreaterThan(0);
    process.kill(helperPid, "SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 200));
    await expect(_internal.acquireFileLock(state)).rejects.toMatchObject({
      code: "idempotency_mutex_reconciliation_required",
    });
    await expect(release()).rejects.toBeTruthy();
    expect((await readFile(witness, "utf8")).length).toBeGreaterThan(20);
  }, 12000);
});
