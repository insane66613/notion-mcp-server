using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;

namespace NotionAwkoy.ProtectedMutation;

// Pins every ancestor directory plus the final file object with no
// FILE_SHARE_DELETE/FILE_SHARE_WRITE until service shutdown. The node image,
// script, receipt and working directory cannot be silently replaced between
// hash verification and CreateProcessW by a nonprivileged second process.
// Administrator/recovery privilege, ACL attestation and native SCM ownership
// remain separate operator release gates.
internal sealed class NativePinnedPaths : IDisposable
{
    private const uint ReadAttributes = 0x00000080;
    private const uint ReadData = 0x00000001;
    private const uint ShareRead = 0x00000001;
    private const uint OpenExisting = 3;
    private const uint BackupSemantics = 0x02000000;
    private const uint OpenReparsePoint = 0x00200000;
    private const uint AttributeDirectory = 0x00000010;
    private const uint AttributeReparsePoint = 0x00000400;
    private readonly List<SafeFileHandle> held = new();
    private readonly HashSet<string> pinnedDirs = new(StringComparer.OrdinalIgnoreCase);
    private bool disposed;

    private static string Absolute(string path)
    {
        if (!OperatingSystem.IsWindows() || !Path.IsPathFullyQualified(path))
            throw new InvalidOperationException("absolute Windows release path required");
        var absolute = Path.GetFullPath(path);
        if (absolute.StartsWith(@"\\", StringComparison.Ordinal))
            throw new InvalidOperationException("network path refused");
        return absolute;
    }
    private static (uint Attributes, uint Volume, ulong Index) Identity(SafeFileHandle file)
    {
        if (file.IsInvalid || file.IsClosed ||
            !GetFileInformationByHandle(file, out var info))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "release object identity unavailable");
        return (info.Attributes, info.VolumeSerial,
            ((ulong)info.FileIndexHigh << 32) | info.FileIndexLow);
    }
    private static SafeFileHandle OpenPinned(string path, bool directory)
    {
        var handle = CreateFileW(path, ReadAttributes | (directory ? 0 : ReadData),
            ShareRead, IntPtr.Zero, OpenExisting,
            OpenReparsePoint | (directory ? BackupSemantics : 0), IntPtr.Zero);
        if (handle.IsInvalid)
        {
            var err = Marshal.GetLastWin32Error();
            handle.Dispose();
            throw new Win32Exception(err, "release object unavailable");
        }
        try
        {
            var info = Identity(handle);
            if ((info.Attributes & AttributeReparsePoint) != 0 ||
                ((info.Attributes & AttributeDirectory) != 0) != directory)
                throw new UnauthorizedAccessException("reparse or wrong release object type");
            return handle;
        }
        catch { handle.Dispose(); throw; }
    }
    public void PinDirectory(string directory)
    {
        if (disposed) throw new ObjectDisposedException(nameof(NativePinnedPaths));
        var absolute = Absolute(directory);
        var root = Path.GetPathRoot(absolute) ?? throw new InvalidOperationException("release volume root absent");
        var current = root;
        void Add(string path)
        {
            if (!pinnedDirs.Add(path)) return;
            var pin = OpenPinned(path, true);
            held.Add(pin);
        }
        Add(root);
        foreach (var segment in Path.GetRelativePath(root, absolute)
                     .Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries))
        {
            if (segment is "." or "..") throw new InvalidOperationException("release path traversal");
            current = Path.Combine(current, segment);
            Add(current);
        }
    }
    public void PinFile(string filename, string expectedSha256)
    {
        if (disposed) throw new ObjectDisposedException(nameof(NativePinnedPaths));
        if (expectedSha256.Length != 64 || expectedSha256.Any(c => c is not
            (>= '0' and <= '9' or >= 'a' and <= 'f')))
            throw new InvalidOperationException("invalid pinned release hash");
        var file = Absolute(filename);
        PinDirectory(Path.GetDirectoryName(file) ??
            throw new InvalidOperationException("release parent missing"));
        var pin = OpenPinned(file, false);
        try
        {
            // Pinned native file handle prevents renaming or overwriting between
            // this hash, opening by name, suspended launch and eventual shutdown.
            using (var content = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                if (Identity(content.SafeFileHandle) != Identity(pin))
                    throw new UnauthorizedAccessException("release identity changed");
                var actual = Convert.ToHexString(SHA256.HashData(content)).ToLowerInvariant();
                if (!CryptographicOperations.FixedTimeEquals(
                    System.Text.Encoding.ASCII.GetBytes(actual),
                    System.Text.Encoding.ASCII.GetBytes(expectedSha256)))
                    throw new UnauthorizedAccessException("release byte hash mismatch");
            }
            held.Add(pin);
        }
        catch { pin.Dispose(); throw; }
    }
    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        for (var i = held.Count - 1; i >= 0; i--) held[i].Dispose();
        held.Clear();
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ByHandleInfo
    {
        public uint Attributes;
        public ulong Created, Accessed, Modified;
        public uint VolumeSerial, FileSizeHigh, FileSizeLow, LinkCount, FileIndexHigh, FileIndexLow;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string filename, uint access, uint share,
        IntPtr security, uint disposition, uint attributes, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle file, out ByHandleInfo info);
}
