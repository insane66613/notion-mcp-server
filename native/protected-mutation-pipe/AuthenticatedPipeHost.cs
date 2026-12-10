using System.Buffers.Binary;
using System.ComponentModel;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace NotionAwkoy.ProtectedMutation;

// Native transport boundary. Only an operator-owned SCM bootstrap may supply
// these identities and bind a service-owned ledger/provider handler. No JSON
// field, caller-selected endpoint, environment variable, or test switch grants
// authority. Actual installation and credential isolation are separate gates.
public sealed class AuthenticatedPipeHost : IDisposable
{
    public const string PipeName = "SC.NotionAwkoy.DashboardMutation.v1";
    private readonly NamedPipeServerStream server;
    private readonly string gatewaySid;
    private bool unusable;
    private int active;
    public AuthenticatedPipeHost(string serviceSid, string gatewaySid)
    {
        NativePipe.RequireServicePair(serviceSid, gatewaySid, serviceSid);
        this.gatewaySid = gatewaySid;
        server = NativePipe.CreateServer(PipeName, serviceSid, gatewaySid);
    }
    // A failure invalidates the host. The bootstrap must stop and reconcile;
    // a timed-out handler may still have submitted a provider mutation.
    public async Task ServeOneAsync(Func<string, byte[], CancellationToken, Task<byte[]>> handler, CancellationToken stop)
    {
        if (unusable || Interlocked.Exchange(ref active, 1) != 0) throw new InvalidOperationException("pipe host unavailable");
        try { await NativePipe.AcceptOneAsync(server, gatewaySid, handler, stop); }
        catch { unusable = true; server.Dispose(); throw; }
        finally { Volatile.Write(ref active, 0); }
    }
    public void Dispose() { unusable = true; server.Dispose(); }
    public static async Task<byte[]> CallAsync(string serviceSid, string gatewaySid, byte[] payload, CancellationToken stop)
    {
        NativePipe.RequireServicePair(serviceSid, gatewaySid, gatewaySid);
        return await NativePipe.CallAsync(PipeName, serviceSid, payload, stop);
    }
}

internal static class NativePipe
{
    internal const int MaxPayload = 8192;
    private const uint ClientRights = 0x00100083; // SYNCHRONIZE, READ_ATTRIBUTES, READ_DATA, WRITE_DATA; no CREATE_INSTANCE/APPEND_DATA.
    private const uint Overlapped = 0x40000000;
    private const uint FirstInstance = 0x00080000;
    private const uint Duplex = 3, MessageType = 4, MessageRead = 2, RejectRemote = 8;
    private const uint Identification = 0x00010000, SqosPresent = 0x00100000;
    private static readonly Regex ServiceSid = new(@"^S-1-5-80-(?:[0-9]{1,10}-){4}[0-9]{1,10}$", RegexOptions.CultureInvariant);
    private static readonly Regex SafeName = new(@"^[A-Za-z0-9._-]{1,120}$", RegexOptions.CultureInvariant);
    private static string PathFor(string name) => SafeName.IsMatch(name) ? @"\\.\pipe\" + name : throw new ArgumentException("invalid pipe name");
    private static string Sid(string value) => new SecurityIdentifier(value).Value == value ? value : throw new ArgumentException("noncanonical SID");
    internal static string CurrentSid() { using var identity = WindowsIdentity.GetCurrent(); return identity.User?.Value ?? throw new UnauthorizedAccessException("missing process SID"); }
    internal static void RequireServicePair(string service, string gateway, string self)
    {
        if (!OperatingSystem.IsWindows() || !ServiceSid.IsMatch(Sid(service)) || !ServiceSid.IsMatch(Sid(gateway)) || service == gateway || CurrentSid() != self)
            throw new UnauthorizedAccessException("distinct service identities required");
    }
    internal static NamedPipeServerStream CreateServer(string name, string service, string gateway)
    {
        var sddl = $"D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{Sid(service)})(A;;0x{ClientRights:X8};;;{Sid(gateway)})";
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out var descriptor, IntPtr.Zero)) throw Error("pipe DACL");
        try
        {
            var sa = new SecurityAttributes { Length = Marshal.SizeOf<SecurityAttributes>(), SecurityDescriptor = descriptor, InheritHandle = false };
            var handle = CreateNamedPipeW(PathFor(name), Duplex | Overlapped | FirstInstance, MessageType | MessageRead | RejectRemote,
                1, MaxPayload + 4, MaxPayload + 4, 0, ref sa);
            if (handle.IsInvalid) { var ex = Error("exclusive pipe creation"); handle.Dispose(); throw ex; }
            try { return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle); }
            catch { handle.Dispose(); throw; }
        }
        finally { _ = LocalFree(descriptor); }
    }
    // No await, file access, policy lookup, provider call or callback while impersonating.
    internal static string ReadPeerSid(SafePipeHandle pipe)
    {
        if (!ImpersonateNamedPipeClient(pipe)) throw Error("peer impersonation failed");
        try
        {
            if (!OpenThreadToken(GetCurrentThread(), 8, true, out var token)) throw Error("peer token unavailable");
            using (token)
            using (var identity = new WindowsIdentity(token.DangerousGetHandle()))
            {
                if (identity.ImpersonationLevel != TokenImpersonationLevel.Identification || identity.User is null)
                    throw new UnauthorizedAccessException("peer identification level required");
                return identity.User.Value;
            }
        }
        finally { if (!RevertToSelf()) Environment.FailFast("named pipe impersonation revert failed"); }
    }
    internal static void AuthenticateServer(SafeFileHandle pipe, string expectedSid)
    {
        if (!GetNamedPipeServerProcessId(pipe, out var pid) || pid == 0) throw Error("server process unavailable");
        using var process = OpenProcess(0x00101000, false, pid); // SYNCHRONIZE + PROCESS_QUERY_LIMITED_INFORMATION
        if (process.IsInvalid) throw Error("server process open failed");
        if (!OpenProcessToken(process, 8, out var token)) throw Error("server token unavailable");
        using (token)
        using (var identity = new WindowsIdentity(token.DangerousGetHandle()))
        {
            if (identity.User?.Value != Sid(expectedSid) || WaitForSingleObject(process, 0) != 0x102 ||
                !GetNamedPipeServerProcessId(pipe, out var after) || after != pid)
                throw new UnauthorizedAccessException("server identity mismatch");
        }
    }
    internal static SafeFileHandle OpenClient(string name)
    {
        // No generic write: FILE_CREATE_PIPE_INSTANCE aliases FILE_APPEND_DATA.
        var pipe = CreateFileW(PathFor(name), ClientRights, 0, IntPtr.Zero, 3, Overlapped | SqosPresent | Identification, IntPtr.Zero);
        if (pipe.IsInvalid) { var ex = Error("pipe connect failed"); pipe.Dispose(); throw ex; }
        return pipe;
    }
    internal static byte[] Pack(byte[] payload)
    {
        if (payload.Length is < 1 or > MaxPayload) throw new InvalidDataException("frame size");
        var frame = new byte[payload.Length + 4]; BinaryPrimitives.WriteUInt32LittleEndian(frame, (uint)payload.Length); payload.CopyTo(frame, 4); return frame;
    }
    internal static async Task<byte[]> ReadRequestAsync(NamedPipeServerStream server, CancellationToken ct)
    {
        var buf = new byte[MaxPayload + 4];
        var n = await server.ReadAsync(buf, ct);
        if (n < 5 || !server.IsMessageComplete || BinaryPrimitives.ReadUInt32LittleEndian(buf) != n - 4)
            throw new InvalidDataException("malformed or oversized request frame");
        return buf[4..n];
    }
    internal static async Task AcceptOneAsync(NamedPipeServerStream server, string expectedPeer, Func<string, byte[], CancellationToken, Task<byte[]>> handler, CancellationToken stop)
    {
        await server.WaitForConnectionAsync(stop);
        try
        {
            server.ReadMode = PipeTransmissionMode.Message; // synchronize managed mode for the externally created native handle.
            using var receive = CancellationTokenSource.CreateLinkedTokenSource(stop); receive.CancelAfter(TimeSpan.FromSeconds(5));
            var request = await ReadRequestAsync(server, receive.Token);
            var actualPeer = ReadPeerSid(server.SafePipeHandle);
            if (actualPeer != Sid(expectedPeer)) throw new UnauthorizedAccessException("peer identity mismatch");
            using var execution = CancellationTokenSource.CreateLinkedTokenSource(stop); execution.CancelAfter(TimeSpan.FromSeconds(45));
            // If this times out, the public host invalidates itself; never admit another request here.
            var reply = await handler(actualPeer, request, execution.Token).WaitAsync(execution.Token);
            using var delivery = CancellationTokenSource.CreateLinkedTokenSource(stop); delivery.CancelAfter(TimeSpan.FromSeconds(5));
            await server.WriteAsync(Pack(reply), delivery.Token);
            // Delivery ACK is only an IPC read acknowledgment, NOT a provider or ledger receipt.
            var ack = new byte[2]; var n = await server.ReadAsync(ack, delivery.Token);
            if (n != 1 || ack[0] != 0xA5 || !server.IsMessageComplete) throw new InvalidDataException("reply delivery unconfirmed");
        }
        finally { if (server.IsConnected) server.Disconnect(); }
    }
    internal static async Task<byte[]> CallAsync(string name, string expectedServer, byte[] payload, CancellationToken stop)
    {
        var frame = Pack(payload);
        using var pipe = OpenClient(name);
        AuthenticateServer(pipe, expectedServer); // before any request byte is written
        using var stream = new FileStream(pipe, FileAccess.ReadWrite, 1, true);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(stop); deadline.CancelAfter(TimeSpan.FromSeconds(55));
        await stream.WriteAsync(frame, deadline.Token);
        var header = new byte[4]; await stream.ReadExactlyAsync(header, deadline.Token);
        var n = BinaryPrimitives.ReadUInt32LittleEndian(header);
        if (n is < 1 or > MaxPayload) throw new InvalidDataException("reply frame size");
        var reply = new byte[n]; await stream.ReadExactlyAsync(reply, deadline.Token);
        await stream.WriteAsync(new byte[] { 0xA5 }, deadline.Token);
        return reply;
    }
    private static Win32Exception Error(string message) => new(Marshal.GetLastWin32Error(), message);
    [StructLayout(LayoutKind.Sequential)] private struct SecurityAttributes { public int Length; public IntPtr SecurityDescriptor; [MarshalAs(UnmanagedType.Bool)] public bool InheritHandle; }
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string text, uint revision, out IntPtr descriptor, IntPtr length);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr LocalFree(IntPtr memory);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern SafePipeHandle CreateNamedPipeW(string name, uint openMode, uint pipeMode, uint maxInstances, int outSize, int inSize, uint timeout, ref SecurityAttributes attributes);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr attributes, uint disposition, uint flags, IntPtr template);
    [DllImport("advapi32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool ImpersonateNamedPipeClient(SafePipeHandle pipe);
    [DllImport("advapi32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool RevertToSelf();
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentThread();
    [DllImport("advapi32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool OpenThreadToken(IntPtr thread, uint access, [MarshalAs(UnmanagedType.Bool)] bool openAsSelf, out SafeAccessTokenHandle token);
    [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool GetNamedPipeServerProcessId(SafeFileHandle pipe, out uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern SafeProcessHandle OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint pid);
    [DllImport("advapi32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool OpenProcessToken(SafeProcessHandle process, uint access, out SafeAccessTokenHandle token);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(SafeProcessHandle process, uint milliseconds);
}