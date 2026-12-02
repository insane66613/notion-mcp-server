import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { fingerprintWidgetIntent, parseWidgetReceiptScope } from "../src/coordination/widget-identity.js";

const dashboard = "a1234567-1234-4abc-8def-0123456789ab";
const source = "b1234567-1234-4abc-8def-0123456789ab";
const principal = "c1234567-1234-4abc-8def-0123456789ab";
const workspace = "d1234567-1234-4abc-8def-0123456789ab";
const compact = (id: string) => id.replace(/-/g, "");
const base = { view_id: dashboard, data_source_id: source, name: "Open Tasks", type: "table" };
const full = { ...base, filter: { property: "status", status: { equals: "Open" } },
  sorts: [{ property: "date", direction: "ascending" }, { property: "name", direction: "descending" }],
  quick_filters: { status: { status: { equals: "Open" } } },
  configuration: { type: "table", properties: [{ property_id: "status", visible: true }] },
  placement: { type: "existing_row", row_index: 0 } };
const fp = (intent: unknown) => fingerprintWidgetIntent(intent).fingerprint;
const me = { object: "user", type: "bot", id: principal, bot: { workspace_id: workspace, workspace_name: "test" } };

describe("canonical widget creation intent", () => {
  it("uses domain-separated v1 SHA256 and a ledger-compatible key", () => {
    const result = fingerprintWidgetIntent(base);
    const expected = '{"data_source_id":"' + compact(source) + '","name":"Open Tasks","type":"table","view_id":"' + compact(dashboard) + '"}';
    expect(result).toEqual({ key: { dashboardId: compact(dashboard), widgetName: "open tasks" },
      fingerprint: { version: 1, sha256: createHash("sha256")
        .update("notionawkoy:dashboard-widget:create-intent:v1\0").update(expected).digest("hex") } });
    expect(Object.isFrozen(result.key)).toBe(true);
    expect(Object.isFrozen(result.fingerprint)).toBe(true);
  });
  it("normalizes only the two UUID identity fields", () => {
    expect(fp({ ...base, view_id: compact(dashboard).toUpperCase(), data_source_id: source.toUpperCase() })).toEqual(fp(base));
  });
  it("collides normalized logical keys while retaining exact-intent fingerprints", () => {
    const first = fingerprintWidgetIntent({ ...base, name: "Open Tasks" });
    const second = fingerprintWidgetIntent({ ...base, name: " OPEN\u00a0Tasks " });
    expect(second.key).toEqual(first.key);
    expect(second.key.widgetName).toBe("open tasks");
    expect(second.fingerprint).not.toEqual(first.fingerprint);
  });
  it("accepts the per-string JSON-byte boundary and rejects one byte beyond", () => {
    expect(() => fp({ ...base, configuration: { value: "x".repeat(32 * 1024 - 2) } })).not.toThrow();
    expect(() => fp({ ...base, configuration: { value: "x".repeat(32 * 1024 - 1) } })).toThrow();
  });
  it("bounds container element count before expanding large arrays or objects", () => {
    expect(() => fp({ ...base, configuration: Array(2048).fill(null) })).not.toThrow();
    expect(() => fp({ ...base, configuration: Array(2049).fill(null) })).toThrow();
    const safe = Object.fromEntries(Array.from({ length: 2048 }, (_, i) => ["k" + i, null]));
    expect(() => fp({ ...base, configuration: safe })).not.toThrow();
    const excess = { ...safe, overflow: 1 };
    expect(() => fp({ ...base, configuration: excess })).toThrow();
  });
  it("bounds cumulative serialized bytes, including broad but individually valid strings", () => {
    const part = "x".repeat(31_000);
    expect(() => fp({ ...base, configuration: Array(8).fill(part) })).not.toThrow();
    expect(() => fp({ ...base, configuration: Array(9).fill(part) })).toThrow();
  });
  it("bounds total value nodes even when each container remains under the element limit", () => {
    const within = Array.from({ length: 5 }, () => Array(2000).fill(null));
    const beyond = Array.from({ length: 7 }, () => Array(2000).fill(null));
    expect(() => fp({ ...base, configuration: within })).not.toThrow();
    expect(() => fp({ ...base, configuration: beyond })).toThrow();
  });

  it("recursively ignores benign insertion order", () => {
    expect(fp({ ...full, configuration: { properties: [{ visible: true, property_id: "status" }], type: "table" },
      filter: { status: { equals: "Open" }, property: "status" } })).toEqual(fp(full));
    expect(fp(Object.fromEntries(Object.entries(full).reverse()))).toEqual(fp(full));
  });
  it("keeps integer-like keys and nested opaque IDs lossless", () => {
    expect(fp({ ...base, configuration: { "10": "a", "2": "b" } })).toEqual(fp({ ...base, configuration: { "2": "b", "10": "a" } }));
    expect(fp({ ...base, configuration: { property_id: source } })).not.toEqual(fp({ ...base, configuration: { property_id: compact(source) } }));
  });
  it.each([
    { view_id: workspace }, { data_source_id: workspace }, { name: "open tasks" }, { type: "list" },
    { filter: { property: "status", status: { equals: "Closed" } } },
    { sorts: [...full.sorts].reverse() }, { quick_filters: {} },
    { configuration: { type: "table", properties: [{ property_id: "status", visible: false }] } },
    { placement: { type: "existing_row", row_index: 1 } },
  ])("distinguishes semantic change %#", patch => {
    expect(fp({ ...full, ...patch })).not.toEqual(fp(full));
  });
  it("preserves absence, null, empty arrays and explicit placement", () => {
    const digests = [base, { ...base, sorts: null }, { ...base, sorts: [] },
      { ...base, placement: { type: "new_row" } }].map(x => fp(x).sha256);
    expect(new Set(digests).size).toBe(digests.length);
  });
  it("allows shared non-cyclic references", () => {
    const item = { x: true };
    expect(fp({ ...base, configuration: [item, item] })).toEqual(fp({ ...base, configuration: [{ x: true }, { x: true }] }));
  });
  const cycle: Record<string, unknown> = {}; cycle.self = cycle;
  const sparse = new Array(1);
  const extraArray = Object.assign([1], { hidden: true });
  const getter = Object.defineProperty({}, "x", { enumerable: true, get() { throw new Error("must not run"); } });
  const concealed = Object.defineProperty({}, "x", { value: 1 });
  it.each([undefined, NaN, Infinity, -Infinity, -0, 2 ** 53, 1n, Symbol("x"), () => 1,
    new Date(), new Map(), cycle, sparse, extraArray, getter, concealed,
    { a: undefined }, [undefined], { [Symbol("x")]: 1 }, new Proxy({}, {})])
    ("rejects unsupported JSON value %#", value => {
      expect(() => fp({ ...base, configuration: value })).toThrow("invalid dashboard widget identity or intent");
    });
  it.each([{ view_id: "bad" }, { data_source_id: "" }, { view_id: "0".repeat(32) },
    { name: " " }, { type: "dashboard" }, { name: "x".repeat(257) }, { where: {} }, { token: "synthetic" }])
    ("rejects invalid or uncompiled intent %#", patch => {
      expect(() => fp({ ...base, ...patch })).toThrow();
    });
});

describe("authenticated provider identity shape", () => {
  it("extracts immutable SDK bot scope, not user-supplied identity", () => {
    const scope = parseWidgetReceiptScope(me);
    expect(scope).toEqual({ principalId: compact(principal), workspaceId: compact(workspace) });
    expect(Object.isFrozen(scope)).toBe(true);
    expect(parseWidgetReceiptScope({ ...me, id: principal.toUpperCase(),
      bot: { workspace_id: compact(workspace).toUpperCase() } })).toEqual(scope);
  });
  it.each([null, {}, { ...me, type: "person" }, { ...me, object: "page" },
    { ...me, id: "bad" }, { ...me, id: undefined }, { ...me, bot: {} },
    { ...me, bot: { workspace_id: "bad" } }, { ...me, bot: { workspace_id: null } },
    { ...me, bot: { workspace_id: "0".repeat(32) } },
    { ...me, bot: { workspace_id: workspace, id: principal } },
    { ...me, workspaceId: workspace }, { ...me, workspace_id: workspace },
    { ...me, bot: { workspaceId: workspace } }, { ...me, principalId: principal },
    Object.create(me), { ...me, bot: new Proxy(me.bot, {}) }])
    ("fails closed on invalid provider response %#", value => {
      expect(() => parseWidgetReceiptScope(value)).toThrow();
    });
});
