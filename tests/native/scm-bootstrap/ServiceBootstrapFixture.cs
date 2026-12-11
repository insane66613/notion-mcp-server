using System;
using System.Threading;

namespace NotionAwkoy.ProtectedMutation.Qa;

internal static class ServiceBootstrapFixture
{
    public static int Main()
    {
        if (ServiceProgram.Main(new[] { "--console", "--force" }) != 64)
            throw new InvalidOperationException("CLI arguments must not enable SCM");
        bool ready = false;
        bool refused = false;
        try
        {
            ProtectedServiceBootstrap.RunAsync(_ => ready = true, CancellationToken.None)
                .GetAwaiter().GetResult();
        }
        catch (InvalidOperationException error) when (
            error.Message == "native operator receipt unavailable")
        {
            refused = true;
        }
        if (!refused) throw new InvalidOperationException("unprovisioned receipt must refuse");
        if (ready) throw new InvalidOperationException("unprovisioned bootstrap announced ready");
        if (ServiceProgram.Main(Array.Empty<string>()) != 1)
            throw new InvalidOperationException("non-SCM process must be refused");
        var folder = Path.Combine(Path.GetTempPath(), "pr39-native-pin-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(folder);
        try
        {
            var source = Path.Combine(folder, "pinned-worker.mjs");
            var moved = source + ".moved";
            File.WriteAllText(source, "pinned original bytes");
            var expected = Convert.ToHexString(
                System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(source))).ToLowerInvariant();
            using (var pins = new NativePinnedPaths())
            {
                pins.PinFile(source, expected);
                var moveRefused = false;
                try { File.Move(source, moved); }
                catch (IOException) { moveRefused = true; }
                catch (UnauthorizedAccessException) { moveRefused = true; }
                if (!moveRefused) throw new InvalidOperationException("pinned worker could be renamed");

                var writeRefused = false;
                try { File.WriteAllText(source, "replacement bytes"); }
                catch (IOException) { writeRefused = true; }
                catch (UnauthorizedAccessException) { writeRefused = true; }
                if (!writeRefused) throw new InvalidOperationException("pinned worker could be overwritten");
                // The BWS resolver and CLI are now held by the same SCM
                // NativePinnedPaths lifetime, not merely hashed then closed.
                foreach (var name in new[] { "bws.exe", "resolve-native-worker-bws.ps1" })
                {
                    var bwsAsset = Path.Combine(folder, name);
                    File.WriteAllText(bwsAsset, "approved native BWS fixture bytes");
                    var bwsHash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(
                        File.ReadAllBytes(bwsAsset))).ToLowerInvariant();
                    pins.PinFile(bwsAsset, bwsHash);
                    var rejectedRename = false;
                    try { File.Move(bwsAsset, bwsAsset + ".replaced"); }
                    catch (IOException) { rejectedRename = true; }
                    catch (UnauthorizedAccessException) { rejectedRename = true; }
                    if (!rejectedRename)
                        throw new InvalidOperationException("pinned BWS artifact replaced before execution");
                }
            }
            File.Move(source, moved);
            if (!File.Exists(moved)) throw new InvalidOperationException("released file could not move");
            using (var invalid = new NativePinnedPaths())
            {
                var rejected = false;
                try { invalid.PinFile(moved, new string('0', 64)); }
                catch (UnauthorizedAccessException) { rejected = true; }
                if (!rejected) throw new InvalidOperationException("wrong release hash accepted");
            }
            var retryDir = Path.Combine(folder, "retry-missing");
            using (var retryPins = new NativePinnedPaths())
            {
                var missingRefused = false;
                try { retryPins.PinDirectory(retryDir); }
                catch (System.ComponentModel.Win32Exception) { missingRefused = true; }
                if (!missingRefused) throw new InvalidOperationException("missing directory was pinned");
                var pinnedHandleField = typeof(NativePinnedPaths).GetField("held",
                    System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)!;
                int CountPinned() => ((System.Collections.ICollection)pinnedHandleField.GetValue(retryPins)!).Count;
                var beforeRetry = CountPinned();
                Directory.CreateDirectory(retryDir);
                retryPins.PinDirectory(retryDir);
                if (CountPinned() != beforeRetry + 1)
                    throw new InvalidOperationException("failed directory pin was not reacquired on retry");
                var pins = (System.Collections.IList)pinnedHandleField.GetValue(retryPins)!;
                var acquired = (System.Runtime.InteropServices.SafeHandle)pins[pins.Count - 1]!;
                if (acquired.IsClosed || acquired.IsInvalid)
                    throw new InvalidOperationException("retry recorded invalid directory handle");
                // A pinned directory alone is not a trusted immutable root.
                var renamed = false;
                try { Directory.Move(retryDir, retryDir + "-moved"); renamed = true; }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
                Console.WriteLine(renamed
                    ? "PIN_ROOT_RENAME_ALLOWED_REQUIRES_OPERATOR_ACL"
                    : "PIN_ROOT_RENAME_REJECTED");
            }
        }
        finally { Directory.Delete(folder, true); }
        var nodeExe = Environment.GetEnvironmentVariable("SC_NATIVE_FIXTURE_NODE")
            ?? throw new InvalidOperationException("QA Node executable unavailable");
        var scriptPath = Path.Combine(Directory.GetCurrentDirectory(),
            "tests", "native", "scm-bootstrap", "exit-after-reply.mjs");
        using (var trustedHandles = new NativePinnedPaths())
        {
            var nodeHash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(
                File.ReadAllBytes(nodeExe))).ToLowerInvariant();
            var scriptHash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(
                File.ReadAllBytes(scriptPath))).ToLowerInvariant();
            trustedHandles.PinFile(nodeExe, nodeHash);
            trustedHandles.PinFile(scriptPath, scriptHash);
            trustedHandles.PinDirectory(Directory.GetCurrentDirectory());
            using (var dead = new StdioWorkerChannel(nodeExe, scriptPath, Directory.GetCurrentDirectory()))
            {
            var reply = dead.InvokeAsync("S-1-5-80-100-200-300-400-500",
                System.Text.Encoding.UTF8.GetBytes("{}"), CancellationToken.None)
                .GetAwaiter().GetResult();
            if (reply.Length < 3) throw new InvalidOperationException("fake framed reply absent");
            if (!SpinWait.SpinUntil(() => !dead.CanSend, TimeSpan.FromSeconds(3)))
                throw new InvalidOperationException("exited worker incorrectly has send authority");
            var announced = false;
            var refusedDeadWorker = false;
            try { ProtectedServiceBootstrap.ConfirmReady(() => dead.CanSend,
                _ => announced = true, CancellationToken.None); }
            catch (InvalidOperationException) { refusedDeadWorker = true; }
            if (!refusedDeadWorker || announced)
                throw new InvalidOperationException("dead worker incorrectly caused SCM readiness");
            }
        }
        // Simulate worker death between an earlier liveness check and SCM
        // transition. The SCM-owned callback checks the predicate inside
        // the transition instead of trusting its predecessor's observation.
        var checks = 0;
        var raceReady = false;
        var raceRefused = false;
        try
        {
            ProtectedServiceBootstrap.ConfirmReady(
                () => Interlocked.Increment(ref checks) == 1,
                live => { if (!live()) throw new InvalidOperationException("worker exited"); raceReady = true; },
                CancellationToken.None);
        }
        catch (InvalidOperationException) { raceRefused = true; }
        if (!raceRefused || raceReady || checks < 2)
            throw new InvalidOperationException("ready callback accepted worker death race");
        var approved = new ApprovedWorkerRuntime(new string('1', 40),
            "S-1-5-80-100-200-300-400-500", "S-1-5-80-600-700-800-900-1000",
            "node", new string('a', 64), "script", new string('b', 64),
            "working", new string('2', 64), new string('3', 64));
        var challenge = new string('a', 64);
        var stamped = System.Text.Json.JsonSerializer.SerializeToUtf8Bytes(new {
            version=1,kind="native_bootstrap_verified",source_sha=new string('1',40),
            ledger_sha256=new string('2',64),credential_receipt_sha256=new string('3',64),
            challenge,worker_epoch=new string('4',32),exclusive_native_worker=true
        });
        var epoch = ProtectedServiceBootstrap.VerifyProbeReply(stamped, approved, challenge);
        if (epoch != new string('4', 32)) throw new InvalidOperationException("worker epoch proof missing");
        var replayRefused = false;
        try { ProtectedServiceBootstrap.VerifyProbeReply(stamped, approved, new string('b',64), epoch); }
        catch (InvalidOperationException) { replayRefused = true; }
        if (!replayRefused) throw new InvalidOperationException("replayed challenge accepted");
        var epochRefused = false;
        try { ProtectedServiceBootstrap.VerifyProbeReply(stamped, approved, challenge, new string('5',32)); }
        catch (InvalidOperationException) { epochRefused = true; }
        if (!epochRefused) throw new InvalidOperationException("changed worker epoch accepted");
        Console.WriteLine("NATIVE_SCM_BOOTSTRAP_FIXTURE_PASS=13");
        return 0;
    }
}
