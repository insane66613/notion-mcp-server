// Windows interprocess ledger mutex. No mutable lock pathname is ever removed.
// The PowerShell helper owns a named Windows kernel mutex on ONE OS thread.
// Crash/pipe closure ends the helper and releases kernel ownership. The JSON
// ledger still rejects unknown provider outcomes on subsequent admissions.
// @ts-nocheck
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

const HELPER = "$ErrorActionPreference='Stop'\n$mutex=$null\n$owned=$false\n$hasWitness=$false\n$witnessFile=$null\n$witnessContents=$null\ntry {\n  $init=[Console]::In.ReadLine()\n  if($null -eq $init -or -not $init.StartsWith('INIT ')){\n    [Console]::Out.WriteLine('ERROR bad-init'); exit 31\n  }\n  $config=$init.Substring(5)|ConvertFrom-Json -Depth 3\n  $name=[string]$config.name\n  $witnessFile=[string]$config.intent\n  if($name -cnotmatch '^Global\\\\SanityCloud-NotionAwkoy-[a-f0-9]{40}$' -or\n     -not [IO.Path]::IsPathFullyQualified($witnessFile) -or\n     -not $witnessFile.EndsWith('.mutex-intent',[StringComparison]::OrdinalIgnoreCase)){\n    [Console]::Out.WriteLine('ERROR bad-init'); exit 31\n  }\n  $mutex=[System.Threading.Mutex]::new($false,$name)\n  [Console]::Out.WriteLine('READY')\n  while($null -ne ($line=[Console]::In.ReadLine())){\n    if($line -ceq 'ACQUIRE'){\n      if($owned){[Console]::Out.WriteLine('ERROR already-held');continue}\n      try {\n        if(-not $mutex.WaitOne(9500)){[Console]::Out.WriteLine('TIMEOUT');continue}\n        $owned=$true\n      }catch [System.Threading.AbandonedMutexException]{\n        $owned=$true\n        $mutex.ReleaseMutex();$owned=$false\n        [Console]::Out.WriteLine('HOLD_ABANDONED')\n        continue\n      }\n      try {\n        # Only the mutex holder may create/clear the durable witness.\n        # A crash leaves it behind. Never auto-discard a prior witness.\n        if([IO.File]::Exists($witnessFile)){\n          [Console]::Out.WriteLine('HOLD_UNRECONCILED')\n          $mutex.ReleaseMutex();$owned=$false\n          continue\n        }\n        $witnessContents=([guid]::NewGuid().ToString('N'))+' '+$PID\n        $content=[Text.Encoding]::UTF8.GetBytes($witnessContents)\n        $handle=[IO.File]::Open($witnessFile,[IO.FileMode]::CreateNew,\n          [IO.FileAccess]::Write,[IO.FileShare]::None)\n        try{\n          $handle.Write($content,0,$content.Length)\n          $handle.Flush($true)\n        }finally{$handle.Dispose()}\n        $hasWitness=$true\n        [Console]::Out.WriteLine('ACQUIRED')\n      }catch {\n        # An uncertain creation must be reconciled rather than deleted.\n        if($owned){$mutex.ReleaseMutex();$owned=$false}\n        [Console]::Out.WriteLine('HOLD_WITNESS_IO')\n      }\n    }elseif($line -ceq 'RELEASE'){\n      if(-not $owned -or -not $hasWitness){\n        [Console]::Out.WriteLine('ERROR not-held');continue\n      }\n      try{\n        if([IO.File]::ReadAllText($witnessFile) -cne $witnessContents){\n          [Console]::Out.WriteLine('HOLD_WITNESS_CHANGED')\n          $mutex.ReleaseMutex();$owned=$false;$hasWitness=$false\n          continue\n        }\n        # A positive RELEASE arrives only after Node's durable JSON mutation\n        # commits. This deletion occurs while the SAME thread owns the mutex.\n        [IO.File]::Delete($witnessFile)\n        $hasWitness=$false\n        $mutex.ReleaseMutex();$owned=$false\n        [Console]::Out.WriteLine('RELEASED')\n      }catch{\n        # Do not delete a witness or claim successful cleanup on uncertainty.\n        if($owned){$mutex.ReleaseMutex();$owned=$false}\n        $hasWitness=$false\n        [Console]::Out.WriteLine('HOLD_RELEASE_IO')\n      }\n    }elseif($line -ceq 'STOP'){ break }\n    else {[Console]::Out.WriteLine('ERROR unknown')}\n  }\n}catch{\n  [Console]::Out.WriteLine('ERROR helper-failed')\n  exit 32\n}finally{\n  # Unexpected EOF/termination abandons the witness. NO witness removal.\n  if($owned){try{$mutex.ReleaseMutex()}catch{}}\n  if($null -ne $mutex){$mutex.Dispose()}\n}\n";
const WAIT_MS = 10000;
const IDLE_MS = 2000;
const sessions = new Map();
function holdError(code, message) {
  return Object.assign(new Error(message), { code });
}
function mutexName(path) {
  return "Global\\SanityCloud-NotionAwkoy-" +
    createHash("sha256").update(resolve(path).toLowerCase()).digest("hex").slice(0, 40);
}

function spawnSession(name, path) {
  const encoded = Buffer.from(HELPER, "utf16le").toString("base64");
  const child = spawn("pwsh.exe", [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded,
  ], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const session = { name, child, dead: false, error: undefined,
    outstanding: undefined, output: "", stderr: "", held: false,
    localBusy: false, waiters: [], idleTimer: undefined, retiring: false };
  const fail = (error) => {
    if (session.dead) return;
    session.dead = true;
    session.error = error;
    if (session.outstanding) {
      const pending = session.outstanding;
      session.outstanding = undefined;
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    for (const waiter of session.waiters.splice(0)) waiter.reject(error);
    if (sessions.get(name) === session) sessions.delete(name);
  };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    session.output += chunk;
    if (session.output.length > 8192) return fail(holdError(
      "idempotency_mutex_protocol_invalid", "Kernel mutex helper exceeded response bounds."));
    let pos;
    while ((pos = session.output.indexOf("\n")) >= 0) {
      const line = session.output.slice(0, pos).trim();
      session.output = session.output.slice(pos + 1);
      if (!session.outstanding) return fail(holdError(
        "idempotency_mutex_protocol_invalid", "Kernel mutex helper sent an unsolicited response."));
      const pending = session.outstanding;
      session.outstanding = undefined;
      clearTimeout(pending.timer);
      pending.resolve(line);
    }
  });
  child.stdin.on("error", (e) => fail(holdError(
    "idempotency_mutex_helper_exit", "Kernel mutex stdin unavailable: " + e.message)));
  child.stderr.on("data", (chunk) => {
    session.stderr = (session.stderr + chunk.toString("utf8")).slice(-1024);
  });
  child.on("error", (e) => fail(holdError(
    "idempotency_mutex_helper_unavailable", "Kernel mutex helper launch failed: " + e.message)));
  child.on("exit", (code) => fail(holdError(
    "idempotency_mutex_helper_exit", "Kernel mutex helper exited: " + code)));
  child.on("close", () => fail(holdError(
    "idempotency_mutex_helper_exit", "Kernel mutex helper pipe closed.")));
  // Keep the child and pipes referenced while a mutex command is pending.
  // Unref here can terminate Node while a security-critical acquisition is
  // still unresolved (unsettled top-level await).
  session.call = (command, timeout = WAIT_MS) => new Promise((res, rej) => {
    if (session.dead || session.outstanding) return rej(session.error ??
      holdError("idempotency_mutex_protocol_invalid", "Kernel mutex command overlap or dead session."));
    const pending = { resolve: res, reject: rej, timer: undefined };
    pending.timer = setTimeout(() => {
      fail(holdError("idempotency_mutex_timeout", "Kernel mutex helper did not respond before deadline."));
      try { child.kill(); } catch {}
    }, timeout);
    pending.timer.unref?.();
    session.outstanding = pending;
    try { child.stdin.write(command + "\n"); }
    catch (e) { fail(holdError("idempotency_mutex_helper_unavailable", e.message)); }
  });
  session.ready = session.call("INIT " + JSON.stringify({ name, intent: path + ".mutex-intent" }));
  session.ready.catch(() => undefined);
  session.retire = () => {
    if (session.dead || session.retiring || session.held || session.localBusy || session.waiters.length) return;
    session.retiring = true;
    if (sessions.get(name) === session) sessions.delete(name);
    try { child.stdin.end("STOP\n"); } catch {}
    setTimeout(() => { try { child.kill(); } catch {} }, 1000).unref?.();
  };
  return session;
}

async function obtainSession(name, path) {
  let session = sessions.get(name);
  if (!session || session.dead) {
    session = spawnSession(name, path);
    sessions.set(name, session);
  }
  const init = await session.ready;
  if (init !== "READY" || session.dead) throw holdError(
    "idempotency_mutex_helper_unavailable", "Kernel mutex initialization failed.");
  return session;
}

export async function acquireWindowsLedgerMutex(path, admissionDeadlineAt = 0) {
  if (process.platform !== "win32") throw holdError(
    "idempotency_mutex_unsupported_platform", "Windows kernel mutex requires Windows.");
  const name = mutexName(path);
  const session = await obtainSession(name, path);
  if (session.idleTimer) { clearTimeout(session.idleTimer); session.idleTimer = undefined; }
  let releasePosition;
  let cancelled = false;
  let enteredSlot = false;
  let ownsHelperCommand = false;
  const slot = new Promise((res) => { releasePosition = res; });
  const prior = session.lastSlot ?? Promise.resolve();
  session.lastSlot = slot;
  try {
    const maxWait = Math.max(1, Math.min(WAIT_MS, admissionDeadlineAt
      ? admissionDeadlineAt - Date.now() : WAIT_MS));
    await Promise.race([
      prior,
      new Promise((_, reject) => setTimeout(() => {
        cancelled = true;
        reject(holdError("idempotency_lock_timeout", "Kernel mutex local queue expired."));
      }, maxWait).unref?.()),
    ]);
    enteredSlot = true;
    if (cancelled || (admissionDeadlineAt && Date.now() >= admissionDeadlineAt))
      throw holdError("idempotency_lock_timeout", "Kernel mutex admission expired.");
    if (session.dead) throw session.error;
    session.localBusy = true;
    ownsHelperCommand = true;
    const response = await session.call("ACQUIRE", maxWait);
    if (response !== "ACQUIRED") {
      if (response === "HOLD_UNRECONCILED" || response === "HOLD_ABANDONED" ||
          response === "HOLD_WITNESS_IO" || response === "HOLD_WITNESS_CHANGED") {
        throw holdError("idempotency_mutex_reconciliation_required",
          "Previous kernel mutex owner or durable witness requires independent reconciliation: " + response);
      }
      throw holdError("idempotency_lock_timeout",
        "Kernel mutex acquisition refused: " + response);
    }
    session.held = true;
    if (session.dead) throw session.error;
    return async () => {
      try {
        if (session.dead) throw session.error;
        const answer = await session.call("RELEASE");
        if (answer !== "RELEASED") throw holdError(
          "idempotency_mutex_release_hold", "Kernel mutex release not verified.");
        session.held = false;
      } finally {
        session.localBusy = false;
        releasePosition();
        if (!session.held && !session.dead) {
          session.idleTimer = setTimeout(() => session.retire(), IDLE_MS);
          session.idleTimer.unref?.();
        }
      }
    };
  } catch (e) {
    // A queued waiter may time out while another request still owns this
    // process's helper. Never kill that owner's mutex or let a later waiter
    // skip the queue: pass the slot only after the prior holder releases.
    if (ownsHelperCommand) session.localBusy = false;
    if (enteredSlot) releasePosition();
    else void prior.then(releasePosition, releasePosition);
    if (ownsHelperCommand && (session.held || session.dead)) {
      try { session.child.kill(); } catch {}
      if (sessions.get(name) === session) sessions.delete(name);
    }
    throw e;
  }
}

export const _windowsMutexTest = { mutexName,
  helperPid: (path) => sessions.get(mutexName(path))?.child?.pid ?? null,
};
