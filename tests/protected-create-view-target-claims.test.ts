import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initOperations } from "../src/operations/index.js";
import { dispatch } from "../src/dispatch/index.js";
import { beginIdempotentRequest, completeIdempotentRequest, markDownstreamAttempt } from "../src/dispatch/protected-idempotency.js";

const PAGE = "3ab5030f-c6e5-801e-b170-cd93167dd607";
const SOURCE = "d52a5a76-5fc3-4ef8-aadb-0a89908267d2";
const SOURCE_B = "64a141a2-7279-444b-ae3e-fec350c8b5d3";
const DASHBOARD = "b0a9162d-c4f7-4e9d-b539-83622b732c0c";
const linked = (name = "Open Tasks", source = SOURCE) => ({
  data_source_id: source, create_database: { parent: { type: "page_id", page_id: PAGE } },
  name, type: "table",
});
const view = (name = "Open Tasks") => ({ data_source_id: SOURCE, name, type: "table" });
const widget = (name = "Open Tasks") => ({ view_id: DASHBOARD, data_source_id: SOURCE, name, type: "table" });
const manifest = (name = "Open Tasks", mode: "linked_database" | "dashboard_widget" = "linked_database", source = SOURCE) => ({
  manifest: {
    target_page_id: PAGE, dashboard_id: "case-overview", title: "Case Overview",
    visuals: [], native_views: [{
      id: "tasks", name, data_source_id: source, type: "table", mode,
      ...(mode === "dashboard_widget" ? { dashboard_view_id: DASHBOARD } : {}),
    }],
  },
});
vi.mock("../src/services/notion.js", () => ({
  getClient: async () => { throw new Error("Provider calls are forbidden in admission-only tests"); },
}));

let folder = "";
beforeAll(async () => { await initOperations(); });
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "notion-r50-target-fence-"));
  vi.stubEnv("NOTION_MCP_IDEMPOTENCY_STATE_PATH", join(folder, "ledger.json"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(folder, { recursive: true, force: true });
});
async function snapshot() {
  return JSON.parse(await readFile(join(folder, "ledger.json"), "utf8"));
}
async function attempt(op: string, payload: object, key: string) {
  return beginIdempotentRequest(op, { ...payload, idempotency_key: key }, key);
}
async function seedLegacy(op: string, payload: object, key: string, scopes: "missing" | "empty" | "old-version") {
  const first = await attempt(op, payload, key);
  expect(first.action).toBe("execute");
  if (first.action !== "execute") throw new Error("Fixture creation refused");
  await markDownstreamAttempt(first.context);
  await completeIdempotentRequest(first.context, { ok: true, data: { id: DASHBOARD } });
  const ledger = await snapshot();
  const entry = ledger.entries[first.context.key_hash];
  if (scopes === "missing") delete entry.target_claim_scopes;
  if (scopes === "empty") entry.target_claim_scopes = [];
  if (scopes === "old-version") delete entry.target_claim_schema_version;
  ledger.target_claims = {};
  await writeFile(join(folder, "ledger.json"), JSON.stringify(ledger));
  return first.context.key_hash;
}

describe("R50 primitive target claims across view creation paths", () => {
  it("rejects same linked-database name under the same page across different keys", async () => {
    const first = await attempt("create_view", linked(), "linked-alpha");
    const second = await attempt("create_view", linked("  OPEN   Tasks "), "linked-beta");
    expect(first.action).toBe("execute");
    expect(second).toMatchObject({ action: "rejected", error: { code: "target_reconciliation_required" } });
    const ledger = await snapshot();
    expect(Object.keys(ledger.target_claims)).toHaveLength(1);
    expect(Object.values(ledger.entries)[0]).toMatchObject({ target_claim_schema_version: 2 });
    expect(JSON.stringify(ledger)).not.toContain("Open Tasks");
  });
  it("canonicalizes linked-parent Share links without admitting duplicates", async () => {
    const first = await attempt("create_view", linked(), "linked-uuid");
    const link = `https://www.notion.so/Case-${PAGE.replace(/-/g, "")}?pvs=4`;
    const second = await attempt("create_view", {
      ...linked(), create_database: { parent: { type: "page_id", page_id: link } },
    }, "linked-url");
    expect(first.action).toBe("execute");
    expect(second).toMatchObject({ action: "rejected", error: { code: "target_reconciliation_required" } });
  });
  it("allows disjoint linked-database names without a false collision", async () => {
    expect((await attempt("create_view", linked("Tasks"), "linked-tasks")).action).toBe("execute");
    expect((await attempt("create_view", linked("Evidence"), "linked-evidence")).action).toBe("execute");
    expect(Object.keys((await snapshot()).target_claims)).toHaveLength(2);
  });
  it("admits same-parent, same-name linked views from different canonical sources", async () => {
    expect((await attempt("create_view", linked("Open Tasks", SOURCE), "source-one")).action).toBe("execute");
    expect((await attempt("create_view", linked(" open tasks ", SOURCE_B), "source-two")).action).toBe("execute");
    expect(Object.keys((await snapshot()).target_claims)).toHaveLength(2);
  });
  it("admits manifest S1 before a same-name linked S2 without false ownership", async () => {
    expect((await attempt("apply_dashboard_manifest", manifest("Open Tasks", "linked_database", SOURCE), "manifest-S1")).action).toBe("execute");
    expect((await attempt("create_view", linked(" Open Tasks ", SOURCE_B), "standalone-S2")).action).toBe("execute");
  });
  it("admits standalone S1 before a same-name manifest S2 without false ownership", async () => {
    expect((await attempt("create_view", linked("Open Tasks", SOURCE), "standalone-S1")).action).toBe("execute");
    expect((await attempt("apply_dashboard_manifest", manifest(" open  tasks ", "linked_database", SOURCE_B), "manifest-S2")).action).toBe("execute");
  });
  it("permits a single batch with same-page/name and distinct source IDs", async () => {
    const admitted = await beginIdempotentRequest("create_view", {
      items: [linked("Open Tasks", SOURCE), linked("OPEN tasks", SOURCE_B)],
      idempotency_key: "distinct-sources-in-batch",
    }, "distinct-sources-in-batch");
    expect(admitted.action).toBe("execute");
    expect(Object.keys((await snapshot()).target_claims)).toHaveLength(2);
  });
  it("claims linked-database identity from manifest just like standalone creation", async () => {
    expect((await attempt("apply_dashboard_manifest", manifest(), "manifest-one")).action).toBe("execute");
    expect(await attempt("create_view", linked(), "standalone-two"))
      .toMatchObject({ action: "rejected", error: { code: "target_reconciliation_required" } });
  });
  it("fences manifest linked view after prior standalone claim", async () => {
    expect((await attempt("create_view", linked(), "standalone-one")).action).toBe("execute");
    expect(await attempt("apply_dashboard_manifest", manifest(), "manifest-two"))
      .toMatchObject({ action: "rejected", error: { code: "target_reconciliation_required" } });
  });
  it("fences dashboard-widget manifest against ensure and raw create", async () => {
    expect((await attempt("apply_dashboard_manifest", manifest("Open Tasks", "dashboard_widget"), "composite")).action).toBe("execute");
    expect(await attempt("ensure_dashboard_widget", widget(), "ensure"))
      .toMatchObject({ action: "rejected", error: { code: "target_reconciliation_required" } });
    expect(await attempt("create_view", widget(), "raw"))
      .toMatchObject({ action: "rejected", error: { code: "target_reconciliation_required" } });
  });
  it("fences duplicate names for an existing data source", async () => {
    expect((await attempt("create_view", view(), "database-first")).action).toBe("execute");
    expect(await attempt("create_view", view(" open tasks "), "database-again"))
      .toMatchObject({ action: "rejected", error: { code: "target_reconciliation_required" } });
    expect((await attempt("create_view", view("Filtered Tasks"), "database-distinct")).action).toBe("execute");
  });
  it("rejects unresolvable database_id-only aliases at the protected admission boundary", async () => {
    await expect(attempt("create_view", { database_id: PAGE, name: "Tasks", type: "table" }, "unresolved"))
      .rejects.toMatchObject({ code: "target_claim_invalid" });
  });
  it("rejects mixed batches containing any invalid unclaimed primitive", async () => {
    await expect(beginIdempotentRequest("create_view", {
      items: [linked(), { name: "Unidentified", type: "table" }], idempotency_key: "partial",
    }, "partial")).rejects.toMatchObject({ code: "target_claim_invalid" });
    const contents = await readFile(join(folder, "ledger.json"), "utf8").catch(() => "");
    if (contents) expect(Object.keys(JSON.parse(contents).entries)).toHaveLength(0);
  });
  it("preserves intended dashboard/widget normalization and permits distinct widget names", async () => {
    expect((await attempt("create_view", widget(), "widget-first")).action).toBe("execute");
    expect(await attempt("ensure_dashboard_widget", widget(" open tasks "), "widget-again"))
      .toMatchObject({ action: "rejected", error: { code: "target_reconciliation_required" } });
    expect((await attempt("ensure_dashboard_widget", widget("Different"), "widget-different")).action).toBe("execute");
  });
  it("rejects duplicate linked-database targets inside one batch before publication", async () => {
    await expect(beginIdempotentRequest("create_view", {
      items: [linked(), linked(" open   tasks ")], idempotency_key: "duplicate-in-batch",
    }, "duplicate-in-batch")).rejects.toMatchObject({ code: "target_claim_duplicate_in_request" });
    const raw = await readFile(join(folder, "ledger.json"), "utf8").catch(() => "");
    if (raw) expect(Object.keys(JSON.parse(raw).entries)).toHaveLength(0);
  });
  it("rejects equivalent linked native view targets with different manifest IDs", async () => {
    const source = manifest().manifest;
    await expect(attempt("apply_dashboard_manifest", {
      manifest: { ...source, native_views: [
        ...source.native_views,
        { ...source.native_views[0], id: "other-id", name: " open tasks " },
      ] },
    }, "duplicate-manifest")).rejects.toMatchObject({ code: "target_claim_duplicate_in_request" });
  });
});

describe("R50 historical bypass prevention and dispatcher no-write guards", () => {
  it("blocks unrelated scope-bearing writes when an old create_view attempt has zero claims", async () => {
    const hash = await seedLegacy("create_view", linked(), "old-linked", "empty");
    expect(await attempt("ensure_dashboard_widget", widget("Another"), "new-widget"))
      .toMatchObject({ action: "rejected", error: { code: "target_reconciliation_required" } });
    const persist = await snapshot();
    expect(persist.entries[hash]).toBeDefined();
    expect(Object.keys(persist.target_claims)).toHaveLength(0);
  });
  it("blocks new views after an old partially claimed native manifest", async () => {
    await seedLegacy("apply_dashboard_manifest", manifest(), "old-manifest", "old-version");
    expect(await attempt("create_view", linked("Another"), "new-linked"))
      .toMatchObject({ action: "rejected", error: { code: "target_reconciliation_required" } });
  });
  it("retains historical zero-scope attempted create_view evidence through TTL pruning", async () => {
    const hash = await seedLegacy("create_view", linked(), "old-attempt", "empty");
    const ledger = await snapshot();
    ledger.entries[hash].updated_at = "2000-01-01T00:00:00Z";
    ledger.entries[hash].completed_at = "2000-01-01T00:00:00Z";
    await writeFile(join(folder, "ledger.json"), JSON.stringify(ledger));
    vi.stubEnv("NOTION_MCP_IDEMPOTENCY_TTL_MS", "1");
    expect(await attempt("create_view", linked("Another"), "new-view"))
      .toMatchObject({ action: "rejected", error: { code: "target_reconciliation_required" } });
    expect((await snapshot()).entries[hash]).toBeDefined();
  });
  it("refuses unkeyed linked-database and regular database view writes before SDK access", async () => {
    expect(await dispatch("create_view", linked())).toMatchObject({
      ok: false, error: { code: "dashboard_idempotency_key_required" },
    });
    expect(await dispatch("create_view", view())).toMatchObject({
      ok: false, error: { code: "dashboard_idempotency_key_required" },
    });
  });
  it("refuses a keyed database-id-only alias before provider access, without indeterminate reporting", async () => {
    expect(await dispatch("create_view", {
      database_id: PAGE, name: "Tasks", type: "table", idempotency_key: "alias-without-source",
    })).toMatchObject({ ok: false, error: { code: "target_claim_invalid" } });
  });
  it("pre-validates all protected targets before reserving any claim", async () => {
    expect(await dispatch("create_view", {
      items: [linked(), { ...linked("Bad"), type: "not-a-view-type" }],
      idempotency_key: "all-or-nothing-schema",
    })).toMatchObject({ ok: false, error: { code: "validation_error" } });
    const raw = await readFile(join(folder, "ledger.json"), "utf8").catch(() => "");
    if (raw) expect(Object.keys(JSON.parse(raw).entries)).toHaveLength(0);
  });
  it("rejects conflicting target modes before reserving a misleading claim", async () => {
    expect(await dispatch("create_view", {
      ...linked(), view_id: DASHBOARD, idempotency_key: "invalid-mixed-target",
    })).toMatchObject({ ok: false, error: { code: "target_claim_invalid" } });
    expect(await dispatch("create_view", {
      ...widget(), database_id: PAGE, idempotency_key: "invalid-dual-database-target",
    })).toMatchObject({ ok: false, error: { code: "target_claim_invalid" } });
    const raw = await readFile(join(folder, "ledger.json"), "utf8").catch(() => "");
    if (raw) expect(Object.keys(JSON.parse(raw).entries)).toHaveLength(0);
  });
  it("rejects currently unsupported manifest native widget BEFORE claiming it", async () => {
    const candidate = manifest("Native Widget", "dashboard_widget");
    const result = await dispatch("apply_dashboard_manifest", {
      ...candidate, idempotency_key: "unsupported-dashboard-widget",
    });
    expect(result).toMatchObject({ ok: false, error: { code: "widget_runtime_not_attested" } });
    const raw = await readFile(join(folder, "ledger.json"), "utf8").catch(() => "");
    if (raw) expect(Object.keys(JSON.parse(raw).entries)).toHaveLength(0);
  });
  it("refuses a purported create_view dry_run rather than executing after field stripping", async () => {
    expect(await dispatch("create_view", { ...linked(), dry_run: true })).toMatchObject({
      ok: false, error: { code: "create_view_dry_run_unsupported" },
    });
    expect(await dispatch("create_view", { ...linked(), dry_run: false, idempotency_key: "dry-false" }))
      .toMatchObject({ ok: false, error: { code: "create_view_dry_run_unsupported" } });
    expect(await dispatch("create_view", { ...linked(), dry_run: "true", idempotency_key: "dry-string" }))
      .toMatchObject({ ok: false, error: { code: "create_view_dry_run_unsupported" } });
    expect(await dispatch("create_view", { ...linked(), dry_run: true, idempotency_key: "dry-test" }))
      .toMatchObject({ ok: false, error: { code: "create_view_dry_run_unsupported" } });
    expect(await dispatch("create_view", {
      items: [linked(), { ...view(), dry_run: true }], idempotency_key: "batch-dry",
    })).toMatchObject({ ok: false, error: { code: "create_view_dry_run_unsupported" } });
  });
});
