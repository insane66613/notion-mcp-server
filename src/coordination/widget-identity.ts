import { createHash } from "node:crypto";
import { types } from "node:util";
import type { Fingerprint, ReceiptScope, WidgetKey } from "./dashboard-widget-receipts.js";

// Original implementation; PR19 research is design-only, no imported code.
// Input is the resolved CREATE intent, not raw tool args or provider readback.
// Caller must resolve aliases and compile filters first. Do not strip fields,
// substitute readback defaults, or silently turn explicit undefined into absence.
const VERSION = 1;
const DOMAIN = "notionawkoy:dashboard-widget:create-intent:v1\0";
const FIELDS = new Set(["view_id", "data_source_id", "name", "type", "filter",
  "sorts", "quick_filters", "configuration", "placement"]);

// Bound both traversal work and serialized bytes before allocating a digest input.
const MAX_INTENT_NODES = 12_000;
const MAX_CONTAINER_ENTRIES = 2_048;
const MAX_STRING_JSON_BYTES = 32 * 1024;
const MAX_INTENT_JSON_BYTES = 256 * 1024;

function invalid(): never { throw new Error("invalid dashboard widget identity or intent"); }

function uuid(value: unknown): string {
  if (typeof value !== "string" ||
      !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value)) invalid();
  const id = value.replace(/-/g, "").toLowerCase();
  if (/^0{32}$/.test(id)) invalid();
  return id;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || types.isProxy(value) || Array.isArray(value)) invalid();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) invalid();
  const keys = Reflect.ownKeys(value);
  if (keys.length > MAX_CONTAINER_ENTRIES) invalid();
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    if (typeof key !== "string") invalid();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) invalid();
    result[key] = descriptor.value;
  }
  return result;
}

// Emit keys directly in lexical order rather than trusting JSON object
// enumeration. Meter each component before building the canonical digest input.
type CanonicalBudget = { nodes: number; bytes: number };
function charge(encoded: string, budget: CanonicalBudget): string {
  const bytes = Buffer.byteLength(encoded, "utf8");
  if (bytes > MAX_STRING_JSON_BYTES || budget.bytes + bytes > MAX_INTENT_JSON_BYTES)
    invalid();
  budget.bytes += bytes;
  return encoded;
}
function canonical(value: unknown, budget: CanonicalBudget = { nodes: 0, bytes: 0 },
  ancestors = new Set<object>(), depth = 0): string {
  if (depth > 100 || ++budget.nodes > MAX_INTENT_NODES) invalid();
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return charge(JSON.stringify(value), budget);
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0) ||
        (Number.isInteger(value) && !Number.isSafeInteger(value))) invalid();
    return charge(JSON.stringify(value), budget);
  }
  if (typeof value !== "object" || types.isProxy(value) || ancestors.has(value)) invalid();
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length > MAX_CONTAINER_ENTRIES ||
          Object.getPrototypeOf(value) !== Array.prototype ||
          Reflect.ownKeys(value).length !== value.length + 1) invalid();
      const parts: string[] = [];
      charge("[", budget);
      for (let i = 0; i < value.length; i++) {
        if (i > 0) charge(",", budget);
        const d = Object.getOwnPropertyDescriptor(value, String(i));
        if (!d?.enumerable || !("value" in d)) invalid();
        parts.push(canonical(d.value, budget, ancestors, depth + 1));
      }
      charge("]", budget);
      return "[" + parts.join(",") + "]";
    }
    const entries = record(value);
    const keys = Object.keys(entries).sort();
    const parts: string[] = [];
    charge("{", budget);
    for (const [index, key] of keys.entries()) {
      if (index > 0) charge(",", budget);
      const encodedKey = charge(JSON.stringify(key), budget);
      charge(":", budget);
      parts.push(encodedKey + ":" + canonical(entries[key], budget, ancestors, depth + 1));
    }
    charge("}", budget);
    return "{" + parts.join(",") + "}";
  } finally { ancestors.delete(value); }
}

export type WidgetIntentIdentity = Readonly<{
  key: Readonly<WidgetKey>;
  fingerprint: Readonly<Fingerprint>;
}>;

// Omitted fields are distinct from explicit null, empty arrays, or default
// placement. This conservative create-intent contract is NOT the existing
// provider-drift comparison, which intentionally collapses some defaults.
export function fingerprintWidgetIntent(input: unknown): WidgetIntentIdentity {
  const intent = record(input);
  if (Object.keys(intent).some(key => !FIELDS.has(key))) invalid();
  const dashboardId = uuid(intent.view_id);
  intent.view_id = dashboardId;
  intent.data_source_id = uuid(intent.data_source_id);
  const name = intent.name;
  if (typeof name !== "string" || name.length > 1024) invalid();
  const logical = name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
  if (!logical || logical.length > 256 || /\p{C}/u.test(logical)) invalid();
  if (typeof intent.type !== "string" || !intent.type || intent.type === "dashboard") invalid();
  const sha256 = createHash("sha256").update(DOMAIN, "utf8").update(canonical(intent), "utf8").digest("hex");
  return Object.freeze({
    key: Object.freeze({ dashboardId, widgetName: logical }),
    fingerprint: Object.freeze({ version: VERSION, sha256 }),
  });
}

// The installed SDK uses root user.id and bot.workspace_id (not bot.id).
// Only call with the raw authenticated users.me result from the same client
// that will perform the write. This parser validates shape, not authenticity
// or permissions; never pass tool arguments or a fabricated identity here.
export function parseWidgetReceiptScope(response: unknown): Readonly<ReceiptScope> {
  const user = record(response);
  if (user.object !== "user" || user.type !== "bot" ||
      "workspaceId" in user || "workspace_id" in user || "principalId" in user) invalid();
  const bot = record(user.bot);
  if ("id" in bot || "workspaceId" in bot || "principalId" in bot) invalid();
  return Object.freeze({ principalId: uuid(user.id), workspaceId: uuid(bot.workspace_id) });
}
