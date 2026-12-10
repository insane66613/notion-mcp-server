namespace NotionAwkoy.ProtectedMutation;

// Always create the child suspended and bind it to the exact kernel Job
// Object before execution. The previous Process.Start->assign race is gone.
// The protected SCM service and provider credential isolation remain separate
// production acceptance gates.
public sealed class StdioWorkerChannel : IDisposable
{
    private readonly SuspendedJobWorker child;
    public bool VerifiedTreeDrained => child.VerifiedTreeDrained;
    // Positive kernel process/job and usable stdio predicate; never substitute
    // !VerifiedTreeDrained, which is true even for a dead unclosed worker.
    public bool CanSend => child.CanSend;
    public StdioWorkerChannel(string nodePath,string scriptPath,string workingDirectory)
        => child=new SuspendedJobWorker(nodePath,scriptPath,workingDirectory);
    public Task<byte[]> InvokeAsync(string verifiedPeerSid,byte[] request,CancellationToken stop)
        => child.InvokeAsync(verifiedPeerSid,request,stop);
    public void Dispose() => child.Dispose();
}