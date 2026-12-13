import { test } from "vitest";
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {beginIdempotentRequest,completeIdempotentRequest,markDownstreamAttempt} from "../src/dispatch/protected-idempotency.js";
const widget={view_id:'b0a9162d-c4f7-4e9d-b539-83622b732c0c',data_source_id:'d52a5a76-5fc3-4ef8-aadb-0a89908267d2',name:'fixture-widget',type:'table'};
const ordinary={view_id:'128ca0b1-6728-45de-84aa-216f074ec0bc',name:'fixture-ordinary'};
async function seed(op: string,payload: Record<string, unknown>,key: string,ok=true){
 const started=await beginIdempotentRequest(op,{...payload,idempotency_key:key},key);
 assert.equal(started.action,'execute');
 if(started.action!=='execute')throw Error('fixture did not start');
 await markDownstreamAttempt(started.context);
 await completeIdempotentRequest(started.context,{ok,data:{id:'e541ed75-2e21-4cc9-93ee-06dfa3244c06'},...(ok?{}:{error:{code:'fixture_failure',message:'fixture'}})});
 return started.context.key_hash;
}
async function fixture(fn: (path: string) => Promise<void>){
 const dir=await mkdtemp(join(tmpdir(),'notion-retention-native-'));
 const path=join(dir,'ledger.json');
 const oldEnv={...process.env};
 process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH=path;
 process.env.NOTION_MCP_IDEMPOTENCY_TTL_MS='2592000000';
 process.env.NOTION_MCP_IDEMPOTENCY_MAX_ENTRIES='2048';
 try{await fn(path)}finally{
  for(const k of ['NOTION_MCP_IDEMPOTENCY_STATE_PATH','NOTION_MCP_IDEMPOTENCY_TTL_MS','NOTION_MCP_IDEMPOTENCY_MAX_ENTRIES']){if(oldEnv[k]===undefined)delete process.env[k];else process.env[k]=oldEnv[k]}
  await rm(dir,{recursive:true,force:true});
 }
}
const get=async (path: string)=>JSON.parse(await readFile(path,'utf8'));
const save=(path: string,ledger: unknown)=>writeFile(path,JSON.stringify(ledger),'utf8');
function convertLegacy(ledger: any,key: string,time: string){
 const entry=ledger.entries[key];
 assert.equal(entry.state,'completed');
 assert.equal(entry.downstream_write_attempted,true);
 for(const [scope,owner] of Object.entries(ledger.target_claims??{}))if(owner===key)delete ledger.target_claims[scope];
 delete entry.target_claim_scopes;
 entry.updated_at=time; entry.completed_at=time;
}
for(const ok of [true,false])test(`native TTL preserves ${ok?'successful':'unsuccessful'} legacy attempt and retains protected HOLD`,async()=>fixture(async path=>{
 const key=await seed('ensure_dashboard_widget',widget,'historical-fixture',ok);
 const state=await get(path);convertLegacy(state,key,'2000-01-01T00:00:00.000Z');await save(path,state);
 process.env.NOTION_MCP_IDEMPOTENCY_TTL_MS='1000';
 const unrelated=await beginIdempotentRequest('ensure_dashboard_widget',{...widget,name:'unrelated',idempotency_key:'new-fixture'},'new-fixture');
 const persisted=await get(path);
 assert.ok(persisted.entries[key],'legacy evidence must survive TTL');
 assert.equal(unrelated.action,'rejected');
 assert.equal(unrelated.error.code,'target_reconciliation_required');
 assert.equal(Object.keys(persisted.target_claims).length,0);
}));
test('native capacity pressure preserves legacy and prunes ordinary history',async()=>fixture(async path=>{
 const legacy=await seed('ensure_dashboard_widget',widget,'legacy-capacity');
 const ordinaryKey=await seed('update_view',ordinary,'ordinary-capacity');
 const state=await get(path);convertLegacy(state,legacy,new Date(Date.now()-60000).toISOString());
 state.entries[ordinaryKey].updated_at=new Date(Date.now()-10000).toISOString();
 await save(path,state);
 process.env.NOTION_MCP_IDEMPOTENCY_MAX_ENTRIES='1';
 const next=await beginIdempotentRequest('ensure_dashboard_widget',{...widget,name:'new-capacity',idempotency_key:'new-capacity'},'new-capacity');
 const persisted=await get(path);
 assert.ok(persisted.entries[legacy],'legacy evidence must survive capacity pruning');
 assert.equal(persisted.entries[ordinaryKey],undefined);
 assert.equal(next.action,'rejected');
 assert.equal(next.error.code,'target_reconciliation_required');
}));
