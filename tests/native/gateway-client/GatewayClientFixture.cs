using System.Buffers.Binary;
using System.Security.Cryptography;

namespace NotionAwkoy.ProtectedMutation.Qa;

internal static class GatewayClientFixture
{
    public static async Task<int> Main()
    {
        var passed=0;
        void Check(bool ok,string why) {
            if(!ok)throw new Exception(why);
            Console.WriteLine("PASS "+why);passed++;
        }
        var source=new byte[] {1,2,3,4,5};
        using var response=new MemoryStream();
        GatewayClientProgram.WriteFrame(response,source);
        var full=response.ToArray();
        Check(full.Length==9 && BinaryPrimitives.ReadUInt32LittleEndian(full.AsSpan(0,4))==5,
            "gateway native framing length");
        using(var input=new MemoryStream(full))
            Check(GatewayClientProgram.ReadFrame(input).SequenceEqual(source),
                "gateway native frame exact roundtrip");
        try {GatewayClientProgram.ReadFrame(new MemoryStream(new byte[]{1,0}));throw new Exception("accepted truncated header");}
        catch(EndOfStreamException){Check(true,"truncated header refused");}
        try{GatewayClientProgram.ReadFrame(new MemoryStream(new byte[]{0,0,0,0}));throw new Exception("accepted empty request");}
        catch(InvalidDataException){Check(true,"empty request refused");}
        var oversized=new byte[4];
        BinaryPrimitives.WriteUInt32LittleEndian(oversized,(uint)NativePipe.MaxPayload+1);
        try{GatewayClientProgram.ReadFrame(new MemoryStream(oversized));throw new Exception("accepted oversized request");}
        catch(InvalidDataException){Check(true,"oversized request refused before payload");}
        try{GatewayClientProgram.ReadFrame(new MemoryStream(full[..^1]));throw new Exception("accepted missing body");}
        catch(EndOfStreamException){Check(true,"truncated body refused");}
        try{GatewayClientProgram.ReadFrame(new MemoryStream(full.Concat(new byte[]{99}).ToArray()));throw new Exception("accepted trailing byte");}
        catch(InvalidDataException){Check(true,"trailing request refused");}
        var otherSid="S-1-5-80-100-200-300-400-500";
        var workerSid="S-1-5-80-600-700-800-900-1000";
        try{NativePipe.RequireServicePair(workerSid,otherSid,otherSid);throw new Exception("accepted interactive user");}
        catch(UnauthorizedAccessException){Check(true,"interactive user not gateway service SID");}
        var noApproval=await GatewayClientProgram.Main(Array.Empty<string>());
        Check(noApproval!=0,"unprovisioned native gateway executable refused");
        Console.WriteLine("NATIVE_GATEWAY_FIXTURE_PASS="+passed);
        return 0;
    }
}
