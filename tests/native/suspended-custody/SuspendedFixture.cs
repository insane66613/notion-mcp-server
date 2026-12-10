using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using NotionAwkoy.ProtectedMutation;

var root=Directory.GetCurrentDirectory();
var script=Path.Combine(root,"tests","native","protected-mutation-pipe","fake-worker.mjs");
var node=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),"nodejs","node.exe");
var intent=new {view_id="33333333333333333333333333333333",data_source_id="44444444444444444444444444444444",name="Native fixture",type="table"};
var canonical="{\"data_source_id\":\"44444444444444444444444444444444\",\"name\":\"Native fixture\",\"type\":\"table\",\"view_id\":\"33333333333333333333333333333333\"}";
var key=Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes("notionawkoy:dashboard-widget:create-intent:v1\0"+canonical))).ToLowerInvariant();
var opts=new JsonSerializerOptions{Encoder=System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping};
byte[] Request()=>JsonSerializer.SerializeToUtf8Bytes(new{version=1,operation="ensure_dashboard_widget",payload=intent,idempotency_key=key,correlation_id=Guid.NewGuid().ToString()},opts);
using var deadline=new CancellationTokenSource(TimeSpan.FromSeconds(28));
var before=Directory.GetDirectories(root,"qa-integration-native-worker-*").ToHashSet(StringComparer.OrdinalIgnoreCase);
var passes=0;
void Check(bool condition,string name){if(!condition)throw new InvalidOperationException(name);Console.WriteLine("PASS "+name);passes++;}
var worker=new SuspendedJobWorker(node,script,root);
try{
    Check(worker.CanSend,"suspended process assigned to job before worker send");
    var result=await worker.InvokeAsync("S-1-5-80-100-200-300-400-500",Request(),deadline.Token);
    using(var reply=JsonDocument.Parse(result))
        Check(reply.RootElement.GetProperty("state").GetString()=="settled"&&reply.RootElement.GetProperty("receipt_fingerprint").GetString()==key,
              "suspended job inherited stdio and accepted strict worker reply");
    result=await worker.InvokeAsync("S-1-5-80-100-200-300-400-500",Request(),deadline.Token);
    using(var reply=JsonDocument.Parse(result))
        Check(reply.RootElement.GetProperty("state").GetString()=="settled" &&
              reply.RootElement.GetProperty("result").GetProperty("data").GetProperty("action").GetString()=="existing" &&
              reply.RootElement.GetProperty("result").GetProperty("data").GetProperty("widget").GetProperty("id").GetString()=="55555555-5555-5555-5555-555555555555",
              "same-key recovery returns verified prior effect without new provider send");
}finally{worker.Dispose();}
Check(worker.VerifiedTreeDrained,"job kernel accounting proves no active worker descendants");
var fresh=Directory.GetDirectories(root,"qa-integration-native-worker-*").Where(f=>!before.Contains(f)).ToArray();
Check(fresh.Length==1,"one worker ledger fixture created");
using(var receipt=JsonDocument.Parse(File.ReadAllBytes(Path.Combine(fresh[0],"fixture-receipt.json"))))
    Check(receipt.RootElement.GetProperty("calls").GetInt32()==1,"exactly one fake provider attempt");
// A descendant cannot escape the inherited kernel job, even if the direct
// Node worker needs forced termination and has already transmitted a response.
var descendantsPath=Path.Combine(root,"tests","native","suspended-custody","descendant-worker.mjs");
var descendantWorker=new SuspendedJobWorker(node,descendantsPath,root);
try
{
    using var descendantDeadline=new CancellationTokenSource(TimeSpan.FromSeconds(15));
    var echo=await descendantWorker.InvokeAsync("S-1-5-80-100-200-300-400-500",new byte[]{1,2,3},descendantDeadline.Token);
    using var reflected=JsonDocument.Parse(echo);
    Check(reflected.RootElement.GetProperty("frame_b64").GetString()=="AQID","isolated suspended job descendant worker received and echoed frame");
    var observed=false;
    for(var i=0;i<100;i++){if(descendantWorker.ActiveJobProcesses>=2){observed=true;break;}await Task.Delay(10);}
    Check(observed,"kernel job reports worker and descendant simultaneously alive");
}
finally{descendantWorker.Dispose();}
Check(descendantWorker.VerifiedTreeDrained,"forced worker and descendant termination independently drained");
try { await descendantWorker.InvokeAsync("S-1-5-80-100-200-300-400-500",new byte[]{1},CancellationToken.None);throw new InvalidOperationException("post-dispose send permitted"); }
catch(InvalidOperationException){Check(true,"post-disposal mutation send impossible");}
// No response after a potentially-sent frame is an unknown outcome, not an
// invitation to retry. The failing channel must kill the exact job and every
// descendant before any recovery authority could be considered.
var hungScript=Path.Combine(root,"tests","native","suspended-custody","hung-worker.mjs");
var hung=new SuspendedJobWorker(node,hungScript,root);
try {
    using var shortDeadline=new CancellationTokenSource(TimeSpan.FromMilliseconds(800));
    try { await hung.InvokeAsync("S-1-5-80-100-200-300-400-500",new byte[]{42},shortDeadline.Token);
        throw new Exception("uncertain provider send accepted without response"); }
    catch(OperationCanceledException){Check(!hung.CanSend,"uncertain child response invalidates provider send authority");}
} finally { hung.Dispose(); }
Check(hung.VerifiedTreeDrained,"unknown child request stops and drains all job descendants");
Console.WriteLine($"SUSPENDED_FIXTURE_PASS={passes}");