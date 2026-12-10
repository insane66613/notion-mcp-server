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

describe("protected ledger lock-generation fencing", () => {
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
