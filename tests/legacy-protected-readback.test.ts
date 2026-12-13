import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginIdempotentRequest, completeIdempotentRequest, markDownstreamAttempt } from "../src/dispatch/protected-idempotency.js";

const widget={view_id:"b0a9162d-c4f7-4e9d-b539-83622b732c0c",data_source_id:"d52a5a76-5fc3-4ef8-aadb-0a89908267d2",name:"fixture-widget",type:"table"};
test("completed legacy evidence readback does not authorize another mutation", async()=>{
 const dir=await mkdtemp(join(tmpdir(),"notion-legacy-readback-"));
 const path=join(dir,"ledger.json");
 const prior=process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH;
 process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH=path;
 try{
   const key="historical-fixture";
   const payload={...widget,idempotency_key:key};
   const first=await beginIdempotentRequest("ensure_dashboard_widget",payload,key);
   assert.equal(first.action,"execute");
   if(first.action!=="execute")throw Error("fixture not admitted");
   await markDownstreamAttempt(first.context);
   await completeIdempotentRequest(first.context,{ok:true,data:{id:"e541ed75-2e21-4cc9-93ee-06dfa3244c06",name:"private-name"}});
   const initial=JSON.parse(await readFile(path,"utf8"));
   const original=initial.entries[first.context.key_hash];
   delete original.target_claim_scopes;
   initial.target_claims={};
   await writeFile(path,JSON.stringify(initial),"utf8");
   const result=await beginIdempotentRequest("ensure_dashboard_widget",payload,key);
   assert.equal(result.action,"deduplicated");
   assert.equal(result.stored_result.data.id,"e541ed75-2e21-4cc9-93ee-06dfa3244c06");
   assert.equal(result.stored_result.data.name,"[redacted]");
   for(const [candidate,candidateKey] of [
     [{...payload,name:"changed-widget"},key],
     [{...payload,idempotency_key:"new-key"},"new-key"],
     [{...payload,resume_pending:true},key],
   ] as const){
     const blocked=await beginIdempotentRequest("ensure_dashboard_widget",candidate,candidateKey);
     assert.equal(blocked.action,"rejected");
     assert.equal(blocked.error.code,"target_reconciliation_required");
   }
   const persisted=JSON.parse(await readFile(path,"utf8"));
   assert.equal(Object.keys(persisted.entries).length,1);
   assert.equal(Object.keys(persisted.target_claims).length,0);
   assert.equal(persisted.entries[first.context.key_hash].downstream_write_count,original.downstream_write_count);
   assert.equal(persisted.entries[first.context.key_hash].state,"completed");
 }finally{
   if(prior===undefined)delete process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH;
   else process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH=prior;
   await rm(dir,{recursive:true,force:true});
 }
});
