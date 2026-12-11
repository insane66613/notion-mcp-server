import { describe, expect, it } from "vitest";
import { encodeGatewayFrame, decodeGatewayFrame } from "../src/coordination/native-gateway-transport.js";
import type { ProtectedMutationRequest } from "../src/coordination/protected-mutation-client.js";

const request: ProtectedMutationRequest = {
  version: 1, operation: "ensure_dashboard_widget",
  payload: { view_id: "11111111111111111111111111111111" },
  idempotency_key: "strict-key",
  correlation_id: "22222222-2222-4222-8222-222222222222",
};
function packed(text:string):Buffer {
  const body=Buffer.from(text);
  const header=Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header,body]);
}

describe("receipt-bound native gateway IPC framing",()=>{
  it("encodes exactly one bounded request without credential fields",()=>{
    const frame=encodeGatewayFrame(request);
    expect(frame.readUInt32LE(0)).toBe(frame.length-4);
    expect(JSON.parse(frame.subarray(4).toString())).toEqual(request);
    expect(frame.toString()).not.toContain("NOTION_TOKEN");
  });
  it("rejects oversized payload before any native send",()=>{
    expect(()=>encodeGatewayFrame({...request,idempotency_key:"x".repeat(10_000)}))
      .toThrow("native gateway request out of bounds");
  });
  it("decodes a bounded canonical native reply",()=>{
    const reply={version:1,operation:request.operation,idempotency_key:request.idempotency_key,
      correlation_id:request.correlation_id,state:"hold"};
    expect(decodeGatewayFrame(packed(JSON.stringify(reply)))).toEqual(reply);
  });
  it("rejects inconsistent frame length, trailing bytes and empty reply",()=>{
    const correct=packed('{"ok":false}');
    const truncated=correct.subarray(0,correct.length-1);
    const trailing=Buffer.concat([correct,Buffer.from([0])]);
    for(const b of [Buffer.alloc(0),Buffer.alloc(4),truncated,trailing])
      expect(()=>decodeGatewayFrame(b)).toThrow("native gateway reply invalid");
  });
  it("rejects malformed and noncanonical JSON before trusted result classification",()=>{
    for(const invalid of ['{"ok":true,}', ' {"ok":true}', '{"ok":true, "id":1}',
      '{"ok":true,"ok":false}', 'null', '[]'])
      expect(()=>decodeGatewayFrame(packed(invalid))).toThrow();
    const bad=Buffer.concat([Buffer.from([2,0,0,0]),Buffer.from([0xc3,0x28])]);
    expect(()=>decodeGatewayFrame(bad)).toThrow();
  });
});
