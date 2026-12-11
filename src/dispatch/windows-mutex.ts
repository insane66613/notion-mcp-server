// Windows interprocess ledger mutex. No mutable lock pathname is ever removed.
// The PowerShell helper owns a named Windows kernel mutex on ONE OS thread.
// Crash/pipe closure ends the helper and releases kernel ownership. The JSON
// ledger still rejects unknown provider outcomes on subsequent admissions.
// @ts-nocheck
import { spawn } from "node:child_process";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";

const HELPER = "$ErrorActionPreference='Stop'\n$native=@'\nusing System;\nusing System.Runtime.InteropServices;\nusing Microsoft.Win32.SafeHandles;\npublic static class NotionWitnessHandle {\n    [DllImport(\"kernel32.dll\", CharSet=CharSet.Unicode, SetLastError=true, EntryPoint=\"CreateFileW\")]\n    public static extern SafeFileHandle CreateFile(string path,uint access,uint share,IntPtr security,uint creation,uint flags,IntPtr template);\n    [StructLayout(LayoutKind.Sequential)] public struct Disposition {\n        [MarshalAs(UnmanagedType.Bool)] public bool DeleteFile;\n    }\n    [DllImport(\"kernel32.dll\",SetLastError=true)]\n    public static extern bool SetFileInformationByHandle(SafeFileHandle handle,int kind,ref Disposition disposition,int size);\n}\n'@\nAdd-Type -TypeDefinition $native\n$mutex=$null\n$owned=$false\n$hasWitness=$false\n$witnessFile=$null\n$witnessContents=$null\n$witnessHandle=$null\n$witnessStream=$null\ntry {\n  $init=[Console]::In.ReadLine()\n  if($null -eq $init -or -not $init.StartsWith('INIT ')){\n    [Console]::Out.WriteLine('ERROR bad-init'); exit 31\n  }\n  $config=$init.Substring(5)|ConvertFrom-Json -Depth 3\n  $name=[string]$config.name\n  $witnessFile=[string]$config.intent\n  if($name -cnotmatch '^Global\\\\SanityCloud-NotionAwkoy-[a-f0-9]{40}$' -or\n     -not [IO.Path]::IsPathFullyQualified($witnessFile) -or\n     -not $witnessFile.EndsWith('.mutex-intent',[StringComparison]::OrdinalIgnoreCase)){\n    [Console]::Out.WriteLine('ERROR bad-init'); exit 31\n  }\n  $mutex=[System.Threading.Mutex]::new($false,$name)\n  [Console]::Out.WriteLine('READY')\n  while($null -ne ($line=[Console]::In.ReadLine())){\n    if($line -ceq 'ACQUIRE'){\n      if($owned){[Console]::Out.WriteLine('ERROR already-held');continue}\n      if($hasWitness){[Console]::Out.WriteLine('HOLD_PENDING_ACK');continue}\n      try {\n        if(-not $mutex.WaitOne(9500)){[Console]::Out.WriteLine('TIMEOUT');continue}\n        $owned=$true\n      }catch [System.Threading.AbandonedMutexException]{\n        $owned=$true\n        # Abandonment is a one-shot OS signal. Seal durable HOLD evidence\n        # before releasing ownership so second/third admissions cannot advance\n        # after an interrupted post-disposition/pre-ACK release.\n        try {\n          if(-not [IO.File]::Exists($witnessFile)){\n            $stamp=[Text.Encoding]::UTF8.GetBytes(\n              ('ABANDONED '+[guid]::NewGuid().ToString('N')+' '+$PID))\n            $hold=[IO.File]::Open($witnessFile,[IO.FileMode]::CreateNew,\n              [IO.FileAccess]::Write,[IO.FileShare]::None)\n            try{$hold.Write($stamp,0,$stamp.Length);$hold.Flush($true)}\n            finally{$hold.Dispose()}\n          }\n          $mutex.ReleaseMutex();$owned=$false\n          [Console]::Out.WriteLine('HOLD_ABANDONED')\n        }catch{\n          if($owned){$mutex.ReleaseMutex();$owned=$false}\n          [Console]::Out.WriteLine('HOLD_ABANDONMENT_UNSEALED')\n        }\n        continue\n      }\n      try {\n        # Only the mutex holder may create/clear the durable witness.\n        # A crash leaves it behind. Never auto-discard a prior witness.\n        if([IO.File]::Exists($witnessFile)){\n          [Console]::Out.WriteLine('HOLD_UNRECONCILED')\n          $mutex.ReleaseMutex();$owned=$false\n          continue\n        }\n        $witnessContents=([guid]::NewGuid().ToString('N'))+' '+$PID\n        $content=[Text.Encoding]::UTF8.GetBytes($witnessContents)\n        # DELETE access is requested on this exact opened object. No name\n        # lookup is used to delete the witness at release.\n        $witnessHandle=[NotionWitnessHandle]::CreateFile($witnessFile,\n          ([uint32]3221291008),[uint32]0,[IntPtr]::Zero,[uint32]1,\n          [uint32]0x00200000,[IntPtr]::Zero)\n        if($witnessHandle.IsInvalid){\n          throw ('CreateFile failed: '+[Runtime.InteropServices.Marshal]::GetLastWin32Error())\n        }\n        $witnessStream=[IO.FileStream]::new($witnessHandle,[IO.FileAccess]::ReadWrite)\n        $witnessStream.Write($content,0,$content.Length)\n        $witnessStream.Flush($true)\n        $hasWitness=$true\n        [Console]::Out.WriteLine('ACQUIRED')\n      }catch {\n        # An uncertain creation must be reconciled rather than deleted.\n        if($owned){$mutex.ReleaseMutex();$owned=$false}\n        [Console]::Out.WriteLine('HOLD_WITNESS_IO')\n      }\n    }elseif($line -ceq 'RELEASE'){\n      if(-not $owned -or -not $hasWitness){\n        [Console]::Out.WriteLine('ERROR not-held');continue\n      }\n      # COMMIT has already finished in Node, but do not delete the only\n      # durable crash witness until Node positively receives this response.\n      # A later contender sees the witness and refuses admission meanwhile.\n      try{\n        # Retain the kernel mutex until ACK has finished cleanup. This\n        # prevents competitors from observing an in-flight release witness.\n        [Console]::Out.WriteLine('RELEASED_PENDING_ACK')\n      }catch{\n        [Console]::Out.WriteLine('HOLD_RELEASE_IO')\n      }\n    }elseif($line -ceq 'ACK'){\n      if(-not $owned -or -not $hasWitness -or\n         $null -eq $witnessStream -or $null -eq $witnessHandle){\n        [Console]::Out.WriteLine('ERROR not-pending-ack');continue\n      }\n      try{\n        # ACK means Node already observed RELEASED_PENDING_ACK. Delete the\n        # ORIGINAL object using the retained exclusive DELETE-capable handle,\n        # never a second pathname lookup.\n        $disposition=[NotionWitnessHandle+Disposition]::new()\n        $disposition.DeleteFile=$true\n        $ok=[NotionWitnessHandle]::SetFileInformationByHandle(\n          $witnessHandle,4,[ref]$disposition,\n          [Runtime.InteropServices.Marshal]::SizeOf($disposition))\n        if(-not $ok){\n          throw ('Handle disposition failed: '+[Runtime.InteropServices.Marshal]::GetLastWin32Error())\n        }\n        $witnessStream.Dispose();$witnessStream=$null\n        $witnessHandle.Dispose();$witnessHandle=$null\n        $hasWitness=$false\n        $mutex.ReleaseMutex();$owned=$false\n        [Console]::Out.WriteLine('ACKED')\n      }catch{\n        [Console]::Out.WriteLine('HOLD_ACK_IO')\n      }\n    }elseif($line -ceq 'STOP'){ break }\n    else {[Console]::Out.WriteLine('ERROR unknown')}\n  }\n}catch{\n  [Console]::Out.WriteLine('ERROR helper-failed')\n  exit 32\n}finally{\n  # Unexpected EOF/termination abandons the witness. NO witness removal.\n  # A failure or unexpected EOF disposes the handle without deletion\n  # disposition. Its durable witness remains for manual reconciliation.\n  if($null -ne $witnessStream){try{$witnessStream.Dispose()}catch{}}\n  if($null -ne $witnessHandle){try{$witnessHandle.Dispose()}catch{}}\n  if($owned){try{$mutex.ReleaseMutex()}catch{}}\n  if($null -ne $mutex){$mutex.Dispose()}\n}\n";
const POWERSHELL_EXE = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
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

async function canonicalLedgerIdentity(path) {
  const full = resolve(path);
  const parent = dirname(full);
  await mkdir(parent, { recursive: true });
  const resolvedParent = await realpath(parent);
  if (resolvedParent.toLowerCase() !== parent.toLowerCase()) {
    throw holdError("idempotency_ledger_alias_unsupported",
      "Ledger parent is a symlink, junction, or alias; use its canonical trusted path.");
  }
  try {
    const st = await lstat(full);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) {
      throw holdError("idempotency_ledger_alias_unsupported",
        "Ledger must be a regular, uniquely linked, non-reparse file.");
    }
    const physical = await realpath(full);
    if (physical.toLowerCase() !== full.toLowerCase()) {
      throw holdError("idempotency_ledger_alias_unsupported",
        "Ledger file resolves to a different pathname.");
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return full;
}

function spawnSession(name, path) {
  const encoded = Buffer.from(HELPER, "utf16le").toString("base64");
  const child = spawn(POWERSHELL_EXE, [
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

async function verifiedRelease(session) {
  if (session.dead) throw session.error;
  const released = await session.call("RELEASE");
  if (released !== "RELEASED_PENDING_ACK") throw holdError(
    "idempotency_mutex_release_hold", "Mutex release was not positively observed.");
  // The mutex and its original witness are both retained until this ACK.
  // A crash before ACK leaves an abandoned mutex and a durable witness.
  const acknowledged = await session.call("ACK");
  if (acknowledged !== "ACKED") throw holdError(
    "idempotency_mutex_release_hold",
    "Witness acknowledgment was not verified; reconciliation is required.");
  session.held = false;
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
  const canonical = await canonicalLedgerIdentity(path);
  const name = mutexName(canonical);
  const session = await obtainSession(name, canonical);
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
    const remaining = Math.max(0, admissionDeadlineAt
      ? admissionDeadlineAt - Date.now() : WAIT_MS);
    if (remaining === 0) throw holdError(
      "idempotency_lock_timeout", "Absolute ledger admission deadline expired.");
    if (session.held) throw holdError(
      "idempotency_mutex_reconciliation_required",
      "Previous helper lease has not been positively released.");
    const response = await session.call("ACQUIRE", Math.min(WAIT_MS, remaining));
    if (response !== "ACQUIRED") {
      if (response === "HOLD_UNRECONCILED" || response === "HOLD_ABANDONED" ||
          response === "HOLD_WITNESS_IO" || response === "HOLD_WITNESS_CHANGED" ||
          response === "HOLD_ABANDONMENT_UNSEALED" || response === "HOLD_PENDING_ACK") {
        throw holdError("idempotency_mutex_reconciliation_required",
          "Previous kernel mutex owner or durable witness requires independent reconciliation: " + response);
      }
      throw holdError("idempotency_lock_timeout",
        "Kernel mutex acquisition refused: " + response);
    }
    session.held = true;
    if (session.dead) throw session.error;
    // The queue or native helper can outlive the early canonical check.
    // Do not let a late ACQUIRED or substituted ledger namespace authorize
    // the subsequent path-based read/write. Cleanup is verified while held.
    let invalidAdmission;
    try {
      if (admissionDeadlineAt && Date.now() >= admissionDeadlineAt) {
        throw holdError("idempotency_lock_timeout",
          "Absolute ledger admission deadline expired after kernel acquisition.");
      }
      const nowCanonical = await canonicalLedgerIdentity(canonical);
      if (nowCanonical.toLowerCase() !== canonical.toLowerCase()) {
        throw holdError("idempotency_ledger_alias_unsupported",
          "Ledger identity changed after mutex acquisition.");
      }
      if (admissionDeadlineAt && Date.now() >= admissionDeadlineAt) {
        throw holdError("idempotency_lock_timeout",
          "Ledger path attestation outlived absolute admission deadline.");
      }
    } catch (e) { invalidAdmission = e; }
    if (invalidAdmission) {
      try { await verifiedRelease(session); }
      catch {
        throw holdError("idempotency_mutex_reconciliation_required",
          "Late acquisition cleanup is uncertain and requires reconciliation.");
      }
      throw invalidAdmission;
    }
    return async () => {
      try {
        await verifiedRelease(session);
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
