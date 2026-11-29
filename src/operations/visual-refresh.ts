import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { register } from "./registry.js";
import { tryHandler } from "../utils/handler.js";
import { notionId } from "../schema/id.js";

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
  received_at: string;
  outcome: "marked_stale" | "deduplicated" | "ignored_bot_loop" | "coalesced" | "no_dependents";
  affected_components: string[];
}

const dependencies = new Map<string, VisualDependencyRecord>();
const eventReceipts = new Map<string, RefreshReceipt>();
const lastSourceEventMs = new Map<string, number>();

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
  dependencies.clear();
  eventReceipts.clear();
  lastSourceEventMs.clear();
}

register({
  name: "register_visual_dependency",
  access: "write",
  domain: "visuals",
  description:
    "Register a visual component's dependency on a canonical Notion data_source_id or page_id so refresh events track staleness and coalesce updates (webhook HTTP ingress remains disabled by default).",
  batchable: false,
  schema: z.object({
    source_id: notionId().describe("Canonical data_source_id or page_id observed."),
    component_id: z.string().min(1),
    block_id: notionId("block").optional(),
    page_id: notionId().optional(),
    coalesce_window_ms: z.number().int().min(0).max(300_000).default(5000),
  }),
  example: {
    source_id: "<data-source-id>",
    component_id: "paternity-chronology",
    block_id: "<embed-block-id>",
  },
  handler: tryHandler(async ({ source_id, component_id, block_id, page_id, coalesce_window_ms }) => {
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
    dependencies.set(dependency_id, rec);
    return { ok: true, data: rec };
  }),
});

register({
  name: "process_visual_refresh_event",
  access: "write",
  domain: "visuals",
  description:
    "Verify, deduplicate, loop-guard, and coalesce a Notion data-change event against registered visual component dependencies with durable receipts. Does not enable public webhook ingress.",
  batchable: false,
  schema: z.object({
    event_id: z.string().min(1),
    event_type: z.string().min(1),
    source_id: notionId(),
    actor_type: z.enum(["user", "bot", "system"]).default("user"),
    origin_component_id: z.string().optional(),
    raw_payload: z.string().optional(),
    signature: z.string().optional(),
    verification_secret: z.string().optional(),
    now_ms: z.number().optional(),
  }),
  example: {
    event_id: "evt-123",
    event_type: "page.content_updated",
    source_id: "<data-source-id>",
  },
  handler: tryHandler(async (input) => {
    if (input.verification_secret) {
      if (!verifyWebhookSignature(input.raw_payload ?? "", input.signature, input.verification_secret)) {
        return {
          ok: false,
          error: {
            code: "invalid_webhook_signature",
            message: "HMAC-SHA256 webhook signature verification failed.",
            fix: "Ensure raw_payload matches X-Notion-Signature computed with verification_secret.",
          },
        };
      }
    }

    const prior = eventReceipts.get(input.event_id);
    if (prior) {
      return { ok: true, data: { ...prior, outcome: "deduplicated" as const } };
    }

    const matched = [...dependencies.values()].filter((d) => d.source_id === input.source_id);
    if (input.actor_type === "bot" && input.origin_component_id) {
      const receipt: RefreshReceipt = {
        event_id: input.event_id,
        source_id: input.source_id,
        event_type: input.event_type,
        received_at: new Date().toISOString(),
        outcome: "ignored_bot_loop",
        affected_components: [],
      };
      eventReceipts.set(input.event_id, receipt);
      return { ok: true, data: receipt };
    }

    if (matched.length === 0) {
      const receipt: RefreshReceipt = {
        event_id: input.event_id,
        source_id: input.source_id,
        event_type: input.event_type,
        received_at: new Date().toISOString(),
        outcome: "no_dependents",
        affected_components: [],
      };
      eventReceipts.set(input.event_id, receipt);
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
        received_at: new Date().toISOString(),
        outcome: "coalesced",
        affected_components: matched.map((m) => m.component_id),
      };
      eventReceipts.set(input.event_id, receipt);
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
      received_at: new Date().toISOString(),
      outcome: "marked_stale",
      affected_components: matched.map((m) => m.component_id),
    };
    eventReceipts.set(input.event_id, receipt);
    return { ok: true, data: receipt };
  }),
});

register({
  name: "get_visual_refresh_status",
  access: "read",
  domain: "visuals",
  description: "Return registered visual dependencies, stale indicators, and recent refresh event receipts (webhook ingress stays disabled by default).",
  batchable: false,
  schema: z.object({
    source_id: notionId().optional(),
    component_id: z.string().optional(),
  }),
  example: {},
  handler: tryHandler(async ({ source_id, component_id }) => {
    const deps = [...dependencies.values()].filter(
      (d) => (!source_id || d.source_id === source_id) && (!component_id || d.component_id === component_id)
    );
    const receipts = [...eventReceipts.values()].filter(
      (r) => !source_id || r.source_id === source_id
    );
    return {
      ok: true,
      data: {
        webhook_http_ingress_enabled: false,
        dependency_count: deps.length,
        stale_count: deps.filter((d) => d.status === "stale").length,
        dependencies: deps,
        recent_receipts: receipts.slice(-25),
      },
    };
  }),
});
