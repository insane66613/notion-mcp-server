import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { access, link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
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
    await expect(access(witness)).resolves.toBeUndefined();
    await expect(readFile(witness, "utf8")).rejects.toMatchObject({
      code: expect.stringMatching(/^(EBUSY|EACCES|EPERM)$/),
    });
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

  it("denies witness pathname replacement while its original handle is held", async () => {
    dir = await mkdtemp(join(tmpdir(), "notion-handle-identity-"));
    const state = join(dir, "ledger.json");
    const witness = state + ".mutex-intent";
    const release = await _internal.acquireFileLock(state);
    await expect(rename(witness, witness + ".replaced")).rejects.toMatchObject({
      code: expect.stringMatching(/^(EPERM|EACCES|EBUSY)$/),
    });
    await release();
    await expect(access(witness)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a Windows directory junction alias before creating an intent witness", async () => {
    dir = await mkdtemp(join(tmpdir(), "notion-junction-alias-"));
    const actual = join(dir, "canonical");
    const junction = join(dir, "junction");
    await mkdir(actual);
    await symlink(actual, junction, "junction");
    const alias = join(junction, "ledger.json");
    await expect(_internal.acquireFileLock(alias)).rejects.toMatchObject({
      code: "idempotency_ledger_alias_unsupported",
    });
    await expect(access(alias + ".mutex-intent")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects separate hard-link paths to one ledger before acquiring either mutex", async () => {
    dir = await mkdtemp(join(tmpdir(), "notion-hardlink-alias-"));
    const state = join(dir, "ledger.json");
    const alias = join(dir, "ledger-alias.json");
    await writeFile(state, '{"version":1}', "utf8");
    await link(state, alias);
    for (const target of [state, alias]) {
      await expect(_internal.acquireFileLock(target)).rejects.toMatchObject({
        code: "idempotency_ledger_alias_unsupported",
      });
    }
    await expect(access(state + ".mutex-intent")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(alias + ".mutex-intent")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retains the witness after release notification if the helper dies before ACK", async () => {
    const { _windowsMutexTest } = await import("../src/dispatch/windows-mutex.js");
    dir = await mkdtemp(join(tmpdir(), "notion-two-phase-crash-"));
    const state = join(dir, "ledger.json");
    const modulePath = fileURLToPath(new URL("../src/dispatch/windows-mutex.ts", import.meta.url));
    const source = await readFile(modulePath, "utf8");
    const encodedLiteral = source.match(/^const HELPER = (".*");$/m)?.[1];
    expect(encodedLiteral).toBeDefined();
    const helper = JSON.parse(encodedLiteral!);
    const command = Buffer.from(helper, "utf16le").toString("base64");
    const child = spawn("C:/Program Files/PowerShell/7/pwsh.exe", [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", command,
    ], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const output = createInterface({ input: child.stdout });
    const it = output[Symbol.asyncIterator]();
    const send = async (line: string) => {
      child.stdin.write(line + "\n");
      const message = await it.next();
      return message.value?.trim();
    };
    try {
      const name = _windowsMutexTest.mutexName(state);
      expect(await send("INIT " + JSON.stringify({
        name, intent: state + ".mutex-intent",
      }))).toBe("READY");
      expect(await send("ACQUIRE")).toBe("ACQUIRED");
      expect(await send("RELEASE")).toBe("RELEASED_PENDING_ACK");
      const exit = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await exit;
      expect((await readFile(state + ".mutex-intent", "utf8")).length).toBeGreaterThan(20);
      await expect(_internal.acquireFileLock(state)).rejects.toMatchObject({
        code: "idempotency_mutex_reconciliation_required",
      });
      await expect(_internal.acquireFileLock(state)).rejects.toMatchObject({
        code: "idempotency_mutex_reconciliation_required",
      });
    } finally {
      child.kill("SIGKILL");
      output.close();
    }
  }, 18000);
});
