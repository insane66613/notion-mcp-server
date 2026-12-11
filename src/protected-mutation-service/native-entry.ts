// SCM-owned production worker. No CLI-selected identity, token or ledger.
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { CallerKeyBindings, CompositeMutationReceipts, DashboardWidgetReceipts,
  UnifiedMutationAdmission, type LedgerOptions } from "../coordination/dashboard-widget-receipts.js";
import { parseWidgetReceiptScope } from "../coordination/widget-identity.js";
import { createMutationHandler } from "./service.js";
import { createServiceOwnedNotionProvider } from "./notion-provider.js";
import { resolveWorkerBwsCredential, type WorkerBwsCredentialSpec } from "./bws-worker-credential.js";
import { assertWorkerServiceTokenUser } from "./worker-service-identity.js";
import { createCompositeVisualHandler } from "./composite-visual.js";
import { createUnifiedGatewayFrameHandler } from "./gateway-wire.js";
import { runTrustedStdioWorker, type NativeBootstrapProof } from "./trusted-stdio.js";

const RECEIPT = "C:\\ProgramData\\SanityCloud\\NotionAwkoy\\approved-native-worker-v1.json";
const SHA = /^[a-f0-9]{64}$/, COMMIT = /^[a-f0-9]{40}$/;
const SID = /^S-1-5-80-(?:[0-9]{1,10}-){4}[0-9]{1,10}$/;
const ID = /^[a-f0-9]{32}$/;
type Primitive = "upload_file"|"append_blocks"|"update_block"|"create_view";
type Policy = {
  workspaceId:string; principalId:string; dashboardId:string; dataSourceId:string; pageId:string;
  approvedIntentFingerprints:string[]; approvedRequestFingerprints:string[];
  approvedPrimitives:Primitive[]; approvedExistingEmbeds?:Record<string,string>;
  credentialFile?:string; bwsCredential?:WorkerBwsCredentialSpec;
  credentialReceiptFile:string; exclusionReceiptFile:string;
  exclusionReceiptSha256:string; legacyFile:string; legacySha256:string; legacyCount:number;
  widgetDatabase:string; keysDatabase:string; compositeDatabase:string; unifiedDatabase:string;
};
type Approval = {
  SourceSha:string; ServiceSid:string; GatewaySid:string; NodePath:string; ScriptPath:string;
  WorkingDirectory:string; LedgerSha256:string; CredentialReceiptSha256:string;
  WorkerPolicy:Policy;
};
type CredentialReceipt = { tokenSha256:string;workspaceId:string;principalId:string };
type ExclusionReceipt = {
  sourceSha:string;legacySha256:string;legacyCount:number; completeHistoricalEvidence:true;
  gatewayCredentialDenied:true;nativeWorkerSoleWriter:true;oldOwner?:string;oldEpoch?:number;
};
function assert(v:unknown,msg:string): asserts v { if(!v)throw Error(msg); }
function protectedFile(p:string,max:number):Buffer {
  assert(typeof p==="string"&&path.win32.isAbsolute(p),"absolute worker file required");
  const actual=realpathSync.native(p),stat=lstatSync(p);
  assert(actual.toLowerCase()===path.win32.normalize(p).toLowerCase()&&!stat.isSymbolicLink()
    &&stat.isFile()&&stat.size>0&&stat.size<=max,"protected file unavailable");
  return readFileSync(p);
}
function digest(raw:Buffer):string{return createHash("sha256").update(raw).digest("hex");}
function json<T>(raw:Buffer):T {
  const parsed:unknown=JSON.parse(raw.toString("utf8"));
  assert(parsed!==null&&typeof parsed==="object"&&!Array.isArray(parsed),"invalid worker receipt");
  return parsed as T;
}
const equal=(a:string,b:string)=>a.toLowerCase()===b.toLowerCase();
const validIds=(p:Policy)=>[p.workspaceId,p.principalId,p.dashboardId,p.dataSourceId,p.pageId].every(x=>ID.test(x));
async function run():Promise<void>{
  assert(process.platform==="win32"&&process.argv.length===2,"SCM-only worker entry");
  const r=json<Approval>(protectedFile(RECEIPT,16384)),p=r.WorkerPolicy;
  assert(!!p&&COMMIT.test(r.SourceSha)&&SID.test(r.ServiceSid)&&SID.test(r.GatewaySid)&&
    r.ServiceSid!==r.GatewaySid&&
    SHA.test(r.LedgerSha256)&&SHA.test(r.CredentialReceiptSha256)&&
    validIds(p)&&equal(process.execPath,r.NodePath)&&
    equal(path.win32.resolve(process.argv[1]!),path.win32.resolve(r.ScriptPath))&&
    equal(process.cwd(),r.WorkingDirectory),"worker receipt identity refused");
  // Node must validate its own TokenUser, not assume C# SCM ancestry.
  // Direct interactive launches with correct argv/cwd and readable files refuse.
  assertWorkerServiceTokenUser(r.ServiceSid);
  assert(!process.env.NOTION_TOKEN&&!process.env.NOTION_API_KEY&&!process.env.BWS_ACCESS_TOKEN,
    "inherited provider credential refused");
  assert(Array.isArray(p.approvedIntentFingerprints)&&p.approvedIntentFingerprints.length>0&&
    p.approvedIntentFingerprints.every(x=>SHA.test(x))&&
    Array.isArray(p.approvedRequestFingerprints)&&p.approvedRequestFingerprints.length>0&&
    p.approvedRequestFingerprints.every(x=>SHA.test(x))&&
    Array.isArray(p.approvedPrimitives)&&p.approvedPrimitives.length>0,
    "worker authorization incomplete");
  const cRaw=protectedFile(p.credentialReceiptFile,8192),xRaw=protectedFile(p.exclusionReceiptFile,8192);
  const c=json<CredentialReceipt>(cRaw),x=json<ExclusionReceipt>(xRaw);
  assert(digest(cRaw)===r.CredentialReceiptSha256&&digest(xRaw)===p.exclusionReceiptSha256&&
    SHA.test(p.exclusionReceiptSha256)&&SHA.test(c.tokenSha256)&&
    c.workspaceId===p.workspaceId&&c.principalId===p.principalId&&
    x.sourceSha===r.SourceSha&&x.legacySha256===p.legacySha256&&
    x.legacyCount===p.legacyCount&&x.completeHistoricalEvidence===true&&
    x.gatewayCredentialDenied===true&&x.nativeWorkerSoleWriter===true,
    "independent operator custody and history not verified");
  assert(!(p.bwsCredential && p.credentialFile),
    "worker credential sources must not overlap");
  let credential:string;
  if (p.bwsCredential) {
    // BWS CLI is invoked only in the worker service identity. Neither the
    // gateway nor the Node environment receives the machine-account token.
    credential=await resolveWorkerBwsCredential(p.bwsCredential,c.tokenSha256);
  } else {
    assert(typeof p.credentialFile==="string","dedicated credential source unavailable");
    const secret=protectedFile(p.credentialFile,1024);
    credential=secret.toString("utf8").trim();
    assert(credential.length>20&&digest(Buffer.from(credential))===c.tokenSha256,
      "dedicated Notion integration credential unavailable");
  }
  const provider=createServiceOwnedNotionProvider(credential);
  const scope=parseWidgetReceiptScope(await provider.identity());
  assert(scope.workspaceId===p.workspaceId&&scope.principalId===p.principalId,
    "dedicated Notion integration identity mismatch");
  const files=[p.legacyFile,p.widgetDatabase,p.keysDatabase,p.compositeDatabase,p.unifiedDatabase];
  assert(new Set(files.map(s=>s.toLowerCase())).size===files.length,"duplicate worker ledger paths");
  const allowed=new Set(files.map(f=>realpathSync.native(f).toLowerCase()));
  const verifyLocalPath=(f:string)=>allowed.has(f.toLowerCase());
  const verifyScope=(s:{workspaceId:string;principalId:string})=>
    s.workspaceId===p.workspaceId&&s.principalId===p.principalId;
  const open=(databasePath:string):LedgerOptions=>({databasePath,mode:"open",verifyLocalPath,verifyScope});
  assert(digest(protectedFile(p.unifiedDatabase,64*1024*1024))===r.LedgerSha256,
    "schema-v3 journal candidate changed");
  const handles:Array<{close():void}>=[];
  try {
    const w=DashboardWidgetReceipts.open(open(p.widgetDatabase));
    const k=CallerKeyBindings.open(open(p.keysDatabase));
    const v=CompositeMutationReceipts.open(open(p.compositeDatabase));
    if(w.kind==="opened")handles.push(w.ledger);
    if(k.kind==="opened")handles.push(k.store);
    if(v.kind==="opened")handles.push(v.store);
    assert(w.kind==="opened"&&k.kind==="opened"&&v.kind==="opened",
      "existing protected receipt stores unavailable");
    const legacy={databasePath:p.legacyFile,sha256:p.legacySha256,count:p.legacyCount,
      verifyLocalPath,verifyComplete:(sha:string,count:number)=>
        sha===x.legacySha256&&count===x.legacyCount&&x.completeHistoricalEvidence===true};
    const g=UnifiedMutationAdmission.open(open(p.unifiedDatabase),
      {widgets:w.ledger,keys:k.store,composites:v.store,legacy},
      {verifyOldExecutorExcluded:(owner:string,epoch:number)=>
        x.oldOwner===owner&&x.oldEpoch===epoch&&x.nativeWorkerSoleWriter===true});
    assert(g.kind==="opened","existing schema-v3 unified authority unavailable");
    handles.push(g.admission);
    const widget=createMutationHandler({policy:{gatewaySid:r.GatewaySid,
      workspaceId:p.workspaceId,principalId:p.principalId,dashboardId:p.dashboardId,
      dataSourceId:p.dataSourceId,approvedIntentFingerprints:p.approvedIntentFingerprints},
      provider,ledger:w.ledger,callerKeys:k.store,unifiedAdmission:g.admission});
    const composite=createCompositeVisualHandler({policy:{gatewaySid:r.GatewaySid,
      workspaceId:p.workspaceId,principalId:p.principalId,pageId:p.pageId,allowTrustedHtml:true,
      approvedRequestFingerprints:p.approvedRequestFingerprints,
      approvedPrimitives:p.approvedPrimitives,approvedExistingEmbeds:p.approvedExistingEmbeds},
      credential,store:v.store,unifiedAdmission:g.admission});
    const transport=createUnifiedGatewayFrameHandler(widget,composite);
    const startupEpoch=randomBytes(16).toString("hex");
    const bootstrap=async():Promise<NativeBootstrapProof>=>{
      const freshScope=parseWidgetReceiptScope(await provider.identity());
      assert(freshScope.workspaceId===p.workspaceId&&freshScope.principalId===p.principalId&&
        digest(protectedFile(p.credentialReceiptFile,8192))===r.CredentialReceiptSha256&&
        digest(protectedFile(p.exclusionReceiptFile,8192))===p.exclusionReceiptSha256&&
        digest(protectedFile(p.unifiedDatabase,64*1024*1024))===r.LedgerSha256,
        "native worker changed before SCM readiness");
      return {gatewaySid:r.GatewaySid,sourceSha:r.SourceSha,
        ledgerSha256:r.LedgerSha256,credentialReceiptSha256:r.CredentialReceiptSha256,
        startupEpoch,exclusiveNativeWorker:true};
    };
    await runTrustedStdioWorker(process.stdin,process.stdout,transport,bootstrap);
  } finally {for(const h of handles.reverse())h.close();}
}
void run().catch(()=>{process.stderr.write("native worker bootstrap refused\n");process.exitCode=1;});
