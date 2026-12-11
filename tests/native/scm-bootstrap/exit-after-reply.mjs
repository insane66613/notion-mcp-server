// Synthetic SCM QA only. Never accesses Notion, credentials, or a ledger.
// Reply to exactly one host frame, flush, then exit immediately.
let pending = Buffer.alloc(0);
process.stdin.on("data", part => {
  pending = Buffer.concat([pending, part]);
  if (pending.length < 4) return;
  const n = pending.readUInt32LE(0);
  if (n < 1 || n > 16384 || pending.length !== n + 4) process.exit(71);
  const response = Buffer.from(JSON.stringify({version:1,kind:"native_bootstrap_verified",
    source_sha:"0".repeat(40),ledger_sha256:"0".repeat(64),
    credential_receipt_sha256:"0".repeat(64),exclusive_native_worker:true}));
  const framed = Buffer.alloc(4 + response.length);
  framed.writeUInt32LE(response.length, 0);
  response.copy(framed, 4);
  process.stdout.write(framed, () => process.exit(0));
});
process.stdin.on("end", () => process.exit(72));
