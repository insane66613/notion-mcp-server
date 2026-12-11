// TEST FIXTURE ONLY. The actual service enforces unified handler attestation before transport.
import type { Readable, Writable } from "node:stream";
import { MAX_MUTATION_FRAME_BYTES } from "../../src/protected-mutation-service/protocol.js";
import type { createGatewayFrameHandler } from "./pr39-legacy-gateway-wire.js";

const MAX_HOST_FRAME = 16 * 1024;
const SID = /^S-1-(?:[0-9]+-){1,15}[0-9]+$/;

// Only the immutable native service host may construct these private frames.
// This is inherited anonymous stdio, NOT a public socket or an authorization
// mechanism. The child must be launched under the separately approved service
// identity with independently verified credentials and ledger. No standalone
// production executable or environment-selected credential fallback is supplied.
export async function runTrustedStdioWorker(input: Readable, output: Writable,
  handle: ReturnType<typeof createGatewayFrameHandler>): Promise<void> {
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
    const reply = await handle({ transport: "windows_named_pipe", remote: false, sid: envelope.gateway_sid }, frame);
    if (!reply) throw Error("worker reply unavailable");
    const payload = Buffer.from(JSON.stringify(reply));
    if (!payload.length || payload.length > MAX_MUTATION_FRAME_BYTES) throw Error("worker reply bounds");
    const header = Buffer.alloc(4); header.writeUInt32LE(payload.length, 0);
    await new Promise<void>((resolve, reject) => output.write(Buffer.concat([header, payload]), e => e ? reject(e) : resolve()));
  }
  if (pending.length) throw Error("incomplete host frame");
}