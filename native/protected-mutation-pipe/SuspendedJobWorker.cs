using System.Buffers.Binary;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace NotionAwkoy.ProtectedMutation;

// Source-only native prototype. A child cannot run between CreateProcessW
// and job assignment: it is launched CREATE_SUSPENDED, inheriting only its
// three anonymous stdio handles via STARTUPINFOEX HANDLE_LIST. No provider
// credential or user-selected executable path comes from a request.
// This is NOT a configured SCM service or a production identity attestation.
public sealed class SuspendedJobWorker : IDisposable
{
    private const uint CREATE_SUSPENDED=0x00000004,CREATE_NO_WINDOW=0x08000000;
    private const uint CREATE_UNICODE_ENVIRONMENT=0x00000400,EXTENDED_STARTUPINFO_PRESENT=0x00080000;
    private const uint STARTF_USESTDHANDLES=0x00000100,HANDLE_FLAG_INHERIT=1,JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE=0x2000;
    private const int JobObjectExtendedLimitInformation=9,JobObjectBasicAccountingInformation=1;
    private const uint WAIT_OBJECT_0=0,WAIT_TIMEOUT=0x102;
    private readonly SafeFileHandle job,process;
    private readonly FileStream stdin,stdout,stderr;
    private readonly Task drain;
    private bool unusable,closed,drained;
    private int active;
    public bool VerifiedTreeDrained => closed&&drained;
    public uint ActiveJobProcesses => closed ? 0 : JobActive();
    public bool CanSend
    {
        get {
            try {
                if(!closed&&!unusable&&!drained&&!job.IsInvalid&&!job.IsClosed&&
                    WaitForSingleObject(process.DangerousGetHandle(),0)==WAIT_TIMEOUT&&
                    IsProcessInJob(process.DangerousGetHandle(),job.DangerousGetHandle(),out var inJob)&&inJob&&JobActive()>0)
                    return true;
            } catch { }
            unusable=true;
            return false;
        }
    }

    public SuspendedJobWorker(string executable,string script,string workingDirectory)
    {
        if(!OperatingSystem.IsWindows()||!Path.IsPathFullyQualified(executable)||!Path.IsPathFullyQualified(script)||!Path.IsPathFullyQualified(workingDirectory)||
            !File.Exists(executable)||!File.Exists(script)||!Directory.Exists(workingDirectory))
            throw new ArgumentException("absolute approved worker paths required");
        var attrs=new SECURITY_ATTRIBUTES{nLength=(uint)Marshal.SizeOf<SECURITY_ATTRIBUTES>(),bInheritHandle=true};
        var (inputRead,inputWrite,outputRead,outputWrite,errorRead,errorWrite)=CreateAllPipes(ref attrs);
        SafeFileHandle? createdJob=null,createdProcess=null,thread=null;
        FileStream? input=null,output=null,error=null;
        IntPtr attrList=IntPtr.Zero,handleList=IntPtr.Zero,env=IntPtr.Zero;
        bool initialized=false,succeeded=false;
        try
        {
            foreach(var parent in new[]{inputWrite,outputRead,errorRead})
                if(!SetHandleInformation(parent.DangerousGetHandle(),HANDLE_FLAG_INHERIT,0))throw Win32("parent pipe inheritance");
            nint bytes=0;
            _=InitializeProcThreadAttributeList(IntPtr.Zero,1,0,ref bytes);
            if(bytes<=0)throw Win32("attribute size");
            attrList=Marshal.AllocHGlobal(bytes);
            if(!InitializeProcThreadAttributeList(attrList,1,0,ref bytes))throw Win32("attribute init");
            initialized=true;
            handleList=Marshal.AllocHGlobal(IntPtr.Size*3);
            Marshal.WriteIntPtr(handleList,0,inputRead.DangerousGetHandle());
            Marshal.WriteIntPtr(handleList,IntPtr.Size,outputWrite.DangerousGetHandle());
            Marshal.WriteIntPtr(handleList,IntPtr.Size*2,errorWrite.DangerousGetHandle());
            if(!UpdateProcThreadAttribute(attrList,0,new IntPtr(0x00020002),handleList,(nint)(IntPtr.Size*3),IntPtr.Zero,IntPtr.Zero))throw Win32("strict inherited handles");
            var root=Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            if(string.IsNullOrWhiteSpace(root))throw new InvalidOperationException("SystemRoot unavailable");
            var envBytes=Encoding.Unicode.GetBytes("SystemRoot="+root+"\0\0");
            env=Marshal.AllocHGlobal(envBytes.Length);Marshal.Copy(envBytes,0,env,envBytes.Length);
            var info=new STARTUPINFOEX{
                StartupInfo=new STARTUPINFO{cb=(uint)Marshal.SizeOf<STARTUPINFOEX>(),dwFlags=STARTF_USESTDHANDLES,
                    hStdInput=inputRead.DangerousGetHandle(),hStdOutput=outputWrite.DangerousGetHandle(),hStdError=errorWrite.DangerousGetHandle()},
                lpAttributeList=attrList};
            var cmd=new StringBuilder(string.Concat((char)34,executable,(char)34," ",(char)34,script,(char)34));
            if(!CreateProcessW(executable,cmd,IntPtr.Zero,IntPtr.Zero,true,CREATE_SUSPENDED|CREATE_NO_WINDOW|CREATE_UNICODE_ENVIRONMENT|EXTENDED_STARTUPINFO_PRESENT,env,workingDirectory,ref info,out var pi))throw Win32("suspended child create");
            createdProcess=new SafeFileHandle(pi.hProcess,true);
            thread=new SafeFileHandle(pi.hThread,true);
            createdJob=CreateJobObjectW(IntPtr.Zero,null);
            if(createdJob.IsInvalid)throw Win32("job creation");
            var limits=new ExtendedLimit{Basic=new BasicLimit{LimitFlags=JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE}};
            if(!SetInformationJobObject(createdJob.DangerousGetHandle(),JobObjectExtendedLimitInformation,ref limits,(uint)Marshal.SizeOf<ExtendedLimit>()))throw Win32("job kill-on-close");
            if(!AssignProcessToJobObject(createdJob.DangerousGetHandle(),createdProcess.DangerousGetHandle()))throw Win32("suspended job assignment");
            if(!IsProcessInJob(createdProcess.DangerousGetHandle(),createdJob.DangerousGetHandle(),out var assigned)||!assigned)throw Win32("job identity");
            // Only after successful job assignment can the child execute.
            inputRead.Dispose();outputWrite.Dispose();errorWrite.Dispose();
            input=new FileStream(inputWrite,FileAccess.Write,4096,false);
            output=new FileStream(outputRead,FileAccess.Read,4096,false);
            error=new FileStream(errorRead,FileAccess.Read,4096,false);
            if(ResumeThread(thread.DangerousGetHandle())==uint.MaxValue)throw Win32("resume child");
            job=createdJob;process=createdProcess;stdin=input;stdout=output;stderr=error;
            drain=stderr.CopyToAsync(Stream.Null);
            createdJob=null;createdProcess=null;input=null;output=null;error=null;
            succeeded=true;
        }
        finally
        {
            if(!succeeded)
            {
                // The suspended child never ran if any setup step failed.
                if(createdJob is {IsInvalid:false,IsClosed:false})_ = TerminateJobObject(createdJob.DangerousGetHandle(),77);
                if(createdProcess is {IsInvalid:false,IsClosed:false})_ = TerminateProcess(createdProcess.DangerousGetHandle(),77);
                input?.Dispose();output?.Dispose();error?.Dispose();
                inputWrite.Dispose();outputRead.Dispose();errorRead.Dispose();
            }
            inputRead.Dispose();outputWrite.Dispose();errorWrite.Dispose();
            thread?.Dispose();createdProcess?.Dispose();createdJob?.Dispose();
            if(initialized)DeleteProcThreadAttributeList(attrList);
            if(attrList!=IntPtr.Zero)Marshal.FreeHGlobal(attrList);
            if(handleList!=IntPtr.Zero)Marshal.FreeHGlobal(handleList);
            if(env!=IntPtr.Zero)Marshal.FreeHGlobal(env);
        }
    }

    private uint JobActive()
    {
        if(!QueryInformationJobObject(job.DangerousGetHandle(),JobObjectBasicAccountingInformation,out Accounting a,(uint)Marshal.SizeOf<Accounting>(),IntPtr.Zero))throw Win32("job accounting");
        return a.ActiveProcesses;
    }
    public async Task<byte[]> InvokeAsync(string verifiedSid,byte[] request,CancellationToken stop)
    {
        if(!CanSend||Interlocked.Exchange(ref active,1)!=0)throw new InvalidOperationException("native worker not authorized");
        try
        {
            if(request.Length is <1 or >NativePipe.MaxPayload)throw new InvalidDataException("request bounds");
            var body=JsonSerializer.SerializeToUtf8Bytes(new{version=1,gateway_sid=verifiedSid,frame_b64=Convert.ToBase64String(request)},
                new JsonSerializerOptions{Encoder=System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping});
            if(body.Length>16384)throw new InvalidDataException("host frame bounds");
            var framed=new byte[4+body.Length];BinaryPrimitives.WriteUInt32LittleEndian(framed,(uint)body.Length);body.CopyTo(framed,4);
            if(!CanSend)throw new InvalidOperationException("job authority lost before stdio");
            await stdin.WriteAsync(framed,stop);await stdin.FlushAsync(stop);
            var header=new byte[4];await stdout.ReadExactlyAsync(header,stop);
            var n=BinaryPrimitives.ReadUInt32LittleEndian(header);
            if(n is <1 or >NativePipe.MaxPayload)throw new InvalidDataException("response bounds");
            var payload=new byte[n];await stdout.ReadExactlyAsync(payload,stop);
            return payload;
        }
        catch{
            // The provider request may have escaped before this error.
            // Never retry: mark the channel unusable and terminate every
            // process still under the pinned kernel job before reconciliation.
            unusable=true;
            try { if(!job.IsInvalid&&!job.IsClosed)_ = TerminateJobObject(job.DangerousGetHandle(),77); }
            catch { /* no proof of exclusion until separate drain */ }
            throw;
        }
        finally{Volatile.Write(ref active,0);}
    }
    public void Dispose()
    {
        if(closed)return;unusable=true;closed=true;
        try
        {
            stdin.Dispose();
            if(WaitForSingleObject(process.DangerousGetHandle(),2000)!=WAIT_OBJECT_0)
                if(!TerminateJobObject(job.DangerousGetHandle(),77))throw Win32("job termination");
            if(WaitForSingleObject(process.DangerousGetHandle(),2000)!=WAIT_OBJECT_0)throw new InvalidOperationException("worker process not stopped");
            var timer=Stopwatch.StartNew();
            while(timer.Elapsed<TimeSpan.FromSeconds(2))
            {
                if(JobActive()==0){drained=true;break;}
                Thread.Sleep(20);
            }
        }
        finally{job.Dispose();process.Dispose();stdout.Dispose();stderr.Dispose();_=drain.Exception;}
    }
    private static (SafeFileHandle,SafeFileHandle,SafeFileHandle,SafeFileHandle,SafeFileHandle,SafeFileHandle) CreateAllPipes(ref SECURITY_ATTRIBUTES attrs)
    {
        SafeFileHandle? a=null,b=null,c=null,d=null,e=null,f=null;
        try {
            a=Pipe(out b,ref attrs);
            c=Pipe(out d,ref attrs);
            e=Pipe(out f,ref attrs);
            return (a,b,c,d,e,f);
        } catch {
            a?.Dispose();b?.Dispose();c?.Dispose();d?.Dispose();e?.Dispose();f?.Dispose();
            throw;
        }
    }    private static SafeFileHandle Pipe(out SafeFileHandle write,ref SECURITY_ATTRIBUTES attrs)
    {
        if(!CreatePipe(out SafeFileHandle read,out write,ref attrs,0))throw Win32("pipe creation");
        return read;
    }
    private static Exception Win32(string what)=>new Win32Exception(Marshal.GetLastWin32Error(),what);
    [StructLayout(LayoutKind.Sequential)]private struct SECURITY_ATTRIBUTES{public uint nLength;public IntPtr lpSecurityDescriptor;[MarshalAs(UnmanagedType.Bool)]public bool bInheritHandle;}
    [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]private struct STARTUPINFO{
        public uint cb;public string? lpReserved,lpDesktop,lpTitle;public uint dwX,dwY,dwXSize,dwYSize,dwXCountChars,dwYCountChars,dwFillAttribute,dwFlags;
        public ushort wShowWindow,cbReserved2;public IntPtr lpReserved2,hStdInput,hStdOutput,hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]private struct STARTUPINFOEX{public STARTUPINFO StartupInfo;public IntPtr lpAttributeList;}
    [StructLayout(LayoutKind.Sequential)]private struct PROCESS_INFORMATION{public IntPtr hProcess,hThread;public uint dwProcessId,dwThreadId;}
    [StructLayout(LayoutKind.Sequential)]private struct BasicLimit{public long PerProcessUserTimeLimit,PerJobUserTimeLimit;public uint LimitFlags;public nuint MinimumWorkingSetSize,MaximumWorkingSetSize;public uint ActiveProcessLimit;public nuint Affinity;public uint PriorityClass,SchedulingClass;}
    [StructLayout(LayoutKind.Sequential)]private struct IoCounters{public ulong ReadOperationCount,WriteOperationCount,OtherOperationCount,ReadTransferCount,WriteTransferCount,OtherTransferCount;}
    [StructLayout(LayoutKind.Sequential)]private struct ExtendedLimit{public BasicLimit Basic;public IoCounters Io;public nuint ProcessMemoryLimit,JobMemoryLimit,PeakProcessMemoryUsed,PeakJobMemoryUsed;}
    [StructLayout(LayoutKind.Sequential)]private struct Accounting{public long TotalUserTime,TotalKernelTime,ThisPeriodTotalUserTime,ThisPeriodTotalKernelTime;public uint TotalPageFaultCount,TotalProcesses,ActiveProcesses,TotalTerminatedProcesses;}
    [DllImport("kernel32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]private static extern bool CreatePipe(out SafeFileHandle read,out SafeFileHandle write,ref SECURITY_ATTRIBUTES attrs,uint size);
    [DllImport("kernel32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]private static extern bool SetHandleInformation(IntPtr handle,uint mask,uint flags);
    [DllImport("kernel32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]private static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref nint size);
    [DllImport("kernel32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]private static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr attribute,IntPtr value,nint size,IntPtr previous,IntPtr returnSize);
    [DllImport("kernel32.dll")]private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll",EntryPoint="CreateProcessW",CharSet=CharSet.Unicode,SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]private static extern bool CreateProcessW(string app,StringBuilder command,IntPtr procAttrs,IntPtr threadAttrs,[MarshalAs(UnmanagedType.Bool)]bool inherit,uint flags,IntPtr env,string workingDir,ref STARTUPINFOEX info,out PROCESS_INFORMATION process);
    [DllImport("kernel32.dll",SetLastError=true)]private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll",SetLastError=true)]private static extern SafeFileHandle CreateJobObjectW(IntPtr attrs,string? name);
    [DllImport("kernel32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]private static extern bool SetInformationJobObject(IntPtr job,int kind,ref ExtendedLimit limits,uint size);
    [DllImport("kernel32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]private static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
    [DllImport("kernel32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]private static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool result);
    [DllImport("kernel32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]private static extern bool QueryInformationJobObject(IntPtr job,int kind,out Accounting accounting,uint size,IntPtr returned);
    [DllImport("kernel32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]private static extern bool TerminateJobObject(IntPtr job,uint code);
    [DllImport("kernel32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]private static extern bool TerminateProcess(IntPtr process,uint code);
    [DllImport("kernel32.dll",SetLastError=true)]private static extern uint WaitForSingleObject(IntPtr handle,uint millis);
}