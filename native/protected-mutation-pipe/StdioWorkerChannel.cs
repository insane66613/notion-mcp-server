using System.Buffers.Binary;
using System.Diagnostics;
using System.Text.Json;

namespace NotionAwkoy.ProtectedMutation;

// Trusted bootstrap supplies immutable, operator-approved executable/script
// paths. No caller may choose them. No inherited provider credentials, PATH,
// NODE_OPTIONS, proxy settings or test mode are passed to the child.
public sealed class StdioWorkerChannel : IDisposable
{
    private readonly Process child;
    private readonly Task stderrDrain;
    private bool unusable;
    private int active;
    public StdioWorkerChannel(string nodePath, string scriptPath, string workingDirectory)
    {
        if (!Path.IsPathFullyQualified(nodePath) || !Path.IsPathFullyQualified(scriptPath) || !Path.IsPathFullyQualified(workingDirectory) ||
            !File.Exists(nodePath) || !File.Exists(scriptPath) || !Directory.Exists(workingDirectory))
            throw new ArgumentException("approved absolute worker paths required");
        var start = new ProcessStartInfo { FileName = nodePath, WorkingDirectory = workingDirectory, UseShellExecute = false,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true };
        start.ArgumentList.Add(scriptPath);
        start.Environment.Clear();
        var windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        if (string.IsNullOrEmpty(windows)) throw new InvalidOperationException("Windows root unavailable");
        start.Environment["SystemRoot"] = windows;
        child = Process.Start(start) ?? throw new InvalidOperationException("worker start failed");
        stderrDrain = child.StandardError.BaseStream.CopyToAsync(Stream.Null);
    }
    public async Task<byte[]> InvokeAsync(string verifiedPeerSid, byte[] request, CancellationToken stop)
    {
        if (unusable || child.HasExited || Interlocked.Exchange(ref active, 1) != 0) throw new InvalidOperationException("worker channel unavailable");
        try
        {
            if (request.Length is < 1 or > NativePipe.MaxPayload) throw new InvalidDataException("request bounds");
            var body = JsonSerializer.SerializeToUtf8Bytes(new { version = 1, gateway_sid = verifiedPeerSid, frame_b64 = Convert.ToBase64String(request) }, new JsonSerializerOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping });
            if (body.Length > 16384) throw new InvalidDataException("host frame bounds");
            var frame = new byte[body.Length + 4]; BinaryPrimitives.WriteUInt32LittleEndian(frame, (uint)body.Length); body.CopyTo(frame, 4);
            await child.StandardInput.BaseStream.WriteAsync(frame, stop); await child.StandardInput.BaseStream.FlushAsync(stop);
            var header = new byte[4]; await child.StandardOutput.BaseStream.ReadExactlyAsync(header, stop);
            var length = BinaryPrimitives.ReadUInt32LittleEndian(header);
            if (length is < 1 or > NativePipe.MaxPayload) throw new InvalidDataException("worker reply bounds");
            var reply = new byte[length]; await child.StandardOutput.BaseStream.ReadExactlyAsync(reply, stop);
            return reply;
        }
        catch { unusable = true; throw; } // unknown downstream effect; never retry
        finally { Volatile.Write(ref active, 0); }
    }
    public void Dispose()
    {
        unusable = true;
        // Only the exact child process started by this channel is stopped.
        // The native ledger survives an uncertain provider outcome.
        try { child.StandardInput.Close(); if (!child.WaitForExit(2000)) { child.Kill(entireProcessTree: true); child.WaitForExit(2000); } }
        finally { child.Dispose(); }
        _ = stderrDrain.Exception;
    }
}