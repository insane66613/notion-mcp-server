using System.Buffers.Binary;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace NotionAwkoy.ProtectedMutation;

// One-shot service-owned caller. Never selects an endpoint or accepts
// credentials, receipt paths or SIDs from request bytes, args or environment.
internal sealed record ApprovedGatewayCaller(string SourceSha, string ServiceSid, string GatewaySid);

public static class GatewayClientProgram
{
    private static readonly string Receipt = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
        "SanityCloud", "NotionAwkoy", "approved-native-gateway-v1.json");
    private static readonly string ApprovedExecutable = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
        "SanityCloud", "NotionAwkoy", "gateway", "NotionAwkoyGatewayClient.exe");
    // Assembly source SHA is descriptive provenance supplied by the build.
    // It is NOT proof of Git ancestry or sufficient execution authority.
    // The independent operator's exact-binary artifact digest and protected
    // ACL are the activation authority. No receipt is self-authorizing.
    private static string? Metadata(string key) => typeof(GatewayClientProgram).Assembly
        .GetCustomAttributes<AssemblyMetadataAttribute>()
        .SingleOrDefault(a => a.Key == key)?.Value;
    private static bool Hex(string? value, int size) =>
        value?.Length == size && value.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');
    private static ApprovedGatewayCaller ReadApproval()
    {
        var expectedSource = Metadata("NotionAwkoyGatewaySourceSha");
        var pin = Metadata("NotionAwkoyGatewayReceiptSha256");
        if (!string.Equals(Path.GetFullPath(Environment.ProcessPath ?? "invalid"),
                ApprovedExecutable, StringComparison.OrdinalIgnoreCase) ||
            !Hex(expectedSource, 40) || !Hex(pin, 64) || !File.Exists(Receipt))
            throw new InvalidOperationException("native gateway caller not provisioned");
        using var file = new FileStream(Receipt, FileMode.Open, FileAccess.Read, FileShare.Read);
        if (file.Length is < 1 or > 8192)
            throw new InvalidDataException("gateway operator receipt bounds");
        var raw = new byte[(int)file.Length];
        file.ReadExactly(raw);
        var observed = Convert.ToHexString(SHA256.HashData(raw)).ToLowerInvariant();
        if (!CryptographicOperations.FixedTimeEquals(
            Encoding.ASCII.GetBytes(observed), Encoding.ASCII.GetBytes(pin!)))
            throw new InvalidOperationException("gateway receipt digest mismatch");
        var config = JsonSerializer.Deserialize<ApprovedGatewayCaller>(
            raw, new JsonSerializerOptions { PropertyNameCaseInsensitive = false })
            ?? throw new InvalidDataException("gateway operator receipt malformed");
        if (config.SourceSha != expectedSource || config.ServiceSid == config.GatewaySid)
            throw new InvalidOperationException("gateway source or role mismatch");
        NativePipe.RequireServicePair(config.ServiceSid, config.GatewaySid, config.GatewaySid);
        return config;
    }
    internal static byte[] ReadFrame(Stream input)
    {
        Span<byte> header = stackalloc byte[4];
        input.ReadExactly(header);
        var length = BinaryPrimitives.ReadUInt32LittleEndian(header);
        if (length is < 1 or > NativePipe.MaxPayload)
            throw new InvalidDataException("gateway request frame bounds");
        var bytes = new byte[length];
        input.ReadExactly(bytes);
        if (input.ReadByte() != -1)
            throw new InvalidDataException("gateway request has trailing data");
        return bytes;
    }
    internal static void WriteFrame(Stream output, byte[] data)
    {
        var framed = NativePipe.Pack(data);
        output.Write(framed);
        output.Flush();
    }
    public static async Task<int> Main(string[] args)
    {
        if (args.Length != 0 || !OperatingSystem.IsWindows()) return 64;
        try
        {
            var approval = ReadApproval();
            var request = ReadFrame(Console.OpenStandardInput());
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(58));
            var result = await AuthenticatedPipeHost.CallAsync(
                approval.ServiceSid, approval.GatewaySid, request, deadline.Token);
            WriteFrame(Console.OpenStandardOutput(), result);
            return 0;
        }
        catch
        {
            Console.Error.WriteLine("native gateway call unavailable");
            return 1;
        }
    }
}
