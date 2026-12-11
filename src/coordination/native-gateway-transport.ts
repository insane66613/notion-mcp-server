import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { MAX_MUTATION_FRAME_BYTES } from "../protected-mutation-service/protocol.js";
import type { ProtectedMutationRequest, ProtectedMutationTransport } from "./protected-mutation-client.js";

// Fixed operator-owned production locations. No environment, request or CLI
// field may select a pipe, executable, receipt or service identity.
const ROOT = "C:\\ProgramData\\SanityCloud\\NotionAwkoy";
const RECEIPT = path.win32.join(ROOT, "approved-native-gateway-v1.json");
const ARTIFACTS = path.win32.join(ROOT, "approved-native-gateway-artifacts-v1.json");
const CLIENT = path.win32.join(ROOT, "gateway", "NotionAwkoyGatewayClient.exe");
const WHOAMI = "C:\\Windows\\System32\\whoami.exe";
const SERVICE_SID = /^S-1-5-80-(?:[0-9]{1,10}-){4}[0-9]{1,10}$/;
const MAX_NATIVE_FRAME = MAX_MUTATION_FRAME_BYTES + 4;

type GatewayApproval = Readonly<{SourceSha:string;ServiceSid:string;GatewaySid:string}>;
export type GatewayArtifactManifest = Readonly<{
  schema:"notionawkoy-gateway-artifacts-v1";
  // Exact operator-approved binary SHA256 is the executable authority.
  // The source_sha field is an operator provenance assertion, not a proof.
  approval_model:"exact_binary_only";
  source_sha:string;gateway_sid:string;worker_sid:string;
  gateway_receipt_sha256:string;client_sha256:string;
  package_kind:"framework-dependent-single-file";
}>;
const SHA256=/^[a-f0-9]{64}$/;
const SOURCE_SHA=/^[a-f0-9]{40}$/;
const digest=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
export function verifyGatewayArtifactManifest(
  approval:GatewayApproval, manifest:GatewayArtifactManifest,
  receipt:Buffer, clientExe:Buffer):boolean {
  return manifest?.schema==="notionawkoy-gateway-artifacts-v1"&&
    manifest.approval_model==="exact_binary_only"&&
    manifest.package_kind==="framework-dependent-single-file"&&
    SOURCE_SHA.test(approval.SourceSha)&&
    SERVICE_SID.test(approval.GatewaySid)&&SERVICE_SID.test(approval.ServiceSid)&&
    approval.GatewaySid!==approval.ServiceSid&&
    manifest.source_sha===approval.SourceSha&&
    manifest.gateway_sid===approval.GatewaySid&&
    manifest.worker_sid===approval.ServiceSid&&
    SHA256.test(manifest.gateway_receipt_sha256)&&SHA256.test(manifest.client_sha256)&&
    digest(receipt)===manifest.gateway_receipt_sha256&&
    digest(clientExe)===manifest.client_sha256;
}
const canonicalFile = (p:string):boolean => {
  const st=lstatSync(p);
  return st.isFile()&&!st.isSymbolicLink()&&
    realpathSync.native(p).toLowerCase()===path.win32.normalize(p).toLowerCase();
};
export const approvedSingleFilePackage=(names:readonly string[]):boolean =>
  names.length===1&&names[0]==="NotionAwkoyGatewayClient.exe";
const probeServiceSid = ():string|undefined => {
  const text=execFileSync(WHOAMI,["/user","/fo","csv","/nh"],{
    encoding:"utf8",timeout:2000,windowsHide:true,maxBuffer:2048,
  });
  return /S-1-5-80-(?:[0-9]{1,10}-){4}[0-9]{1,10}/.exec(text)?.[0];
};

// The operator controls the receipt, helper binary and service token; none
// are supplied by API clients. This check is never itself permission to mutate:
// the .NET client revalidates the receipt pin and both kernel token identities.
function gatewayIsProvisioned():boolean {
  if(process.platform!=="win32"||!existsSync(RECEIPT)||
     !existsSync(ARTIFACTS)||!existsSync(CLIENT))return false;
  try {
    if(!canonicalFile(RECEIPT)||!canonicalFile(ARTIFACTS)||!canonicalFile(CLIENT)||
       !approvedSingleFilePackage(readdirSync(path.win32.dirname(CLIENT))))return false;
    const receiptStat=lstatSync(RECEIPT),manifestStat=lstatSync(ARTIFACTS),
      clientStat=lstatSync(CLIENT);
    if(receiptStat.size<1||receiptStat.size>8192||
       manifestStat.size<1||manifestStat.size>8192||
       clientStat.size<1||clientStat.size>16*1024*1024)return false;
    const receipt=readFileSync(RECEIPT),manifestRaw=readFileSync(ARTIFACTS);
    const value:unknown=JSON.parse(receipt.toString("utf8"));
    const record:unknown=JSON.parse(manifestRaw.toString("utf8"));
    if(!value||typeof value!=="object"||Array.isArray(value)||
       !record||typeof record!=="object"||Array.isArray(record))return false;
    const approval=value as GatewayApproval,manifest=record as GatewayArtifactManifest;
    return verifyGatewayArtifactManifest(approval,manifest,receipt,readFileSync(CLIENT))&&
      approval.GatewaySid===probeServiceSid();
  }catch{return false;}
}

export function encodeGatewayFrame(request: ProtectedMutationRequest):Buffer {
  const data=Buffer.from(JSON.stringify(request),"utf8");
  if(!data.length||data.length>MAX_MUTATION_FRAME_BYTES)
    throw Error("native gateway request out of bounds");
  const header=Buffer.alloc(4);
  header.writeUInt32LE(data.length);
  return Buffer.concat([header,data]);
}
export function decodeGatewayFrame(frame:Buffer):unknown {
  if(frame.length<5||frame.length>MAX_NATIVE_FRAME||frame.readUInt32LE(0)!==frame.length-4)
    throw Error("native gateway reply invalid");
  const text=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(frame.subarray(4));
  const reply:unknown=JSON.parse(text);
  if(!reply||typeof reply!=="object"||Array.isArray(reply)||
     JSON.stringify(reply)!==text)
    throw Error("native gateway reply noncanonical");
  return reply;
}

// One child per protected request, with no retries and no inherited Notion
// credential. Any missing/late/partial response is classified by the caller
// as an unknown outcome, never a reason to resubmit.
async function callNative(request:ProtectedMutationRequest):Promise<unknown> {
  if(!gatewayIsProvisioned())
    return {version:1,operation:request.operation,idempotency_key:request.idempotency_key,
      correlation_id:request.correlation_id,state:"refused",refusal_code:"gateway_artifact_unavailable"};
  let frame:Buffer;
  try{frame=encodeGatewayFrame(request);}
  catch{
    return {version:1,operation:request.operation,idempotency_key:request.idempotency_key,
      correlation_id:request.correlation_id,state:"refused",refusal_code:"request_too_large"};
  }
  return await new Promise((resolve,reject)=>{
    let child:ReturnType<typeof spawn>;
    try{
      child=spawn(CLIENT,[],{cwd:path.win32.dirname(CLIENT),shell:false,windowsHide:true,
        env:{SystemRoot:"C:\\Windows",WINDIR:"C:\\Windows",
          DOTNET_ROOT:"C:\\Program Files\\dotnet"},
        stdio:["pipe","pipe","ignore"]});
    }catch(e){reject(e);return;}
    const chunks:Buffer[]=[];
    let bytes=0,closed=false;
    let deadline:ReturnType<typeof setTimeout>;
    const finish=(error?:Error,result?:unknown)=>{
      if(closed)return;
      closed=true;clearTimeout(deadline);
      if(error)reject(error);else resolve(result);
    };
    // The authenticated native call permits a 55s exchange. Do not kill the
    // gateway helper at 18s and manufacture avoidable unknown outcomes.
    deadline=setTimeout(()=>{
      child.kill();
      finish(Error("native gateway deadline exceeded"));
    },60_000);
    child.on("error",e=>finish(e));
    child.stdout!.on("error",e=>{child.kill();finish(e);});
    child.stdout!.on("data",(part:Buffer)=>{
      bytes+=part.length;
      if(bytes>MAX_NATIVE_FRAME){child.kill();finish(Error("native reply overflow"));return;}
      chunks.push(Buffer.from(part));
    });
    child.on("close",code=>{
      if(code!==0){finish(Error("native gateway client unavailable"));return;}
      if(!gatewayIsProvisioned()) {
        finish(Error("native gateway artifact changed during call"));return;
      }
      try{finish(undefined,decodeGatewayFrame(Buffer.concat(chunks)));}
      catch(e){finish(e instanceof Error?e:Error("native reply invalid"));}
    });
    child.stdin!.on("error",()=>{ /* A lost send is unknown; close handles it. */ });
    child.stdin!.end(frame);
  });
}

export function createOperatorGatewayTransport():ProtectedMutationTransport|undefined {
  return gatewayIsProvisioned()?callNative:undefined;
}
