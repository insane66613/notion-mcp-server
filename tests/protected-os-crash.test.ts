import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { beginIdempotentRequest, markDownstreamAttempt, recordItemOutcome } from "../src/dispatch/protected-idempotency.js";

const sourceModule = fileURLToPath(new URL("../src/dispatch/protected-idempotency.ts", import.meta.url));
const windowsMutexModule = fileURLToPath(new URL("../src/dispatch/windows-mutex.ts", import.meta.url));
const deadlineBuildModule = fileURLToPath(new URL("../build/dispatch/admission-deadline.js", import.meta.url));
const priorPath = process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH;
const priorIdentity = process.env.NOTIONNOW_RESUME_DEPLOYMENT_SHA256;
let dir: string;
let ledgerPath: string;
let worker: string;
const createPayload = () => ({
  items: [{ value: 1 }, { value: 2 }], idempotency_key: "cross-process-" + randomUUID(),
  concurrency: 1,
});
const source = `
import { writeFile } from "node:fs/promises";
import { beginIdempotentRequest, markDownstreamAttempt } from "./protected-idempotency-child.mjs";
const payload = JSON.parse(process.env.NOW_TEST_PAYLOAD);
const mode = process.env.NOW_TEST_MODE;
const admission = await beginIdempotentRequest("set_page_title",
  { ...payload, resume_pending: mode === "contend" }, payload.idempotency_key);
if (mode === "crash" && admission.action === "execute") {
  await markDownstreamAttempt(admission.context, 0, payload.items[0]);
  // Simulate a committed provider effect with a missing terminal response.
  await writeFile("./provider-effect.json", JSON.stringify({ dispatched: [0] }));
  process.stdout.write("STARTED_BEFORE_CRASH\\n");
  // Stay alive after persisting the started boundary until test parent kills us.
  setInterval(() => {}, 1000);
}
if (mode === "contend") {
  process.stdout.write(admission.action + "\\n");
  // Keep the owner alive long enough to prevent another generation stealing it.
  if (admission.action === "resume") await new Promise(r => setTimeout(r, 550));
  process.exit(0);
}
process.stderr.write("Unexpected worker action: " + admission.action);
process.exit(42);
`;

function runWorker(mode: string, payload: ReturnType<typeof createPayload>) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolvePromise, reject) => {
    const child = spawn(process.execPath, [worker], {
      cwd: dir, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, NODE_ENV: "test", NOTION_MCP_IDEMPOTENCY_STATE_PATH: ledgerPath,
        NOTIONNOW_RESUME_DEPLOYMENT_SHA256: "a".repeat(64),
        NOW_TEST_PAYLOAD: JSON.stringify(payload), NOW_TEST_MODE: mode },
    });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    let killedAtBoundary = false;
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (mode === "crash" && stdout.includes("STARTED_BEFORE_CRASH") && !killedAtBoundary) {
        killedAtBoundary = true;
        child.kill("SIGKILL");
      }
    });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    // On Windows, exit can precede stdio pipe closure and leave file handles open.
    // Wait for close before the afterEach fixture deletes its temporary state.
    child.once("close", (code) => resolvePromise({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "notionnow-os-worker-"));
  ledgerPath = join(dir, "ledger.json");
  worker = join(dir, "worker.mjs");
  process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH = ledgerPath;
  process.env.NOTIONNOW_RESUME_DEPLOYMENT_SHA256 = "a".repeat(64);
  // The source is JavaScript-compatible apart from one typed parameter list.
  // Verify and strip exactly that signature for the isolated OS-process probe.
  const original = await readFile(sourceModule, "utf8");
  const typed = "markDownstreamAttempt(context, itemIndex: number | undefined = undefined, itemPayload: unknown = undefined)";
  expect(original).toContain(typed);
  const outputText = original.replace(typed, "markDownstreamAttempt(context, itemIndex = undefined, itemPayload = undefined)")
    .replace('from "./admission-deadline.js"', 'from "./admission-deadline-child.mjs"')
    .replace('from "./windows-mutex.js"', 'from "./windows-mutex-child.mjs"');
  expect(outputText).toContain('from "./admission-deadline-child.mjs"');
  // OS workers execute the exact compiled module from this source build.
  const compiledDeadline = await readFile(deadlineBuildModule, "utf8");
  await writeFile(join(dir, "admission-deadline-child.mjs"), compiledDeadline);
  await writeFile(join(dir, "windows-mutex-child.mjs"), await readFile(windowsMutexModule, "utf8"));
  await writeFile(join(dir, "protected-idempotency-child.mjs"), outputText);
  await writeFile(worker, source);
});
afterEach(async () => {
  if (priorPath === undefined) delete process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH;
  else process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH = priorPath;
  if (priorIdentity === undefined) delete process.env.NOTIONNOW_RESUME_DEPLOYMENT_SHA256;
  else process.env.NOTIONNOW_RESUME_DEPLOYMENT_SHA256 = priorIdentity;
  // Windows may transiently retain a file handle after the exact child closes.
  // fs.rm only retries EBUSY/EPERM/ENOTEMPTY; assertions remain unchanged.
  await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

describe("native Windows process-boundary crash and fencing", () => {
  it("derives recovery provenance from immutable runtime manifest bytes rather than only an environment override", async () => {
    const root = join(dir, "runtime");
    const nested = join(root, "node_modules", "notion-mcp-server", "build", "dispatch");
    const manifests = join(root, "releases");
    await mkdir(nested, { recursive: true });
    await mkdir(manifests, { recursive: true });
    const manifestFile = join(manifests, "active-release.json");
    const source = JSON.stringify({ source_sha: "a".repeat(40),
      package_source_sha: "b".repeat(40), package_tarball_sha256: "c".repeat(64) });
    await writeFile(manifestFile, source);
    const modulePath = join(nested, "protected-idempotency-child.mjs");
    await writeFile(modulePath, await readFile(join(dir, "protected-idempotency-child.mjs")));
    await writeFile(join(nested, "admission-deadline-child.mjs"),
      await readFile(join(dir, "admission-deadline-child.mjs")));
    await writeFile(join(nested, "windows-mutex-child.mjs"),
      await readFile(join(dir, "windows-mutex-child.mjs")));
    // A caller-supplied test SHA cannot override an existing native manifest.
    process.env.NOTIONNOW_RESUME_DEPLOYMENT_SHA256 = "f".repeat(64);
    const native = await import(pathToFileURL(modulePath).href);
    const payload = createPayload();
    const initial = await native.beginIdempotentRequest("set_page_title", payload, payload.idempotency_key);
    expect(initial.action).toBe("execute");
    const first = JSON.parse(await readFile(ledgerPath, "utf8"));
    const entry = Object.values(first.entries)[0] as any;
    expect(entry.resume_deployment_sha256).toBe(createHash("sha256").update(source).digest("hex"));
    entry.owner_pid = 2147483601;
    entry.owner_instance = "dead-prior-release";
    await writeFile(ledgerPath, JSON.stringify(first));
    await writeFile(manifestFile, JSON.stringify({ source_sha: "a".repeat(40),
      package_source_sha: "d".repeat(40), package_tarball_sha256: "c".repeat(64) }));
    const second = await native.beginIdempotentRequest("set_page_title",
      { ...payload, resume_pending: true }, payload.idempotency_key);
    expect(second).toMatchObject({ action: "indeterminate",
      error: { code: "resume_reconciliation_required" } });
  });

  it("never auto-resumes an item started by a terminated OS child before terminal checkpoint", async () => {
    const payload = createPayload();
    const old = await runWorker("crash", payload);
    expect(old.stdout).toBe("STARTED_BEFORE_CRASH");
    expect(old.code).not.toBe(0);
    const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
    const entry = Object.values(ledger.entries)[0] as any;
    expect(entry.item_progress["0"].status).toBe("started");
    expect(JSON.parse(await readFile(join(dir, "provider-effect.json"), "utf8")))
      .toEqual({ dispatched: [0] });
    expect(entry.owner_pid).not.toBe(process.pid);
    const attempted = await beginIdempotentRequest("set_page_title",
      { ...payload, resume_pending: true }, payload.idempotency_key);
    expect(attempted).toMatchObject({ action: "indeterminate",
      error: { code: "resume_reconciliation_required" } });
    expect(entry.item_progress["1"]).toBeUndefined();
  });

  it("allows exactly one competing new OS process to take a dead owner's epoch", async () => {
    const payload = createPayload();
    const admission = await beginIdempotentRequest("set_page_title", payload, payload.idempotency_key);
    if (admission.action !== "execute") throw new Error("initial admission failed");
    await markDownstreamAttempt(admission.context, 0, payload.items[0]);
    await recordItemOutcome(admission.context, 0, { index: 0, ok: true, data: { value: 1 } });
    const before = JSON.parse(await readFile(ledgerPath, "utf8"));
    const entry = Object.values(before.entries)[0] as any;
    entry.owner_pid = 2147483601;
    entry.owner_instance = "dead-original-worker";
    await writeFile(ledgerPath, JSON.stringify(before));
    const result = await Promise.all([runWorker("contend", payload), runWorker("contend", payload)]);
    expect(result.every((r) => r.code === 0)).toBe(true);
    expect(result.map((r) => r.stdout).sort()).toEqual(["indeterminate", "resume"]);
    const latest = JSON.parse(await readFile(ledgerPath, "utf8"));
    const current = Object.values(latest.entries)[0] as any;
    expect(current.owner_epoch).toBe(2);
    expect(current.state).toBe("pending");
    expect(current.item_progress["0"].status).toBe("settled");
    expect(current.item_progress["1"]).toBeUndefined();
  });
});
