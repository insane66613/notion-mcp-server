import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { register } from "./registry.js";
import { tryHandler } from "../utils/handler.js";
import { notionId } from "../schema/id.js";
import { getClient } from "../services/notion.js";
import { clientAuthorizationPartition } from "../services/client-partition.js";

export interface VisualDependencyRecord {
  dependency_id: string;
  source_id: string;
  component_id: string;
  block_id?: string;
  page_id?: string;
  coalesce_window_ms: number;
  status: "fresh" | "stale" | "refresh_pending" | "failed";
  last_event_id?: string;
  last_refreshed_at?: string;
  last_error?: string;
  retry_count: number;
}

export interface RefreshReceipt {
  event_id: string;
  source_id: string;
  event_type: string;
  verification_mode: "manual" | "signed";
  received_at: string;
  outcome: "marked_stale" | "deduplicated" | "ignored_bot_loop" | "coalesced" | "no_dependents";
  affected_components: string[];
}

const MAX_AUTHORIZATION_PARTITIONS = 32;
const MAX_DEPENDENCIES = 128;
const MAX_EVENT_RECEIPTS = 256;
const MAX_IDENTIFIER_LENGTH = 256;

interface VisualRefreshState {
  dependencies: Map<string, VisualDependencyRecord>;
  eventReceipts: Map<string, RefreshReceipt>;
  lastSourceEventMs: Map<string, number>;
}

const partitions = new Map<string, VisualRefreshState>();

function newState(): VisualRefreshState {
  return { dependencies: new Map(), eventReceipts: new Map(), lastSourceEventMs: new Map() };
}

async function currentAuthorizationPartition(): Promise<string | undefined> {
  // The production SDK client is bound to the effective Notion credential.
  // An unbound client only has an object-identity symbol: deny rather than
  // guessing or obtaining a scope from caller-provided data.
  const key = clientAuthorizationPartition(await getClient());
  return typeof key === "string" ? key : undefined;
}

function scopeUnavailable() {
  return {
    ok: false as const,
    error: {
      code: "visual_refresh_scope_unavailable",
      message: "No trusted Notion credential is bound to this visual refresh operation.",
      fix: "Use a configured Notion authorization and retry this operation.",
    },
  };
}

function capacityReached() {
  return {
    ok: false as const,
    error: {
      code: "visual_refresh_capacity_reached",
      message: "The process-local visual refresh registry has reached its capacity.",
      fix: "Reuse an existing dependency or review the service capacity with its operator.",
    },
  };
}

function writeState(key: string): VisualRefreshState | undefined {
  const prior = partitions.get(key);
  if (prior) return prior;
  // Do not evict another authorization's dependencies to admit a new one.
  if (partitions.size >= MAX_AUTHORIZATION_PARTITIONS) return undefined;
  const state = newState();
  partitions.set(key, state);
  return state;
}

function rememberReceipt(state: VisualRefreshState, receipt: RefreshReceipt): void {
  if (state.eventReceipts.size >= MAX_EVENT_RECEIPTS) {
    const oldest = state.eventReceipts.keys().next().value;
    if (oldest !== undefined) state.eventReceipts.delete(oldest);
  }
  state.eventReceipts.set(receipt.event_id, receipt);
}

function visualNotionId(kind?: Parameters<typeof notionId>[0]) {
  return notionId(kind).refine((value) => value.length <= MAX_IDENTIFIER_LENGTH);
}

export function verifyWebhookSignature(
  payloadText: string,
  signatureHeader: string | undefined,
  verificationSecret: string
): boolean {
  if (!signatureHeader || !verificationSecret) return false;
  const expected = `sha256=${createHmac("sha256", verificationSecret).update(payloadText, "utf8").digest("hex")}`;
  const a = Buffer.from(signatureHeader.trim(), "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function resetVisualRefreshState(): void {
  partitions.clear();
}

register({
  name: "register_visual_dependency",
  access: "write",
  domain: "visuals",
  description:
    "Register a process-local visual dependency scoped to the current Notion authorization. State is bounded and lost on restart; webhook HTTP ingress is disabled.",
  batchable: false,
  schema: z.object({
    source_id: visualNotionId().describe("Canonical data_source_id or page_id observed."),
    component_id: z.string().min(1).max(MAX_IDENTIFIER_LENGTH),
    block_id: visualNotionId("block").optional(),
    page_id: visualNotionId().optional(),
    coalesce_window_ms: z.number().int().min(0).max(300_000).default(5000),
  }),
  example: {
    source_id: "<data-source-id>",
    component_id: "paternity-chronology",
    block_id: "<embed-block-id>",
  },
  handler: tryHandler(async ({ source_id, component_id, block_id, page_id, coalesce_window_ms }) => {
    const key = await currentAuthorizationPartition();
    if (!key) return scopeUnavailable();
    const state = writeState(key);
    if (!state) return capacityReached();
    const { dependencies } = state;
    const dependency_key = JSON.stringify([source_id, component_id]);
    if (!dependencies.has(dependency_key) && dependencies.size >= MAX_DEPENDENCIES) {
      return capacityReached();
    }
    const dependency_id = `${source_id}:${component_id}`;
    const rec: VisualDependencyRecord = {
      dependency_id,
      source_id,
      component_id,
      block_id,
      page_id,
      coalesce_window_ms,
      status: "fresh",
      retry_count: 0,
    };
    dependencies.set(dependency_key, rec);
    return { ok: true, data: rec };
  }),
});

register({
  name: "process_visual_refresh_event",
  access: "write",
  domain: "visuals",
  description:
    "Process an explicitly declared manual or service-secret-signed event, with process-local deduplication and staleness state. Recent receipts are bounded and scoped to the current Notion authorization. No durable receipt, public webhook ingress, or restart recovery is provided.",
  batchable: false,
  schema: z.object({
    event_id: z.string().min(1).max(MAX_IDENTIFIER_LENGTH),
    event_type: z.string().min(1).max(MAX_IDENTIFIER_LENGTH),
    source_id: visualNotionId(),
    actor_type: z.enum(["user", "bot", "system"]).default("user"),
    verification_mode: z.enum(["manual", "signed"]).describe(
      "Explicit trust mode: manual is an authorized operator assertion; signed requires a service-owned HMAC key."
    ),
    origin_component_id: z.string().max(MAX_IDENTIFIER_LENGTH).optional(),
    raw_payload: z.string().min(1).max(65_536).optional(),
    signature: z.string().min(1).max(128).optional(),
    verification_secret: z.never().optional().describe("Caller-supplied verification secrets are forbidden."),
    now_ms: z.number().finite().optional(),
  }).superRefine((input, ctx) => {
    if (input.verification_mode === "signed") {
      if (!input.raw_payload) ctx.addIssue({
        code: "custom", path: ["raw_payload"], message: "Signed mode requires raw_payload.",
      });
      if (!input.signature) ctx.addIssue({
        code: "custom", path: ["signature"], message: "Signed mode requires signature.",
      });
    } else if (input.raw_payload !== undefined || input.signature !== undefined) {
      ctx.addIssue({
        code: "custom", path: ["verification_mode"],
        message: "Manual mode cannot claim signed payload or signature verification.",
      });
    }
  }),
  example: {
    event_id: "evt-123",
    event_type: "page.content_updated",
    source_id: "<data-source-id>",
    verification_mode: "manual",
  },
  handler: tryHandler(async (input) => {
    const key = await currentAuthorizationPartition();
    if (!key) return scopeUnavailable();
    if (input.verification_mode === "signed") {
      // Never accept a caller-selected key: that would authenticate nothing.
      const serverSecret = process.env.NOTION_VISUAL_REFRESH_HMAC_SECRET;
      if (!serverSecret?.trim()) {
        return {
          ok: false,
          error: {
            code: "visual_refresh_signing_not_configured",
            message: "Signed refresh event processing requires a service-owned HMAC secret.",
            fix: "Configure the dedicated signing secret in the authorized isolated service runner.",
          },
        };
      }
      if (!verifyWebhookSignature(input.raw_payload!, input.signature, serverSecret)) {
        return {
          ok: false,
          error: {
            code: "invalid_webhook_signature",
            message: "HMAC-SHA256 event signature verification failed.",
            fix: "Verify the canonical event payload and service-owned signing key.",
          },
        };
      }
      // A signature on arbitrary bytes must not authorize different asserted
      // event metadata. This is a canonical internal envelope, NOT native
      // Notion webhook ingestion.
      let signedEvent: Record<string, unknown> | null = null;
      try {
        const decoded: unknown = JSON.parse(input.raw_payload!);
        if (decoded !== null && typeof decoded === "object" && !Array.isArray(decoded))
          signedEvent = decoded as Record<string, unknown>;
      } catch {
        // Return the same bounded identity error without leaking the payload.
      }
      if (!signedEvent ||
          signedEvent.event_id !== input.event_id ||
          signedEvent.source_id !== input.source_id ||
          signedEvent.event_type !== input.event_type ||
          signedEvent.actor_type !== input.actor_type ||
          signedEvent.origin_component_id !== input.origin_component_id ||
          signedEvent.now_ms !== input.now_ms) {
        return {
          ok: false,
          error: {
            code: "signed_event_identity_mismatch",
            message: "Signed payload must match the asserted canonical event identity.",
            fix: "Sign the JSON envelope with matching event_id, source_id, event_type, actor_type, origin_component_id and now_ms."
          },
        };
      }
    }

    const state = writeState(key);
    if (!state) return capacityReached();
    const { dependencies, eventReceipts, lastSourceEventMs } = state;
    const prior = eventReceipts.get(input.event_id);
    if (prior) {
      if (prior.source_id !== input.source_id ||
          prior.event_type !== input.event_type ||
          prior.verification_mode !== input.verification_mode) {
        return {
          ok: false,
          error: {
            code: "visual_event_id_conflict",
            message: "This process already observed that event ID with a different identity or trust mode.",
            fix: "Use a unique canonical event ID and reconcile the prior source before retrying.",
          },
        };
      }
      return { ok: true, data: { ...prior, outcome: "deduplicated" as const } };
    }

    const matched = [...dependencies.values()].filter((d) => d.source_id === input.source_id);
    if (input.actor_type === "bot" && input.origin_component_id) {
      const receipt: RefreshReceipt = {
        event_id: input.event_id,
        source_id: input.source_id,
        event_type: input.event_type,
        verification_mode: input.verification_mode,
        received_at: new Date().toISOString(),
        outcome: "ignored_bot_loop",
        affected_components: [],
      };
      rememberReceipt(state, receipt);
      return { ok: true, data: receipt };
    }

    if (matched.length === 0) {
      const receipt: RefreshReceipt = {
        event_id: input.event_id,
        source_id: input.source_id,
        event_type: input.event_type,
        verification_mode: input.verification_mode,
        received_at: new Date().toISOString(),
        outcome: "no_dependents",
        affected_components: [],
      };
      rememberReceipt(state, receipt);
      return { ok: true, data: receipt };
    }

    const nowMs = input.now_ms ?? Date.now();
    const lastMs = lastSourceEventMs.get(input.source_id);
    const maxWindow = Math.max(...matched.map((m) => m.coalesce_window_ms));
    if (lastMs !== undefined && nowMs - lastMs < maxWindow) {
      const receipt: RefreshReceipt = {
        event_id: input.event_id,
        source_id: input.source_id,
        event_type: input.event_type,
        verification_mode: input.verification_mode,
        received_at: new Date().toISOString(),
        outcome: "coalesced",
        affected_components: matched.map((m) => m.component_id),
      };
      rememberReceipt(state, receipt);
      return { ok: true, data: receipt };
    }

    lastSourceEventMs.set(input.source_id, nowMs);
    for (const dep of matched) {
      dep.status = "stale";
      dep.last_event_id = input.event_id;
    }
    const receipt: RefreshReceipt = {
      event_id: input.event_id,
      source_id: input.source_id,
      event_type: input.event_type,
      verification_mode: input.verification_mode,
      received_at: new Date().toISOString(),
      outcome: "marked_stale",
      affected_components: matched.map((m) => m.component_id),
    };
    rememberReceipt(state, receipt);
    return { ok: true, data: receipt };
  }),
});

register({
  name: "get_visual_refresh_status",
  access: "read",
  domain: "visuals",
  description: "Return visual dependencies and recent non-durable event receipts for the current Notion authorization only; all state is lost on restart and webhook ingress remains disabled.",
  batchable: false,
  schema: z.object({
    source_id: visualNotionId().optional(),
    component_id: z.string().max(MAX_IDENTIFIER_LENGTH).optional(),
  }),
  example: {},
  handler: tryHandler(async ({ source_id, component_id }) => {
    const key = await currentAuthorizationPartition();
    if (!key) return scopeUnavailable();
    // Read-only status must not allocate a partition for an unused credential.
    const state = partitions.get(key);
    const deps = [...(state?.dependencies.values() ?? [])].filter(
      (d) => (!source_id || d.source_id === source_id) && (!component_id || d.component_id === component_id)
    );
    const receipts = [...(state?.eventReceipts.values() ?? [])].filter(
      (r) => !source_id || r.source_id === source_id
    );
    return {
      ok: true,
      data: {
        webhook_http_ingress_enabled: false,
        state_scope: "process_local",
        restart_persistent: false,
        dependency_count: deps.length,
        stale_count: deps.filter((d) => d.status === "stale").length,
        dependencies: deps,
        recent_receipts: receipts.slice(-25),
      },
    };
  }),
});
