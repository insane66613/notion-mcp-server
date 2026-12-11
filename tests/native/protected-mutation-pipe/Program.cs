using System.ComponentModel;
using NotionAwkoy.ProtectedMutation;

// Source-only native fixture: uses a unique disposable name and current user.
// Does not install services, use credentials or assert cross-account isolation.
var sid = NativePipe.CurrentSid();
var passed = 0;
void Check(bool condition, string name) { if (!condition) throw new Exception(name); Console.WriteLine("PASS " + name); passed++; }
string Name() => "SC.NotionAwkoy.QA." + Guid.NewGuid().ToString("N");
using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
var name = Name();
using (var server = NativePipe.CreateServer(name, sid, sid))
{
    try { using var duplicate = NativePipe.CreateServer(name, sid, sid); throw new Exception("duplicate accepted"); }
    catch (Win32Exception) { Check(true, "first instance collision rejected"); }
    var payload = new byte[] { 1, 2, 3, 4 };
    var calls = 0;
    var host = NativePipe.AcceptOneAsync(server, sid, (peer, request, _) => {
        Check(peer == sid && NativePipe.CurrentSid() == sid, "native peer token and revert verified");
        Interlocked.Increment(ref calls); return Task.FromResult(request.Reverse().ToArray());
    }, timeout.Token);
    byte[] result;
    try { result = await NativePipe.CallAsync(name, sid, payload, timeout.Token); }
    catch (Exception clientError) { Console.Error.WriteLine("CLIENT: " + clientError); try { await host; } catch (Exception hostError) { Console.Error.WriteLine("HOST: " + hostError); } throw; }
    await host;
    Check(calls == 1 && result.SequenceEqual(payload.Reverse()), "native bounded request and delivery ACK");
}
name = Name();
using (var server = NativePipe.CreateServer(name, sid, sid))
{
    var calls = 0;
    var host = NativePipe.AcceptOneAsync(server, "S-1-5-18", (_, request, _) => { Interlocked.Increment(ref calls); return Task.FromResult(request); }, timeout.Token);
    try { await NativePipe.CallAsync(name, sid, new byte[] { 1 }, timeout.Token); throw new Exception("wrong peer accepted"); }
    catch (IOException) { }
    try { await host; throw new Exception("wrong peer host accepted"); }
    catch (UnauthorizedAccessException) { Check(calls == 0, "wrong native peer SID blocked before handler"); }
}
name = Name();
using (var server = NativePipe.CreateServer(name, sid, sid))
using (var pipe = NativePipe.OpenClient(name))
{
    try { NativePipe.AuthenticateServer(pipe, "S-1-5-18"); throw new Exception("wrong server accepted"); }
    catch (UnauthorizedAccessException) { Check(true, "wrong server SID rejected before send"); }
}
try { using var production = new AuthenticatedPipeHost(sid, sid); throw new Exception("same identity accepted"); }
catch (UnauthorizedAccessException) { Check(true, "same-account production host refused"); }
try { NativePipe.Pack(new byte[8193]); throw new Exception("oversized frame accepted"); }
catch (InvalidDataException) { Check(true, "oversized frame rejected"); }
// Test native IPC -> inherited stdio -> real SQLite ledger -> fake provider.
// The synthetic SID adaptation here is test-only, after real peer verification.
var root = Directory.GetCurrentDirectory();
var priorFixtures = Directory.GetDirectories(root, "qa-integration-native-worker-*").ToHashSet(StringComparer.OrdinalIgnoreCase);
var workerScript = Path.Combine(root, "tests", "native", "protected-mutation-pipe", "fake-worker.mjs");
var nodePath = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
if (!File.Exists(nodePath)) throw new Exception("fixture node executable missing");
var intent = new { view_id = "33333333333333333333333333333333", data_source_id = "44444444444444444444444444444444", name = "Native fixture", type = "table" };
var canonical = "{\"data_source_id\":\"44444444444444444444444444444444\",\"name\":\"Native fixture\",\"type\":\"table\",\"view_id\":\"33333333333333333333333333333333\"}";
var key = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes("notionawkoy:dashboard-widget:create-intent:v1\0" + canonical))).ToLowerInvariant();
var opts = new System.Text.Json.JsonSerializerOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
byte[] Request() => System.Text.Json.JsonSerializer.SerializeToUtf8Bytes(new { version = 1, operation = "ensure_dashboard_widget", payload = intent, idempotency_key = key, correlation_id = Guid.NewGuid().ToString() }, opts);
name = Name();
var channel = new StdioWorkerChannel(nodePath, workerScript, root);
using (var server = NativePipe.CreateServer(name, sid, sid))
using (channel)
{
    var challenges = new System.Collections.Generic.HashSet<string>();
    async Task ProbeReadOnly() {
        var challenge = Convert.ToHexString(
            System.Security.Cryptography.RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
        if (!challenges.Add(challenge)) throw new Exception("native challenge reused");
        var probe = System.Text.Encoding.UTF8.GetBytes(
            "{\"version\":1,\"operation\":\"native_bootstrap_probe\",\"challenge\":\"" + challenge + "\"}");
        var proof = await channel.InvokeAsync("S-1-5-80-100-200-300-400-500", probe, timeout.Token);
        using var body = System.Text.Json.JsonDocument.Parse(proof);
        Check(body.RootElement.GetProperty("kind").GetString() == "native_bootstrap_verified" &&
              body.RootElement.GetProperty("source_sha").GetString() == new string('1', 40) &&
              body.RootElement.GetProperty("ledger_sha256").GetString() == new string('2', 64) &&
              body.RootElement.GetProperty("credential_receipt_sha256").GetString() == new string('3', 64) &&
              body.RootElement.GetProperty("challenge").GetString() == challenge &&
              body.RootElement.GetProperty("worker_epoch").GetString() == new string('4', 32) &&
              body.RootElement.GetProperty("exclusive_native_worker").GetBoolean(),
              "fresh challenged native bootstrap without provider write");
    }
    await ProbeReadOnly(); await ProbeReadOnly();
    async Task<byte[]> Handler(string actual, byte[] frame, CancellationToken stop) {
        if (actual != sid) throw new UnauthorizedAccessException("fixture peer mismatch");
        return await channel.InvokeAsync("S-1-5-80-100-200-300-400-500", frame, stop);
    }
    var host = NativePipe.AcceptOneAsync(server, sid, Handler, timeout.Token);
    byte[] result;
    try { result = await NativePipe.CallAsync(name, sid, Request(), timeout.Token); await host; }
    catch (Exception clientError) { Console.Error.WriteLine("CLIENT: " + clientError); try { await host; } catch (Exception hostError) { Console.Error.WriteLine("HOST: " + hostError); } throw; }
    using var reply = System.Text.Json.JsonDocument.Parse(result);
    Check(reply.RootElement.GetProperty("state").GetString() == "settled" && reply.RootElement.GetProperty("receipt_fingerprint").GetString() == key &&
        reply.RootElement.GetProperty("result").GetProperty("data").GetProperty("widget").GetProperty("id").GetString() == "55555555-5555-5555-5555-555555555555", "native IPC to Node SQLite fake-provider round trip");
    host = NativePipe.AcceptOneAsync(server, sid, Handler, timeout.Token);
    result = await NativePipe.CallAsync(name, sid, Request(), timeout.Token); await host;
    using var repeated = System.Text.Json.JsonDocument.Parse(result);
    Check(repeated.RootElement.GetProperty("state").GetString() == "settled" &&
        repeated.RootElement.GetProperty("result").GetProperty("data").GetProperty("action").GetString() == "existing" &&
        repeated.RootElement.GetProperty("result").GetProperty("data").GetProperty("widget").GetProperty("id").GetString() == "55555555-5555-5555-5555-555555555555",
        "native exact-key retry returns verified existing effect without another provider CREATE");
}
Check(channel.VerifiedTreeDrained, "suspended job child and descendants verified drained");
var newFixtures = Directory.GetDirectories(root, "qa-integration-native-worker-*").Where(x => !priorFixtures.Contains(x)).ToArray();
if (newFixtures.Length != 1) throw new Exception("fixture identity ambiguous");
using (var evidence = System.Text.Json.JsonDocument.Parse(File.ReadAllBytes(Path.Combine(newFixtures[0], "fixture-receipt.json"))))
    Check(evidence.RootElement.GetProperty("calls").GetInt32() == 1, "independent child invocation count exactly one");
Check(ScmServiceDispatcher.StartupAllowed(2, false) &&
    !ScmServiceDispatcher.StartupAllowed(3, false) &&
    !ScmServiceDispatcher.StartupAllowed(2, true) &&
    !ScmServiceDispatcher.StartupAllowed(1, false),
    "SCM STOP_PENDING cannot regress to START_PENDING or bootstrap");
var scmCalled = false;
try { ScmServiceDispatcher.Run((_, _) => { scmCalled = true; return Task.CompletedTask; }); throw new Exception("console SCM fallback accepted"); }
catch (Win32Exception e) when (e.NativeErrorCode == 1063) { Check(!scmCalled, "SCM-only dispatcher rejects console startup"); }
Console.WriteLine($"NATIVE_FIXTURE_PASS={passed}");