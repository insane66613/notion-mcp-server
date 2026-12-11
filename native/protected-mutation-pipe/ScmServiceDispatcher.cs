using System.ComponentModel;
using System.Runtime.InteropServices;

namespace NotionAwkoy.ProtectedMutation;

// Source-only SCM lifecycle. No installation, console fallback, or implicit
// credential/ledger activation. The immutable operator-approved executable
// must supply the bootstrap, and must signal ready only after all checks pass.
public static class ScmServiceDispatcher
{
    public const string ServiceName = "NotionAwkoyDashboardMutation";
    internal static bool StartupAllowed(uint current, bool cancellationRequested) =>
        current == 2 && !cancellationRequested;
    private static int dispatched;
    public static void Run(Func<Action<Func<bool>>, CancellationToken, Task> approvedBootstrap)
    {
        ArgumentNullException.ThrowIfNull(approvedBootstrap);
        if (!OperatingSystem.IsWindows() || Interlocked.Exchange(ref dispatched, 1) != 0) throw new InvalidOperationException("SCM dispatcher unavailable");
        using var lifetime = new Lifetime(approvedBootstrap);
        lifetime.Dispatch();
    }
    private sealed class Lifetime : IDisposable
    {
        private readonly Func<Action<Func<bool>>, CancellationToken, Task> bootstrap;
        private readonly CancellationTokenSource stop = new();
        private readonly object stateLock = new();
        private readonly ServiceMain main;
        private readonly HandlerEx handler;
        private IntPtr statusHandle;
        private uint state = 2; // START_PENDING
        private bool ready;
        private int result;
        public Lifetime(Func<Action<Func<bool>>, CancellationToken, Task> bootstrap) { this.bootstrap = bootstrap; main = OnMain; handler = OnControl; }
        public void Dispatch()
        {
            var table = new[] { new ServiceTableEntry { Name = ServiceName, Main = main }, new ServiceTableEntry() };
            if (!StartServiceCtrlDispatcherW(table)) throw new Win32Exception(Marshal.GetLastWin32Error(), "SCM dispatcher refused");
            GC.KeepAlive(main); GC.KeepAlive(handler);
            if (result != 0) throw new InvalidOperationException("SCM service stopped with failure");
        }
        private void Report(uint next, bool failed = false)
        {
            // stateLock protects every transition; no raw error/secret text in SCM status.
            var status = new ServiceStatus { ServiceType = 0x10, CurrentState = next, ControlsAccepted = next == 4 ? 5u : 0u,
                Win32ExitCode = failed ? 1066u : 0u, ServiceSpecificExitCode = failed ? 1u : 0u,
                CheckPoint = next is 2 or 3 ? 1u : 0u, WaitHint = next is 2 or 3 ? 15000u : 0u };
            if (statusHandle == IntPtr.Zero || !SetServiceStatus(statusHandle, ref status)) throw new Win32Exception(Marshal.GetLastWin32Error(), "SCM status update failed");
            state = next;
        }
        private void Ready(Func<bool> workerLive)
        {
            // Evaluate live worker state during the SCM status transition.
            // A worker may exit immediately after READY; the independent
            // worker-exit monitor must then report STOPPED/failure promptly.
            lock (stateLock)
            {
                if (ready || state != 2 || stop.IsCancellationRequested || !workerLive())
                    throw new InvalidOperationException("SCM ready transition refused");
                Report(4); ready = true;
                if (!workerLive())
                {
                    result = 1;
                    Report(3, failed: true);
                    _ = stop.CancelAsync();
                    throw new InvalidOperationException("SCM worker exited during ready transition");
                }
            }
        }
        private void OnMain(uint argc, IntPtr argv)
        {
            try
            {
                statusHandle = RegisterServiceCtrlHandlerExW(ServiceName, handler, IntPtr.Zero);
                if (statusHandle == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "SCM handler registration failed");
                // STOP may arrive after native handler registration. Never
                // regress STOP_PENDING back to START_PENDING.
                lock (stateLock)
                {
                    if (!StartupAllowed(state, stop.IsCancellationRequested))
                        throw new OperationCanceledException("SCM stopped before startup");
                    Report(2);
                }
                // StartService-supplied extra arguments are never approval inputs.
                if (argc != 1 || argv == IntPtr.Zero || !string.Equals(Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv)), ServiceName, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("SCM startup identity mismatch");
                lock (stateLock)
                {
                    if (!StartupAllowed(state, stop.IsCancellationRequested))
                        throw new OperationCanceledException("SCM stop preempted bootstrap");
                }
                bootstrap(Ready, stop.Token).GetAwaiter().GetResult();
                if (!ready || !stop.IsCancellationRequested) result = 1; // unexpected host exit
            }
            catch (OperationCanceledException) when (stop.IsCancellationRequested && ready) { }
            catch { result = 1; }
            finally
            {
                if (statusHandle != IntPtr.Zero)
                {
                    try { lock (stateLock) Report(1, result != 0); }
                    catch { result = 1; }
                }
            }
        }
        private uint OnControl(uint control, uint eventType, IntPtr eventData, IntPtr context)
        {
            if (control is not (1 or 5 or 4)) return 120; // STOP, SHUTDOWN, INTERROGATE
            if (control == 4) return 0;
            try
            {
                lock (stateLock)
                {
                    if (state is 1 or 3) return 0;
                    Report(3);
                }
                _ = stop.CancelAsync(); // cancellation signal immediately, no provider/IO work in SCM callback
                return 0;
            }
            catch { Environment.FailFast("SCM stop transition failed"); return 1; }
        }
        public void Dispose() => stop.Dispose();
    }
    [UnmanagedFunctionPointer(CallingConvention.Winapi)] private delegate void ServiceMain(uint argc, IntPtr argv);
    [UnmanagedFunctionPointer(CallingConvention.Winapi)] private delegate uint HandlerEx(uint control, uint eventType, IntPtr eventData, IntPtr context);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] private struct ServiceTableEntry { [MarshalAs(UnmanagedType.LPWStr)] public string? Name; [MarshalAs(UnmanagedType.FunctionPtr)] public ServiceMain? Main; }
    [StructLayout(LayoutKind.Sequential)] private struct ServiceStatus { public uint ServiceType, CurrentState, ControlsAccepted, Win32ExitCode, ServiceSpecificExitCode, CheckPoint, WaitHint; }
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool StartServiceCtrlDispatcherW([In] ServiceTableEntry[] table);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)] private static extern IntPtr RegisterServiceCtrlHandlerExW(string name, HandlerEx handler, IntPtr context);
    [DllImport("advapi32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool SetServiceStatus(IntPtr handle, ref ServiceStatus status);
}