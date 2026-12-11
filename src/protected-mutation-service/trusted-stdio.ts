import type { Readable, Writable } from "node:stream";
import { MAX_MUTATION_FRAME_BYTES } from "./protocol.js";
import { isUnifiedGatewayFrameHandler, type createUnifiedGatewayFrameHandler } from "./gateway-wire.js";

const MAX_HOST_FRAME = 16 * 1024;
const SID = /^S-1-(?:[0-9]+-){1,15}[0-9]+$/;
const SOURCE_SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const CHALLENGED_PROBE = /^\{"version":1,"operation":"native_bootstrap_probe","challenge":"([a-f0-9]{64})"\}$/;
const STARTUP_EPOCH = /^[a-f0-9]{32}$/;

// This proof can only come from operator-verified service bootstrap, not IPC.
// It does not contain or expose the Notion credential itself.
export type NativeBootstrapProof = Readonly<{
  gatewaySid: string; sourceSha: string; ledgerSha256: string;
  credentialReceiptSha256: string; startupEpoch: string;
  exclusiveNativeWorker: true;
}>;
export type NativeBootstrapCheck = () => Promise<NativeBootstrapProof>;

// Only the immutable native service host may construct these private frames.
// This is inherited anonymous stdio, NOT a public socket or an authorization
// mechanism. The child must be launched under the separately approved service
// identity with independently verified credentials and ledger. No standalone
// production executable or environment-selected credential fallback is supplied.
export async function runTrustedStdioWorker(input: Readable, output: Writable,
  handle: ReturnType<typeof createUnifiedGatewayFrameHandler>,
  bootstrap?: NativeBootstrapCheck): Promise<void> {
  if(!isUnifiedGatewayFrameHandler(handle))throw Error("unified authority required");
  let pending = Buffer.alloc(0);
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (pending.length + bytes.length > MAX_HOST_FRAME + 4) throw Error("host frame bounds");
    pending = Buffer.concat([pending, bytes]);
    if (pending.length < 4) continue;
    const length = pending.readUInt32LE(0);
    if (!length || length > MAX_HOST_FRAME || pending.length > length + 4) throw Error("host frame bounds");
    if (pending.length < length + 4) continue;
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(pending.subarray(4));
    const raw: unknown = JSON.parse(text);
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || JSON.stringify(raw) !== text) throw Error("host frame invalid");
    const envelope = raw as Record<string, unknown>;
    if (Object.keys(envelope).length !== 3 || envelope.version !== 1 || typeof envelope.gateway_sid !== "string" || !SID.test(envelope.gateway_sid) ||
        typeof envelope.frame_b64 !== "string") throw Error("host frame invalid");
    const frame = Buffer.from(envelope.frame_b64, "base64");
    if (!frame.length || frame.length > MAX_MUTATION_FRAME_BYTES || frame.toString("base64") !== envelope.frame_b64) throw Error("host frame invalid");
    pending = Buffer.alloc(0);
    let reply: unknown;
    const requestText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(frame);
    const probe = CHALLENGED_PROBE.exec(requestText);
    // Any malformed attempt at the reserved native control operation
    // is a transport error, never a mutation-capable gateway frame.
    if (!probe) {
      // Escaped JSON operation names must not evade the reserved namespace.
      let reserved = requestText.includes("native_bootstrap_probe");
      if (!reserved) {
        try {
          const candidate: unknown = JSON.parse(requestText);
          reserved = !!candidate && typeof candidate === "object" &&
            !Array.isArray(candidate) &&
            (candidate as Record<string, unknown>).operation === "native_bootstrap_probe";
        } catch { /* Malformed non-probe JSON remains a normal refused frame. */ }
      }
      if (reserved) throw Error("native bootstrap probe invalid");
    }
    if (probe) {
      // Distinct native challenges defeat a cached earlier startup response.
      // The proof is recomputed here, without invoking a provider mutation.
      if (!bootstrap) throw Error("native worker not provisioned");
      const proof = await bootstrap();
      if (!proof || proof.gatewaySid !== envelope.gateway_sid || !SID.test(proof.gatewaySid) ||
          !SOURCE_SHA.test(proof.sourceSha) || !DIGEST.test(proof.ledgerSha256) ||
          !DIGEST.test(proof.credentialReceiptSha256) ||
          !STARTUP_EPOCH.test(proof.startupEpoch) ||
          proof.exclusiveNativeWorker !== true)
        throw Error("native bootstrap proof unavailable");
      reply = { version: 1, kind: "native_bootstrap_verified",
        source_sha: proof.sourceSha, ledger_sha256: proof.ledgerSha256,
        credential_receipt_sha256: proof.credentialReceiptSha256,
        challenge: probe[1], worker_epoch: proof.startupEpoch,
        exclusive_native_worker: true };
    } else {
      reply = await handle({ transport: "windows_named_pipe", remote: false, sid: envelope.gateway_sid }, frame);
    }
    if (!reply) throw Error("worker reply unavailable");
    const payload = Buffer.from(JSON.stringify(reply));
    if (!payload.length || payload.length > MAX_MUTATION_FRAME_BYTES) throw Error("worker reply bounds");
    const header = Buffer.alloc(4); header.writeUInt32LE(payload.length, 0);
    await new Promise<void>((resolve, reject) => output.write(Buffer.concat([header, payload]), e => e ? reject(e) : resolve()));
  }
  if (pending.length) throw Error("incomplete host frame");
}