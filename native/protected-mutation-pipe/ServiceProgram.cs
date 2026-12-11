using System.Security.Cryptography;
using System.Security.Principal;
using System.Reflection;
using System.Text;
using System.Text.Json;

namespace NotionAwkoy.ProtectedMutation;

// SCM-only production entry. No console fallback, environment token, flags,
// installation or credential copying. A missing operator-pinned receipt always
// prevents SERVICE_RUNNING and cannot be converted to a successful probe.
public static class ServiceProgram
{
    public static int Main(string[] args)
    {
        if (args.Length != 0 || !OperatingSystem.IsWindows()) return 64;
        try
        {
            ScmServiceDispatcher.Run(ProtectedServiceBootstrap.RunAsync);
            return 0;
        }
        catch
        {
            // No raw credentials, receipt content or failure details in stdout.
            return 1;
        }
    }
}

internal sealed record ApprovedBwsArtifactPins(
    string cliFile, string cliSha256, string resolverFile, string resolverSha256,
    string machineTokenDpapiFile, string machineTokenDpapiSha256,
    string powershellSha256);
internal sealed record ApprovedBwsWorkerPolicy(ApprovedBwsArtifactPins? bwsCredential);
internal sealed record ApprovedWorkerRuntime(
    string SourceSha, string ServiceSid, string GatewaySid,
    string NodePath, string NodeSha256, string ScriptPath, string ScriptSha256,
    string WorkingDirectory, string LedgerSha256, string CredentialReceiptSha256,
    ApprovedBwsWorkerPolicy? WorkerPolicy = null);

internal static class ProtectedServiceBootstrap
{
    private const string NotConfigured = "native operator receipt unavailable";
    private static readonly string ReceiptFile = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
        "SanityCloud", "NotionAwkoy", "approved-native-worker-v1.json");
    // The exact source SHA is embedded by the separately governed release build.
    // Default test builds have UNPROVISIONED and cannot become SCM RUNNING.
    private static readonly string? ExpectedSourceSha = typeof(ServiceProgram).Assembly
        .GetCustomAttributes<AssemblyMetadataAttribute>()
        .SingleOrDefault(a => a.Key == "NotionAwkoySourceSha")?.Value;
    // Every private readiness exchange has a new random challenge.
    // The worker must bind both replies to the same startup epoch.
    private static bool Hex(string? value, int size) =>
        value is not null && value.Length == size && value.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');
    private static ApprovedWorkerRuntime ReadPinnedOperatorReceipt()
    {
        var pin = typeof(ServiceProgram).Assembly
            .GetCustomAttributes<AssemblyMetadataAttribute>()
            .SingleOrDefault(a => a.Key == "NotionAwkoyOperatorReceiptSha256")?.Value;
        if (!Hex(pin, 64) || !Hex(ExpectedSourceSha, 40)) throw new InvalidOperationException(NotConfigured);
        if (!OperatingSystem.IsWindows() || !File.Exists(ReceiptFile))
            throw new InvalidOperationException(NotConfigured);
        byte[] raw;
        using (var receipt = new FileStream(ReceiptFile, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            if (receipt.Length is < 1 or > 16384) throw new InvalidOperationException("receipt bounds");
            raw = new byte[checked((int)receipt.Length)];
            receipt.ReadExactly(raw);
        }
        var hash = Convert.ToHexString(SHA256.HashData(raw)).ToLowerInvariant();
        if (!CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(hash), Encoding.ASCII.GetBytes(pin!)))
            throw new InvalidOperationException("receipt pin mismatch");
        var config = JsonSerializer.Deserialize<ApprovedWorkerRuntime>(
            raw, new JsonSerializerOptions { PropertyNameCaseInsensitive = false })
            ?? throw new InvalidOperationException("receipt schema invalid");
        if (!Hex(config.SourceSha, 40) || config.SourceSha != ExpectedSourceSha ||
            !Hex(config.NodeSha256, 64) || !Hex(config.ScriptSha256, 64) ||
            !Hex(config.LedgerSha256, 64) || !Hex(config.CredentialReceiptSha256, 64) ||
            config.ServiceSid == config.GatewaySid ||
            !config.ServiceSid.StartsWith("S-1-5-80-", StringComparison.Ordinal) ||
            !config.GatewaySid.StartsWith("S-1-5-80-", StringComparison.Ordinal))
            throw new InvalidOperationException("operator receipt scope invalid");
        using var identity = WindowsIdentity.GetCurrent();
        if (identity.User?.Value != config.ServiceSid) throw new UnauthorizedAccessException("incorrect Windows service identity");
        if (!Path.IsPathFullyQualified(config.WorkingDirectory) ||
            !Path.IsPathFullyQualified(config.NodePath) ||
            !Path.IsPathFullyQualified(config.ScriptPath))
            throw new InvalidOperationException("absolute pinned release paths required");
        // The provider credential, journal migration, service SID ACL and sole
        // mutation authority must be independently verified by the node child
        // and returned in the exact private bootstrap reply. No caller can set
        // these via a pipe request, environment variable or CLI switch.
        return config;
    }
    // Positive liveness is required immediately on both sides of SCM ready.
    // A prior successful reply or an unclosed job is never readiness proof.
    internal static void ConfirmReady(Func<bool> isLive, Action<Func<bool>> ready, CancellationToken stop)
    {
        if (stop.IsCancellationRequested || !isLive())
            throw new InvalidOperationException("bootstrap worker not live before SCM ready");
        ready(isLive);
        if (stop.IsCancellationRequested || !isLive())
            throw new InvalidOperationException("bootstrap worker lost after SCM ready");
    }
    internal static string VerifyProbeReply(byte[] response, ApprovedWorkerRuntime approved,
        string challenge, string? expectedEpoch = null)
    {
        using var body = JsonDocument.Parse(response);
        var root = body.RootElement;
        if (root.ValueKind != JsonValueKind.Object ||
            !root.TryGetProperty("version", out var version) || version.GetInt32() != 1 ||
            !root.TryGetProperty("kind", out var kind) || kind.GetString() != "native_bootstrap_verified" ||
            !root.TryGetProperty("source_sha", out var source) || source.GetString() != approved.SourceSha ||
            !root.TryGetProperty("ledger_sha256", out var ledger) || ledger.GetString() != approved.LedgerSha256 ||
            !root.TryGetProperty("credential_receipt_sha256", out var credential) ||
                credential.GetString() != approved.CredentialReceiptSha256 ||
            !root.TryGetProperty("exclusive_native_worker", out var exclusive) ||
                exclusive.ValueKind != JsonValueKind.True ||
            !root.TryGetProperty("challenge", out var returnedChallenge) ||
                returnedChallenge.GetString() != challenge ||
            !root.TryGetProperty("worker_epoch", out var epoch) ||
                !Hex(epoch.GetString(), 32) ||
            (expectedEpoch is not null && epoch.GetString() != expectedEpoch))
            throw new InvalidOperationException("native provider and journal bootstrap unverified");
        return epoch.GetString()!;
    }
    private static async Task<string> VerifyProbeAsync(StdioWorkerChannel child,
        ApprovedWorkerRuntime approved, CancellationToken stop, string? epoch = null)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(stop);
        deadline.CancelAfter(TimeSpan.FromSeconds(5));
        var challenge = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
        var probe = Encoding.UTF8.GetBytes(
            "{\"version\":1,\"operation\":\"native_bootstrap_probe\",\"challenge\":\"" +
            challenge + "\"}");
        var verifiedEpoch = VerifyProbeReply(
            await child.InvokeAsync(approved.GatewaySid, probe, deadline.Token),
            approved, challenge, epoch);
        if (!child.CanSend) throw new InvalidOperationException("native worker dead after probe");
        return verifiedEpoch;
    }
    public static async Task RunAsync(Action<Func<bool>> ready, CancellationToken stop)
    {
        ArgumentNullException.ThrowIfNull(ready);
        stop.ThrowIfCancellationRequested();
        var approved = ReadPinnedOperatorReceipt();
        stop.ThrowIfCancellationRequested();
        var pinnedReceiptSha = typeof(ServiceProgram).Assembly
            .GetCustomAttributes<AssemblyMetadataAttribute>()
            .Single(a => a.Key == "NotionAwkoyOperatorReceiptSha256").Value!;
        // Hold non-replaceable native objects across CreateProcessW and the
        // entire worker lifetime. Do not hash and close before path execution.
        using var pinned = new NativePinnedPaths();
        pinned.PinFile(ReceiptFile, pinnedReceiptSha);
        pinned.PinFile(approved.NodePath, approved.NodeSha256);
        pinned.PinFile(approved.ScriptPath, approved.ScriptSha256);
        pinned.PinDirectory(approved.WorkingDirectory);
        // Hold immutable BWS, resolver and DPAPI ciphertext file objects for
        // the entire native worker lifetime. A hash-and-close check would leave
        // a path-swap window before PowerShell or CreateProcess reopens files.
        var bws = approved.WorkerPolicy?.bwsCredential;
        if (bws is not null)
        {
            var protectedRoot = Path.GetFullPath(Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
                "SC-NotionAwkoy-Protected-v2")) + Path.DirectorySeparatorChar;
            foreach (var file in new[] { bws.cliFile, bws.resolverFile, bws.machineTokenDpapiFile })
            {
                if (!Path.IsPathFullyQualified(file) ||
                    !Path.GetFullPath(file).StartsWith(protectedRoot, StringComparison.OrdinalIgnoreCase))
                    throw new UnauthorizedAccessException("BWS worker-only artifact root invalid");
            }
            pinned.PinFile(Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                "PowerShell", "7", "pwsh.exe"), bws.powershellSha256);
            pinned.PinFile(bws.cliFile, bws.cliSha256);
            pinned.PinFile(bws.resolverFile, bws.resolverSha256);
            pinned.PinFile(bws.machineTokenDpapiFile, bws.machineTokenDpapiSha256);
        }
        using var child = new StdioWorkerChannel(approved.NodePath, approved.ScriptPath, approved.WorkingDirectory);
        using var workerLost = new CancellationTokenSource();
        using var active = CancellationTokenSource.CreateLinkedTokenSource(stop, workerLost.Token);
        // Observe a dead worker even while the public named pipe is idle.
        // Cancellation makes the SCM service fail, not fail over to the old writer.
        var monitor = Task.Run(async () =>
        {
            try
            {
                while (!active.IsCancellationRequested)
                {
                    if (!child.CanSend)
                    {
                        if (!stop.IsCancellationRequested) workerLost.Cancel();
                        return;
                    }
                    await Task.Delay(20, active.Token);
                }
            }
            catch (OperationCanceledException) { }
        });
        try
        {
            var epoch = await VerifyProbeAsync(child, approved, active.Token);
            using var host = new AuthenticatedPipeHost(approved.ServiceSid, approved.GatewaySid);
            // Require a distinct nonce and the same live worker startup epoch.
            await VerifyProbeAsync(child, approved, active.Token, epoch);
            ConfirmReady(() => !active.IsCancellationRequested && child.CanSend, ready, active.Token);
            while (!active.IsCancellationRequested)
            {
                if (!child.CanSend) throw new InvalidOperationException("native worker no longer runnable");
                await host.ServeOneAsync(
                    (sid, payload, cancellation) => child.InvokeAsync(sid, payload, cancellation),
                    active.Token);
            }
            if (workerLost.IsCancellationRequested)
                throw new InvalidOperationException("SCM native worker exited");
        }
        catch
        {
            // No fallback request routing. Unknown child state remains HOLD.
            throw;
        }
        finally
        {
            active.Cancel();
            await monitor;
        }
    }
}
