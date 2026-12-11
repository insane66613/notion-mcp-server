// @ts-nocheck
// Incumbent NotionAwkoy 93204d5 production safety overlay; body intentionally preserved.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";

// Defaults preserve the incumbent behavior. Invalid or oversized overrides fail closed.
function boundedPositiveInteger(name, fallback, lower, upper) {
    const raw = process.env[name];
    if (raw === undefined || raw === "") return fallback;
    if (!/^[0-9]+$/.test(raw)) throw new Error(`${name} must be an integer between ${lower} and ${upper}`);
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < lower || value > upper) {
        throw new Error(`${name} must be an integer between ${lower} and ${upper}`);
    }
    return value;
}
export const MAX_BATCH_ITEMS = boundedPositiveInteger("NOTIONNOW_MAX_BATCH_ITEMS", 20, 1, 100);
export const MAX_API_REQUESTS = boundedPositiveInteger("NOTIONNOW_MAX_API_REQUESTS", 60, 1, 180);
const MAX_ACTIVE_REQUESTS = 32;
export const REQUEST_TIMEOUT_MS = boundedPositiveInteger("NOTIONNOW_REQUEST_TIMEOUT_MS", 30_000, 1_000, 180_000);
const ROLLBACK_API_LIMIT = boundedPositiveInteger("NOTIONNOW_ROLLBACK_MAX_API_REQUESTS", 20, 1, 60);
const ROLLBACK_TIMEOUT_MS = boundedPositiveInteger("NOTIONNOW_ROLLBACK_TIMEOUT_MS", 15_000, 1_000, 60_000);
const MAX_METADATA_RESPONSE_BYTES = 1_000_000;
// A stop-early estimate only. This never extends a hard Notion request budget.
const FORECAST_MIN_API = 2;
const FORECAST_API_MARGIN = 1;
const FORECAST_MIN_ITEM_MS = 250;
const FORECAST_TIME_MARGIN_MS = 250;
const FORECAST_FINALIZATION_MS = 500;
const context = new AsyncLocalStorage();
const inFlightReads = new Map();
let activeRequests = 0;
let pacing = Promise.resolve();

export class StormContainmentError extends Error {
    constructor(code, message, fix, path, sendState) {
        super(message);
        this.name = "StormContainmentError";
        this.code = code;
        this.fix = fix;
        this.path = path;
        this.send_state = sendState;
        this.retryable = false;
    }
}

export function admissionError(payload) {
    for (const field of ["items", "operations"]) {
        if (Array.isArray(payload?.[field]) && payload[field].length > MAX_BATCH_ITEMS) {
            return { code: "batch_limit_exceeded", retryable: false,
                message: `${field} contains ${payload[field].length} entries; limit is ${MAX_BATCH_ITEMS}.`,
                fix: "Reduce the requested work. No items were executed; do not retry the unchanged payload.",
                limit: MAX_BATCH_ITEMS, supplied: payload[field].length };
        }
    }
    if (payload?.concurrency !== undefined &&
        (!Number.isInteger(payload.concurrency) || payload.concurrency < 1 || payload.concurrency > 10)) {
        return { code: "invalid_concurrency", retryable: false,
            message: "concurrency must be an integer from 1 through 10.",
            fix: "Correct concurrency before resubmitting; no items were executed." };
    }
}

export async function withRequest(operation, fn) {
    if (context.getStore()) return fn();
    if (activeRequests >= MAX_ACTIVE_REQUESTS) {
        return { ok: false, error: { code: "request_capacity_exceeded", retryable: false,
            message: "Notion request capacity is full.", fix: "Wait for outstanding calls to finish; do not immediately retry." } };
    }
    const request = { id: randomUUID(), operation, started: Date.now(), reserved: 0, attempts: 0, coalesced: 0, exhausted: false, startedItems: new Set(), itemCosts: [], forecastStops: 0,
        lastForecast: null, apiLimit: MAX_API_REQUESTS, timeoutMs: REQUEST_TIMEOUT_MS };
    activeRequests++;
    try {
        return await context.run({ request }, async () => {
            const result = await fn();
            return { ...result, request: { id: request.id, api_attempts: request.attempts,
                api_requests_reserved: request.reserved, api_request_limit: request.apiLimit,
                coalesced_reads: request.coalesced, elapsed_ms: Date.now() - request.started,
                timeout_ms: request.timeoutMs, budget_exhausted: request.exhausted,
                started_item_indices: [...request.startedItems].sort((a, b) => a - b),
                forecast_stops: request.forecastStops,
                forecast: request.lastForecast } };
        });
    } finally {
        activeRequests--;
        console.error(JSON.stringify({ event: "notion_request_completed", request_id: request.id,
            operation, api_attempts: request.attempts, coalesced_reads: request.coalesced }));
    }
}

export async function withItem(index, fn) {
    const current = context.getStore();
    if (!current) return fn();
    current.request.startedItems.add(index);
    const startedAt = Date.now();
    const initialApiReserved = current.request.reserved;
    try {
        const result = await context.run({ ...current, index }, fn);
        if (result?.error?.code === "request_budget_exceeded") current.request.exhausted = true;
        return result;
    } catch (error) {
        if (error?.code === "request_budget_exceeded") current.request.exhausted = true;
        throw error;
    } finally {
        // One item's entire handler wall time includes SDK pacing and retry
        // delay. Record MAX observed cost rather than an unsafe average.
        current.request.itemCosts.push({
            api: Math.max(0, current.request.reserved - initialApiReserved),
            ms: Math.max(0, Date.now() - startedAt),
        });
    }
}

/** Conservative per-request stop-early forecast; never relax the hard guard. */
export function requestBudgetForecast() {
    const request = context.getStore()?.request;
    if (!request) return { stop: false, reason: "no_request" };
    const observations = request.itemCosts;
    const observedApi = observations.reduce((max, cost) => Math.max(max, cost.api), 0);
    const observedMs = observations.reduce((max, cost) => Math.max(max, cost.ms), 0);
    const predictedApi = Math.max(FORECAST_MIN_API, observedApi) + FORECAST_API_MARGIN;
    const predictedMs = Math.max(FORECAST_MIN_ITEM_MS, observedMs) +
        FORECAST_TIME_MARGIN_MS + FORECAST_FINALIZATION_MS;
    const remainingApi = Math.max(0, request.apiLimit - request.reserved);
    const remainingMs = Math.max(0, request.timeoutMs - (Date.now() - request.started));
    const reason = remainingApi < predictedApi ? "estimated_api_budget" :
        remainingMs < predictedMs ? "estimated_time_budget" : "sufficient";
    const summary = { stop: reason !== "sufficient", reason,
        samples: observations.length, observed_max_api: observedApi,
        observed_max_ms: observedMs, predicted_api: predictedApi,
        predicted_ms: predictedMs, remaining_api: remainingApi,
        remaining_ms: remainingMs, estimator: "max-observed-plus-margin-v1" };
    request.lastForecast = summary;
    if (summary.stop) request.forecastStops++;
    return summary;
}

// Used by the serial protected writer to stop before starting another mutation.
export function requestBudgetExhausted() {
    const state = context.getStore()?.request;
    return Boolean(state && (state.exhausted || state.reserved >= state.apiLimit ||
        Date.now() - state.started >= state.timeoutMs));
}

// Compensation is bounded independently; never reset the forward budget or grant
// one fresh allowance per rollback item. It cannot bypass its own hard ceilings.
export async function withCompensationBudget(fn) {
    const owner = context.getStore();
    if (!owner) return { result: await fn(), request: null };
    const request = { id: randomUUID(), operation: `${owner.request.operation}:rollback`,
        started: Date.now(), reserved: 0, attempts: 0, coalesced: 0,
        exhausted: false, startedItems: new Set(), itemCosts: [], forecastStops: 0,
        lastForecast: null, apiLimit: ROLLBACK_API_LIMIT, timeoutMs: ROLLBACK_TIMEOUT_MS };
    return context.run({ ...owner, request }, async () => {
        const result = await fn();
        return { result, request: { id: request.id, api_attempts: request.attempts,
            api_requests_reserved: request.reserved, api_request_limit: request.apiLimit,
            elapsed_ms: Date.now() - request.started, timeout_ms: request.timeoutMs,
            budget_exhausted: requestBudgetExhausted() } };
    });
}

function fail(code, message, path) {
    throw new StormContainmentError(code, message,
        "Correct the named constraint before resubmitting. Do not retry this unchanged payload.", path);
}

// Validate the shared HTTP body so markdown, structured blocks and mixed writes use one boundary.
export function normalizeBody(body) {
    const value = JSON.parse(body);
    let blocks = 0;
    function visit(node, path = "body", depth = 0) {
        if (depth > 16) fail("payload_depth_exceeded", "Payload nesting exceeds 16 levels.", path);
        if (!node || typeof node !== "object") return;
        for (const [key, child] of Object.entries(node)) {
            const at = `${path}.${key}`;
            if (key === "children" && Array.isArray(child)) {
                if (child.length > 100) fail("children_limit_exceeded", `children has ${child.length} blocks; maximum is 100.`, at);
                blocks += child.length;
                if (blocks > 1000) fail("block_limit_exceeded", "Payload exceeds 1000 total blocks.", at);
            }
            if (["rich_text", "title", "caption"].includes(key) && Array.isArray(child)) {
                const normalized = [];
                for (const item of child) {
                    const text = item?.text?.content;
                    if (typeof text !== "string" || text.length <= 2000) { normalized.push(item); continue; }
                    for (let offset = 0; offset < text.length;) {
                        let end = Math.min(offset + 2000, text.length);
                        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
                        normalized.push({ ...item, text: { ...item.text, content: text.slice(offset, end) } });
                        offset = end;
                        if (normalized.length > 100) fail("rich_text_limit_exceeded", "Normalized rich text exceeds 100 items.", at);
                    }
                }
                if (normalized.length > 100) fail("rich_text_limit_exceeded", "Rich text exceeds 100 items.", at);
                node[key] = normalized;
            }
            visit(node[key], at, depth + 1);
        }
    }
    visit(value);
    const normalized = JSON.stringify(value);
    if (Buffer.byteLength(normalized) > 500_000) fail("payload_size_exceeded", "Payload exceeds 500000 bytes.", "body");
    return normalized;
}

async function bufferedMetadata(response, signal) {
    const chunks = [];
    let size = 0;
    try {
        if (response.body) {
            for await (const chunk of response.body) {
                if (signal.aborted) throw signal.reason;
                const bytes = Buffer.from(chunk);
                size += bytes.length;
                if (size > MAX_METADATA_RESPONSE_BYTES) {
                    throw new StormContainmentError("response_size_exceeded", "Metadata response exceeds 1000000 bytes.",
                        "Use a narrower or paginated read; do not repeat the unchanged request.");
                }
                chunks.push(bytes);
            }
        }
    } finally {
        // node-fetch needs its original stream consumed/destroyed; clone() alone can deadlock.
        response.body?.destroy?.();
    }
    const text = Buffer.concat(chunks).toString("utf8");
    const snapshot = { ok: response.ok, status: response.status, headers: response.headers, body: null,
        text: async () => text, json: async () => JSON.parse(text), clone: () => ({ ...snapshot }) };
    return snapshot;
}

function waitWithSignal(pending, signal) {
    return new Promise((resolve, reject) => {
        const aborted = () => reject(signal.reason);
        if (signal.aborted) return aborted();
        signal.addEventListener("abort", aborted, { once: true });
        pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
    });
}

function waitForPacing(acquire, signal) {
    // ponytail: process-local FIFO avoids reserving hundreds of future limiter slots; share admission if scaled out.
    const pending = pacing.then(() => {
        if (signal.aborted) throw signal.reason;
        return waitWithSignal(Promise.resolve().then(acquire), signal);
    });
    pacing = pending.catch(() => {});
    return waitWithSignal(pending, signal);
}

export async function guardedFetch(url, init, fetch, acquire) {
    const target = new URL(String(url));
    if (target.origin !== "https://api.notion.com") return fetch(url, init);
    const current = context.getStore();
    if (!current) {
        // Startup auth checks also have a bounded correlation context.
        let response;
        const result = await withRequest("sdk_direct", async () => {
            response = await guardedFetch(url, init, fetch, acquire);
            return { ok: true };
        });
        if (!result.ok) throw new StormContainmentError(result.error.code, result.error.message, result.error.fix);
        return response;
    }
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const scope = createHash("sha256").update(headers.get("authorization") ?? "anonymous")
        .update(headers.get("notion-version") ?? "").digest("hex");
    if (typeof init?.body === "string" && method !== "GET") {
        init = { ...init, body: normalizeBody(init.body) };
    }
    const update = method === "PATCH" && /^\/v1\/blocks\/[^/]+$/.test(target.pathname);
    if (update && typeof init?.body === "string") {
        const body = JSON.parse(init.body);
        const types = Object.keys(body).filter((key) => body[key] && typeof body[key] === "object");
        if (types.length) {
            if (types.length !== 1) fail("block_type_mismatch", "A block update must contain exactly one typed body.", "body");
            const existing = await guardedFetch(url, { ...init, method: "GET", body: undefined }, fetch, acquire);
            if (!existing.ok) return existing;
            const block = await existing.json();
            if (block.type !== types[0]) fail("block_type_mismatch",
                `Existing block type is ${block.type}; requested ${types[0]}. Use the existing type.`, `body.${types[0]}`);
        }
    }
    // Only coalesce in-flight JSON metadata reads. No retained TTL cache can mask a reconciliation read.
    const eligible = method === "GET" && /^\/v1\/(pages|blocks|users|file_uploads)(\/|$)/.test(target.pathname);
    const key = `${scope}:${target.href}`;
    if (eligible && inFlightReads.has(key)) {
        current.request.coalesced++;
        const owner = inFlightReads.get(key);
        console.error(JSON.stringify({ event: "notion_read_coalesced", request_id: current.request.id,
            owner_request_id: owner.requestId, operation: current.request.operation, item_index: current.index ?? null }));
        const remaining = current.request.timeoutMs - (Date.now() - current.request.started);
        if (remaining <= 0) throw new StormContainmentError("request_budget_exceeded", "Coalesced read deadline expired.",
            "Stop immediate retries and reduce the requested work.");
        try { return (await waitWithSignal(owner.pending, AbortSignal.timeout(remaining))).clone(); }
        catch (error) {
            if (error?.name === "TimeoutError") throw new StormContainmentError("request_budget_exceeded", "Coalesced read deadline expired.",
                "Stop immediate retries and reduce the requested work.");
            throw error;
        }
    }
    if (method !== "GET") {
        for (const readKey of inFlightReads.keys()) if (readKey.startsWith(`${scope}:`)) inFlightReads.delete(readKey);
    }
    const send = async () => {
        if (current.request.reserved >= current.request.apiLimit || Date.now() - current.request.started >= current.request.timeoutMs) {
            current.request.exhausted = true;
            throw new StormContainmentError("request_budget_exceeded", "Notion request fan-out or time budget exhausted.",
                "Stop automatic recovery. Inspect per-item results; prior writes may have succeeded. Reconcile before deliberately submitting remaining work.", undefined, "not_sent");
        }
        // Reserve before awaiting pacing so concurrent workers share the same hard budget.
        current.request.reserved++;
        const timeout = AbortSignal.timeout(Math.max(1, current.request.timeoutMs - (Date.now() - current.request.started)));
        const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
        try { await waitForPacing(acquire, signal); }
        catch (error) {
            if (timeout.aborted) throw new StormContainmentError("request_budget_exceeded", "Notion pacing deadline expired before sending.",
                "Stop automatic recovery and reconcile any earlier writes before resubmitting remaining work.", undefined, "not_sent");
            throw error;
        }
        if (Date.now() - current.request.started >= current.request.timeoutMs) {
            throw new StormContainmentError("request_budget_exceeded", "Notion request time budget exhausted before sending.",
                "Stop automatic recovery and reconcile any earlier writes before resubmitting remaining work.", undefined, "not_sent");
        }
        const attempt = ++current.request.attempts;
        let status = "network_error";
        try {
            const response = await fetch(url, { ...init, signal });
            status = response.status;
            return eligible ? await bufferedMetadata(response, signal) : response;
        } catch (error) {
            if (timeout.aborted) throw new StormContainmentError("request_budget_exceeded",
                "Notion request deadline expired; an in-flight write may have succeeded.",
                "Do not retry automatically. Reconcile authoritative state before deliberately submitting remaining work.", undefined, "sent_outcome_unknown");
            if (method !== "GET") throw new StormContainmentError("request_outcome_unknown",
                "Notion write transport failed after dispatch; the server may have applied the write.",
                "Read the Notion target before any manual retry.", undefined, "sent_outcome_unknown");
            throw error;
        } finally {
            console.error(JSON.stringify({ event: "notion_api_attempt", request_id: current.request.id,
                operation: current.request.operation, item_index: current.index ?? null, attempt, method, status }));
        }
    };
    const pending = send();
    if (!eligible || inFlightReads.size >= MAX_ACTIVE_REQUESTS) return pending;
    const owner = { pending, requestId: current.request.id };
    inFlightReads.set(key, owner);
    try { return (await pending).clone(); }
    finally { if (inFlightReads.get(key) === owner) inFlightReads.delete(key); }
}
