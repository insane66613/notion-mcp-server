import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseWorkerBwsCredential, resolveWorkerBwsCredential,
  validateWorkerBwsSpec, type WorkerBwsCredentialSpec,
} from "../src/protected-mutation-service/bws-worker-credential.js";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const u1 = "4ce53e98-f5f8-4a44-8c61-c168ee202502";
const u2 = "2346abf3-eceb-4ccf-b1dd-9b97d5678777";
const good: WorkerBwsCredentialSpec = {
  secretId: u1, projectId: u2, secretKey: "SC_NOTIONAWKOY_WORKER_PAT",
  cliFile: "C:\\Pinned\\bws.exe", cliSha256: digest("bws"),
  resolverFile: "C:\\Pinned\\resolver.ps1", resolverSha256: digest("resolver"),
  machineTokenDpapiFile: "C:\\Worker\\machine.dpapi",
  machineTokenDpapiSha256: digest("machine-ciphertext"),
  powershellSha256: digest("powershell"),
};
const credential = "secret_verified_worker_notion_000000";
describe("worker BWS credential boundary", () => {
  it("requires distinct fixed binary/script and exact project and secret identities", () => {
    expect(() => validateWorkerBwsSpec(good)).not.toThrow();
    for (const changes of [
      { secretId: "../../secrets" }, { projectId: "any" },
      { secretKey: "Token With Spaces" }, { cliSha256: "a" },
      { resolverSha256: "A".repeat(64) },
      { machineTokenDpapiSha256: "not-a-hash" },
      { powershellSha256: "malformed" },
      { cliFile: good.resolverFile }, { machineTokenDpapiFile: "relative.dpapi" },
      { machineTokenDpapiFile: "C:\\Worker\\machine.txt" },
    ]) expect(() => validateWorkerBwsSpec({ ...good, ...changes })).toThrow();
  });
  it("accepts only the operator-pinned Notion credential, not arbitrary CLI output", () => {
    expect(parseWorkerBwsCredential(credential + "\n", digest(credential))).toBe(credential);
    for (const output of [
      "", "short", "other-unapproved-worker-credential", credential + "\nsecondline",
      credential + "\u0000", credential.repeat(90), JSON.stringify({value:credential}),
    ]) expect(() => parseWorkerBwsCredential(output, digest(credential))).toThrow();
    expect(() => parseWorkerBwsCredential(credential, digest("different"))).toThrow();
    expect(() => parseWorkerBwsCredential(credential, "ZZ".repeat(32))).toThrow();
  });
  it("refuses inherited BWS access tokens before attempting a resolver", async () => {
    if (process.platform !== "win32") return;
    const prior = process.env.BWS_ACCESS_TOKEN;
    try {
      process.env.BWS_ACCESS_TOKEN = "deliberately-invalid-unit-test";
      await expect(resolveWorkerBwsCredential(good, digest(credential)))
        .rejects.toThrow("inherited credential");
    } finally {
      if (prior === undefined) delete process.env.BWS_ACCESS_TOKEN;
      else process.env.BWS_ACCESS_TOKEN = prior;
    }
  });
  it("refuses unpinned binary bytes without executing BWS", async () => {
    if (process.platform !== "win32") return;
    const folder = mkdtempSync(path.join(tmpdir(), "sc-aw-bws-"));
    try {
      const cli = path.join(folder, "bws.exe");
      const resolver = path.join(folder, "resolver.ps1");
      const tokenFile = path.join(folder, "machine.dpapi");
      writeFileSync(cli, "not-a-bws-executable");
      writeFileSync(resolver, "# mock-powershell");
      writeFileSync(tokenFile, "not-a-real-dpapi-token");
      const powershell = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
      const powershellSha256 = createHash("sha256").update(readFileSync(powershell)).digest("hex");
      const test = { ...good, cliFile:cli, resolverFile:resolver,
        powershellSha256, machineTokenDpapiFile:tokenFile };
      await expect(resolveWorkerBwsCredential(test, digest(credential)))
        .rejects.toThrow("approved binary changed");
    } finally { rmSync(folder, {recursive:true,force:true}); }
  });
});
