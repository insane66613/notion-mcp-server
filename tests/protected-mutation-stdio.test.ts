import { Readable, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { runTrustedStdioWorker } from "../src/protected-mutation-service/trusted-stdio.js";
import type { createGatewayFrameHandler } from "../src/protected-mutation-service/gateway-wire.js";

const sid = "S-1-5-80-100-200-300-400-500";
const frame = Buffer.from("{\"test\":true}");
const body = JSON.stringify({ version: 1, gateway_sid: sid, frame_b64: frame.toString("base64") });
const pack = (body: string) => { const payload = Buffer.from(body); const h = Buffer.alloc(4); h.writeUInt32LE(payload.length); return Buffer.concat([h, payload]); };
const sink = () => { const chunks: Buffer[] = []; return { chunks, out: new Writable({ write(chunk, _, cb) { chunks.push(Buffer.from(chunk)); cb(); } }) }; };
const reply = { version: 1 as const, operation: "create_view" as const, idempotency_key: "key", correlation_id: "corr", state: "hold" as const };
const worker = () => vi.fn(async () => reply);

describe("trusted inherited stdio worker framing", () => {
  it("reassembles one split frame and writes a bounded reply", async () => {
    const h = worker(), { chunks, out } = sink(), bytes = pack(body);
    await runTrustedStdioWorker(Readable.from([bytes.subarray(0, 2), bytes.subarray(2, 10), bytes.subarray(10)]), out, h);
    expect(h).toHaveBeenCalledExactlyOnceWith({ transport: "windows_named_pipe", remote: false, sid }, frame);
    const encoded = Buffer.concat(chunks);
    expect(encoded.readUInt32LE(0)).toBe(encoded.length - 4);
    expect(JSON.parse(encoded.subarray(4).toString())).toEqual(reply);
  });
  it("rejects duplicate fields, noncanonical base64, extras and incomplete frames before handler", async () => {
    const h = worker();
    for (const bytes of [pack(body.replace('"version":1', '"version":1,"version":1')), pack(body.replace(frame.toString("base64"), "!")), Buffer.concat([pack(body), Buffer.from([1])]), pack(body).subarray(0, 7), Buffer.alloc(16389)]) {
      await expect(runTrustedStdioWorker(Readable.from([bytes]), sink().out, h)).rejects.toThrow();
    }
    expect(h).not.toHaveBeenCalled();
  });
  it("does not retry an unavailable child reply", async () => {
    const h = vi.fn(async () => undefined) as ReturnType<typeof createGatewayFrameHandler>;
    await expect(runTrustedStdioWorker(Readable.from([pack(body)]), sink().out, h)).rejects.toThrow("worker reply unavailable");
    expect(h).toHaveBeenCalledTimes(1);
  });
});