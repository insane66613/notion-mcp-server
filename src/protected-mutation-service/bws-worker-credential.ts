// SCM worker-only BWS retrieval. The gateway never receives a BWS credential.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

const SHA = /^[a-f0-9]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const KEY = /^[A-Za-z0-9_.-]{1,96}$/;
const POWERSHELL = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
export type WorkerBwsCredentialSpec = Readonly<{
  secretId: string; projectId: string; secretKey: string;
  cliFile: string; cliSha256: string; resolverFile: string;
  resolverSha256: string; machineTokenDpapiFile: string;
  machineTokenDpapiSha256: string; powershellSha256: string;
}>;
const hash = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
function absoluteFile(file: string, maxBytes: number): Buffer {
  if (typeof file !== "string" || !path.win32.isAbsolute(file))
    throw Error("worker BWS path is not absolute");
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1 || stat.size > maxBytes ||
      realpathSync.native(file).toLowerCase() !== path.win32.normalize(file).toLowerCase())
    throw Error("worker BWS file identity refused");
  return readFileSync(file);
}
export function validateWorkerBwsSpec(spec: WorkerBwsCredentialSpec): void {
  if (!spec || !UUID.test(spec.secretId) || !UUID.test(spec.projectId) ||
      !KEY.test(spec.secretKey) || !SHA.test(spec.cliSha256) ||
      !SHA.test(spec.resolverSha256) || !SHA.test(spec.machineTokenDpapiSha256) ||
      !SHA.test(spec.powershellSha256))
    throw Error("worker BWS approval metadata invalid");
  for (const file of [spec.cliFile, spec.resolverFile, spec.machineTokenDpapiFile]) {
    if (typeof file !== "string" || !path.win32.isAbsolute(file))
      throw Error("worker BWS path is not absolute");
  }
  if (!spec.machineTokenDpapiFile.toLowerCase().endsWith(".dpapi") ||
      spec.cliFile.toLowerCase() === spec.resolverFile.toLowerCase() ||
      spec.machineTokenDpapiFile.toLowerCase() === spec.resolverFile.toLowerCase())
    throw Error("worker BWS artifact roles overlap");
}
export function parseWorkerBwsCredential(stdout: string, tokenSha256: string): string {
  if (!SHA.test(tokenSha256) || typeof stdout !== "string" || stdout.length > 2048)
    throw Error("worker BWS credential rejected");
  const secret = stdout.trim();
  if (secret.length < 21 || secret.length > 1024 || /[\r\n\u0000]/.test(secret) ||
      hash(Buffer.from(secret, "utf8")) !== tokenSha256)
    throw Error("worker BWS credential rejected");
  return secret;
}
function invoke(script: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {};
    for (const name of ["SystemRoot", "WINDIR", "ProgramFiles", "USERPROFILE", "TEMP", "TMP", "PATH"])
      if (process.env[name]) env[name] = process.env[name];
    // BWS_ACCESS_TOKEN and any Notion token MUST NOT be inherited by this process.
    execFile(POWERSHELL, ["-NoProfile", "-NonInteractive", "-File", script, ...args],
      { encoding: "utf8", windowsHide: true, shell: false, timeout: 20000,
        maxBuffer: 8192, env }, (err, stdout) => {
        if (err) { reject(Error("worker BWS resolution refused")); return; }
        resolve(stdout.toString());
      });
  });
}
export async function resolveWorkerBwsCredential(
  spec: WorkerBwsCredentialSpec, tokenSha256: string,
): Promise<string> {
  if (process.platform !== "win32") throw Error("worker BWS is Windows service only");
  validateWorkerBwsSpec(spec);
  if (process.env.BWS_ACCESS_TOKEN || process.env.NOTION_TOKEN || process.env.NOTION_API_KEY)
    throw Error("inherited credential environment refused");
  if (hash(absoluteFile(POWERSHELL, 128 * 1024 * 1024)) !== spec.powershellSha256 ||
      hash(absoluteFile(spec.cliFile, 128 * 1024 * 1024)) !== spec.cliSha256 ||
      hash(absoluteFile(spec.resolverFile, 64 * 1024)) !== spec.resolverSha256)
    throw Error("worker BWS approved binary changed");
  // The ciphertext is not decrypted by Node, but must be the same immutable
  // file that the native parent pinned before creating this worker process.
  // The native SCM parent holds no-write/no-delete handles for all three BWS
  // artifacts throughout the worker lifetime; see ServiceProgram.cs.
  if (hash(absoluteFile(spec.machineTokenDpapiFile, 32 * 1024)) !==
      spec.machineTokenDpapiSha256) throw Error("worker BWS ciphertext changed");
  const output = await invoke(spec.resolverFile, [
    "-SecretId", spec.secretId, "-ProjectId", spec.projectId,
    "-SecretKey", spec.secretKey, "-BwsExe", spec.cliFile,
    "-TokenFile", spec.machineTokenDpapiFile,
  ]);
  return parseWorkerBwsCredential(output, tokenSha256);
}
