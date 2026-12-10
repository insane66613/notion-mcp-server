import { fingerprintWidgetIntent } from "../coordination/widget-identity.js";

// V1 deliberately admits only the minimal table-widget CREATE. Advanced
// filters/configuration/placement require the shared canonical verifier.
export const MAX_MUTATION_FRAME_BYTES = 8 * 1024;
export const MUTATION_OPERATION = "dashboard.widget_create" as const;
export type WidgetIntent = Readonly<{
  view_id: string; data_source_id: string; name: string; type: "table";
}>;
export type MutationRequest = Readonly<{
  version: 1; operation: typeof MUTATION_OPERATION; payload: WidgetIntent;
  idempotency_key: string; correlation_id: string;
}>;
export function canonicalId(value: unknown): string | undefined {
  if (typeof value !== "string" ||
      !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value)) return;
  const id = value.replace(/-/g, "").toLowerCase();
  return /^0{32}$/.test(id) ? undefined : id;
}
function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key));
}
export function parseMutationFrame(frame: Uint8Array): MutationRequest | undefined {
  try {
    if (!(frame instanceof Uint8Array) || !frame.byteLength ||
        frame.byteLength > MAX_MUTATION_FRAME_BYTES) return;
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(frame);
    const raw: unknown = JSON.parse(text);
    // Exact compact JSON.stringify framing is mandatory. In particular, do
    // not accept duplicate keys or ambiguous escaped/numeric spellings.
    if (JSON.stringify(raw) !== text ||
        !exactKeys(raw, ["version", "operation", "payload", "idempotency_key", "correlation_id"]) ||
        raw.version !== 1 || raw.operation !== MUTATION_OPERATION ||
        !exactKeys(raw.payload, ["view_id", "data_source_id", "name", "type"])) return;
    const view_id = canonicalId(raw.payload.view_id);
    const data_source_id = canonicalId(raw.payload.data_source_id);
    const correlation_id = canonicalId(raw.correlation_id);
    const name = raw.payload.name;
    if (!view_id || !data_source_id || !correlation_id ||
        typeof name !== "string" || !name.trim() || name.length > 256 ||
        /\p{C}/u.test(name) || raw.payload.type !== "table") return;
    const payload = Object.freeze({ view_id, data_source_id, name, type: "table" as const });
    // Bind the wire key to the existing durable receipt fingerprint. No
    // independent caller-selected nonce can escape the widget ledger.
    const { fingerprint } = fingerprintWidgetIntent(payload);
    if (raw.idempotency_key !== fingerprint.sha256) return;
    return Object.freeze({ version: 1, operation: MUTATION_OPERATION,
      payload, idempotency_key: fingerprint.sha256, correlation_id });
  } catch { return; }
}

// Shared narrow gateway contract. Never discard fields affecting provider intent.
// False presentation/dry-run flags may be omitted from the mutation intent.
export function canonicalGatewayWidgetIntent(operation: unknown, value: unknown): WidgetIntent | undefined {
  if (operation !== "create_view" && operation !== "ensure_dashboard_widget") return;
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return;
  const allowed = new Set(["view_id", "data_source_id", "name", "type", "verbose", ...(operation === "ensure_dashboard_widget" ? ["dry_run"] : [])]);
  const fields: Record<string, unknown> = Object.create(null);
  for (const field of Reflect.ownKeys(value)) {
    if (typeof field !== "string" || !allowed.has(field)) return;
    const d = Object.getOwnPropertyDescriptor(value, field);
    if (!d || !("value" in d) || !d.enumerable) return;
    fields[field] = d.value;
  }
  if (Object.hasOwn(fields, "verbose") && fields.verbose !== false) return;
  if (Object.hasOwn(fields, "dry_run") && fields.dry_run !== false) return;
  const view_id = canonicalId(fields.view_id), data_source_id = canonicalId(fields.data_source_id);
  const name = fields.name;
  if (!view_id || !data_source_id || typeof name !== "string" || !name.trim() || name.length > 256 || /\p{C}/u.test(name) || fields.type !== "table") return;
  const intent = Object.freeze({ view_id, data_source_id, name, type: "table" as const });
  try { fingerprintWidgetIntent(intent); }
  catch { return; }
  return intent;
}
export function minimalGatewayWidgetIntent(operation: unknown, value: unknown, key: unknown): WidgetIntent | undefined {
  const intent = canonicalGatewayWidgetIntent(operation, value);
  return intent && key === fingerprintWidgetIntent(intent).fingerprint.sha256 ? intent : undefined;
}