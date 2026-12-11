import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { encodeGatewayFrame, decodeGatewayFrame, verifyGatewayArtifactManifest, approvedSingleFilePackage, type GatewayArtifactManifest } from "../src/coordination/native-gateway-transport.js";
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

const sha256=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
describe("exact immutable gateway artifact authority",()=>{
  const approval={SourceSha:"1".repeat(40),
    ServiceSid:"S-1-5-80-100-200-300-400-500",
    GatewaySid:"S-1-5-80-600-700-800-900-1000"};
  const receipt=Buffer.from(JSON.stringify(approval));
  const exe=Buffer.from("test-only pinned single-file executable");
  const manifest:GatewayArtifactManifest={
    schema:"notionawkoy-gateway-artifacts-v1",approval_model:"exact_binary_only",source_sha:approval.SourceSha,
    gateway_sid:approval.GatewaySid,worker_sid:approval.ServiceSid,
    gateway_receipt_sha256:sha256(receipt),client_sha256:sha256(exe),
    package_kind:"framework-dependent-single-file",
  };
  it("rejects extra .NET application DLL/dependency/runtime files",()=>{
    expect(approvedSingleFilePackage(["NotionAwkoyGatewayClient.exe"])).toBe(true);
    for(const extra of ["NotionAwkoyGatewayClient.dll",
      "NotionAwkoyGatewayClient.deps.json","NotionAwkoyGatewayClient.runtimeconfig.json"])
      expect(approvedSingleFilePackage(["NotionAwkoyGatewayClient.exe",extra])).toBe(false);
    expect(approvedSingleFilePackage([])).toBe(false);
  });
  it("requires an independently pinned matching receipt and one complete binary",()=>{
    expect(verifyGatewayArtifactManifest(approval,manifest,receipt,exe)).toBe(true);
    expect(verifyGatewayArtifactManifest(approval,manifest,receipt,Buffer.concat([exe,Buffer.from([0])]))).toBe(false);
    expect(verifyGatewayArtifactManifest(approval,manifest,Buffer.concat([receipt,Buffer.from([32])]),exe)).toBe(false);
    expect(verifyGatewayArtifactManifest(approval,{...manifest,client_sha256:"0".repeat(64)},receipt,exe)).toBe(false);
  });
  it("refuses swapped principal, source, schema, and package type",()=>{
    expect(verifyGatewayArtifactManifest(approval,{...manifest,source_sha:"2".repeat(40)},receipt,exe)).toBe(false);
    expect(verifyGatewayArtifactManifest(approval,{...manifest,gateway_sid:approval.ServiceSid},receipt,exe)).toBe(false);
    expect(verifyGatewayArtifactManifest({...approval,GatewaySid:approval.ServiceSid},manifest,receipt,exe)).toBe(false);
    expect(verifyGatewayArtifactManifest(approval,{...manifest,schema:"wrong" as GatewayArtifactManifest["schema"]},receipt,exe)).toBe(false);
    expect(verifyGatewayArtifactManifest(approval,{...manifest,approval_model:undefined as unknown as GatewayArtifactManifest["approval_model"]},receipt,exe)).toBe(false);
    expect(verifyGatewayArtifactManifest(approval,{...manifest,approval_model:"source_label_only" as GatewayArtifactManifest["approval_model"]},receipt,exe)).toBe(false);
    expect(verifyGatewayArtifactManifest(approval,{...manifest,package_kind:"multi-file" as GatewayArtifactManifest["package_kind"]},receipt,exe)).toBe(false);
  });
});
