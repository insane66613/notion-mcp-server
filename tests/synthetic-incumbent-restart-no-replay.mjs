import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const filename = fileURLToPath(import.meta.url);
const cwd = fileURLToPath(new URL("../", import.meta.url));
const key = "strictly-synthetic-restart-test";
const item = {block_id:"synthetic-block",markdown:"synthetic test"};
const batch = {items:[item],idempotency_key:key,concurrency:1};

if (process.argv[2]) {
  const [role, incumbent] = process.argv.slice(2);
  assert.ok(process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH);
  if(role==="seed") {
    const old = await import(pathToFileURL(incumbent));
    const admitted=await old.beginIdempotentRequest("append_blocks",batch,key);
    assert.equal(admitted.action,"execute");
    await old.markDownstreamAttempt(admitted.context);
    console.log(JSON.stringify({role,admitted:admitted.action}));
  } else {
    const {dispatch,z}=await import("../build/dispatch/index.js");
    const {register}=await import("../build/operations/registry.js");
    let writes=0;
    register({name:"append_blocks",access:"write",batchable:true,schema:z.object({block_id:z.string(),markdown:z.string()}),
      handler:async()=>{writes++;return {ok:true,data:{id:"synthetic"}}}});
    const result=await dispatch("append_blocks",role==="batch"?batch:{...item,idempotency_key:key});
    assert.equal(writes,0);
    assert.equal(result.ok,false);
    assert.equal(result.error?.code,"idempotency_indeterminate");
    assert.equal(result.idempotency_receipt?.decision,"indeterminate");
    console.log(JSON.stringify({role,writes,receipt:result.idempotency_receipt.decision}));
  }
} else {
  const incumbent=process.env.DOT_INCUMBENT_LEDGER_MODULE;
  assert.ok(incumbent);
  const dir=await mkdtemp(join(tmpdir(),"notion-protected-no-replay-test-"));
  try {
    const env=Object.fromEntries(["SystemRoot","WINDIR","PATH","TEMP","TMP","LOCALAPPDATA","USERPROFILE"].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
    env.NOTION_MCP_IDEMPOTENCY_STATE_PATH=join(dir,"fixture.json");
    for(const role of ["seed","single","batch"]) {
      const result=spawnSync(process.execPath,[filename,role,incumbent],{cwd,env,encoding:"utf8",timeout:20000,windowsHide:true});
      assert.equal(result.status,0,result.stderr);
      console.log(result.stdout.trim().split(/\r?\n/).at(-1));
    }
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
}
