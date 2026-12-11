import { createHash } from "node:crypto";
import type { Fingerprint, ReceiptScope, WidgetKey } from "./dashboard-widget-receipts.js";

// Offline planning only: hashes and sanitized IDs in the incumbent dispatch
// JSON v1 do not establish authenticated scope or resolved v2 create intent.
export type LegacyEvidence = Readonly<{
  keyHash: string; operation: string; state: string; requestFingerprint: string;
  targetFingerprint: string; credentialBindingHash: string | null;
  targetClaims: readonly string[] | null; effects: readonly string[]; resultOk: boolean | null;
}>;
export type Resolution = { kind: "external" } | {
  kind: "widget"; scope: ReceiptScope; key: WidgetKey; fingerprint: Fingerprint;
  verifiedProviderId?: string;
};
export type LegacyProof = {
  sha256: string; count: number;
  // Trusted offline operator evidence, NOT caller input. Must establish complete
  // quiesced history including pruned records, and independent native identity.
  verifyComplete: (sha256: string, count: number) => boolean;
  reconcile: (evidence: LegacyEvidence) => Resolution | undefined;
};
export type MigratedWidget = {
  scope: ReceiptScope; key: WidgetKey; fingerprint: Fingerprint;
  state: "VERIFIED" | "AMBIGUOUS"; providerId: string | null;
};
const hex = /^[a-f0-9]{64}$/;
const prefixed = /^sha256:[a-f0-9]{64}$/;
const hash = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");
function bad(): never { throw new Error("legacy history requires reconciliation"); }
function obj(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return bad();
  return v as Record<string, unknown>;
}
function str(v: unknown, pattern: RegExp): string {
  if (typeof v !== "string" || !pattern.test(v)) return bad();
  return v;
}
function uuid(v: unknown): string {
  const n = str(v, /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i).replace(/-/g, "").toLowerCase();
  if (/^0{32}$/.test(n)) return bad();
  return n;
}
function strings(v: unknown, max: number): string[] {
  if (!Array.isArray(v) || v.length > max || v.some(x => typeof x !== "string")) return bad();
  return [...v];
}
export function planLegacyWidgetMigration(raw: Buffer, proof: LegacyProof): MigratedWidget[] {
  if (!Buffer.isBuffer(raw) || raw.length > 64 * 1024 * 1024 || !proof ||
      !hex.test(proof.sha256) || hash(raw) !== proof.sha256 ||
      !Number.isSafeInteger(proof.count) || proof.count < 1) return bad();
  const root = obj(JSON.parse(raw.toString("utf8")));
  // Exact incumbent atomicWriteJson serialization also rejects duplicate
  // members, trailing/truncated input and lossy decoding.
  if (!raw.equals(Buffer.from(JSON.stringify(root, null, 2) + "\n")) ||
      root.version !== 1 || typeof root.hash_salt !== "string" ||
      root.hash_salt.length < 32 || root.target_admission_witnesses !== undefined) return bad();
  const entries = obj(root.entries), claims = root.target_claims === undefined ? {} : obj(root.target_claims);
  if (Object.keys(entries).length !== proof.count || proof.verifyComplete(proof.sha256, proof.count) !== true) return bad();
  for (const [claim, owner] of Object.entries(claims)) {
    if (!prefixed.test(claim) || typeof owner !== "string" || !hex.test(owner) ||
        !Object.hasOwn(entries, owner) || !strings(obj(entries[owner]).target_claim_scopes, 2048).includes(claim)) return bad();
  }
  const rows: MigratedWidget[] = [];
  const names = new Set<string>(), providerIds = new Set<string>(), receiptIds = new Set<string>();
  for (const [keyHash, value] of Object.entries(entries)) {
    const e = obj(value);
    if (!hex.test(keyHash) || e.key_hash !== keyHash || typeof e.operation !== "string" || !e.operation ||
        !["completed", "pending", "indeterminate", "failed"].includes(String(e.state)) ||
        typeof e.downstream_write_attempted !== "boolean" ||
        !Number.isSafeInteger(e.downstream_write_count) || Number(e.downstream_write_count) < 0 ||
        e.downstream_write_attempted !== (Number(e.downstream_write_count) > 0) ||
        typeof e.updated_at !== "string" || !Number.isFinite(Date.parse(e.updated_at)) ||
        (e.state === "completed" && typeof e.operation_result_ok !== "boolean") ||
        !Array.isArray(e.attempts) || !e.attempts.length || e.attempts.length !== e.submitted_attempt_count) return bad();
    for (const attempt of e.attempts) {
      const id = uuid(obj(attempt).receipt_id);
      if (receiptIds.has(id)) return bad();
      receiptIds.add(id);
    }
    const scopes = e.target_claim_scopes === undefined ? null : strings(e.target_claim_scopes, 2048);
    if (scopes && (new Set(scopes).size !== scopes.length ||
        scopes.some(s => !prefixed.test(s) || claims[s] !== keyHash))) return bad();
    const effects = strings(e.effect_identifiers, 100);
    const evidence: LegacyEvidence = Object.freeze({
      keyHash, operation: e.operation, state: String(e.state),
      requestFingerprint: str(e.request_fingerprint, prefixed),
      targetFingerprint: str(e.target_fingerprint, prefixed),
      credentialBindingHash: e.credential_binding_hash == null ? null : str(e.credential_binding_hash, hex),
      targetClaims: scopes && Object.freeze(scopes), effects: Object.freeze(effects),
      resultOk: typeof e.operation_result_ok === "boolean" ? e.operation_result_ok : null,
    });
    const d = proof.reconcile(evidence);
    if (!d) return bad();
    if (d.kind === "external") {
      // Other operations must retain their original independent fence.
      if (e.operation === "ensure_dashboard_widget" || e.state !== "completed") return bad();
      continue;
    }
    if (d.kind !== "widget" || e.operation !== "ensure_dashboard_widget" ||
        (e.item_count != null && e.item_count !== 1)) return bad();
    const scope = { workspaceId: uuid(d.scope.workspaceId), principalId: uuid(d.scope.principalId) };
    const widgetName = str(d.key.widgetName, /^[\s\S]{1,1024}$/u).normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
    if (!widgetName || widgetName.length > 256 || /\p{C}/u.test(widgetName)) return bad();
    const key = { dashboardId: uuid(d.key.dashboardId), widgetName };
    const claim = "sha256:" + hash(JSON.stringify(["dashboard-widget", key.dashboardId, widgetName]));
    if (scopes !== null && (scopes.length !== 1 || scopes[0] !== claim || !evidence.credentialBindingHash)) return bad();
    const logical = JSON.stringify([scope.workspaceId, key.dashboardId, widgetName]);
    if (names.has(logical)) return bad();
    names.add(logical);
    if (!Number.isSafeInteger(d.fingerprint.version) || d.fingerprint.version < 1) return bad();
    const fingerprint = { version: d.fingerprint.version, sha256: str(d.fingerprint.sha256, hex) };
    let providerId: string | null = null;
    if (d.verifiedProviderId !== undefined) {
      providerId = uuid(d.verifiedProviderId);
      if (e.state !== "completed" || e.operation_result_ok !== true || !e.downstream_write_attempted ||
          !effects.some(v => { try { return uuid(v) === providerId; } catch { return false; } })) return bad();
      const id = JSON.stringify([scope.workspaceId, providerId]);
      if (providerIds.has(id)) return bad();
      providerIds.add(id);
    }
    rows.push({ scope, key, fingerprint, state: providerId ? "VERIFIED" : "AMBIGUOUS", providerId });
  }
  return rows;
}
