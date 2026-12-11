// Fail closed unless this Node worker has the approved SCM virtual-service TokenUser.
import { execFileSync } from "node:child_process";
const SID = /^S-1-5-80-(?:[0-9]{1,10}-){4}[0-9]{1,10}$/;
const WHOAMI = "C:\\Windows\\System32\\whoami.exe";

export function parseWorkerServiceUserSid(text: string): string | undefined {
  if (typeof text !== "string" || text.length > 2048) return undefined;
  const matches = text.match(/S-1-5-80-(?:[0-9]{1,10}-){4}[0-9]{1,10}/g);
  return matches?.length === 1 && SID.test(matches[0]!) ? matches[0] : undefined;
}
export function assertWorkerServiceTokenUser(approvedSid: string): void {
  if (process.platform !== "win32" || !SID.test(approvedSid))
    throw Error("SCM worker identity not approved");
  try {
    const output = execFileSync(WHOAMI, ["/user", "/fo", "csv", "/nh"], {
      encoding: "utf8", windowsHide: true, shell: false, timeout: 2000,
      maxBuffer: 2048, env: { SystemRoot: process.env.SystemRoot },
    });
    if (parseWorkerServiceUserSid(output) !== approvedSid)
      throw Error("SCM worker identity refused");
  } catch { throw Error("SCM worker identity refused"); }
}
