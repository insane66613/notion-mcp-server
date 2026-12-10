import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, beforeEach, afterEach, describe, it, expect, vi } from "vitest";

const PAGE = "3ab5030f-c6e5-801e-b170-cd93167dd607";
const BLOCK = "b18bd0fd-236e-49cc-8a7f-2cc9b2d712dd";
const UPLOAD = "77ceffb9-98b2-44e9-a4b3-4078eb30fd35";
const client = {
  pages: { retrieve: vi.fn() },
  blocks: { update: vi.fn(), retrieve: vi.fn(), children: { append: vi.fn(), list: vi.fn() } },
  fileUploads: { create: vi.fn(), send: vi.fn(), complete: vi.fn() },
  views: { create: vi.fn(), retrieve: vi.fn() },
};
vi.mock("../src/services/notion.js", () => ({ getClient: async () => client }));
import { initOperations } from "../src/operations/index.js";
import { dispatch } from "../src/dispatch/index.js";
import { getReceiptById } from "../src/dispatch/protected-idempotency.js";

let dir = "";
const manifest = {
  dashboard_id: "phase-r45", title: "R45", target_page_id: PAGE,
  native_views: [],
  visuals: [{ component_id: "r45-visual", component_type: "kpi_card" as const,
    version: "1.0.0", props: { cards: [{ label: "Test", value: 5 }] } }],
};
const previous = {
  id: BLOCK, type: "embed", embed: {
    caption: [{ plain_text: "[nn:id=r45-visual;v=0.1.0;sha=prior1234567;gen=2026-12-01T00:00:00Z]" }],
  },
};

beforeAll(async () => { await initOperations(); });
beforeEach(async () => {
  vi.clearAllMocks();
  dir = await mkdtemp(join(tmpdir(), "r45-embed-"));
  vi.stubEnv("NOTION_MCP_IDEMPOTENCY_STATE_PATH", join(dir, "ledger.json"));
  vi.stubEnv("NOTION_ALLOW_HTML_EMBEDS", "true");
  vi.stubEnv("NOTIONNOW_RESUME_DEPLOYMENT_SHA256", "a".repeat(64));
  client.pages.retrieve.mockResolvedValue({ id: PAGE, is_locked: false, icon: null });
  client.blocks.children.list.mockResolvedValue({
    results: [previous], has_more: false, next_cursor: null,
  });
  client.fileUploads.create.mockResolvedValue({ id: UPLOAD, status: "pending" });
  client.fileUploads.send.mockResolvedValue({ id: UPLOAD, status: "uploaded", content_type: "text/html" });
  client.blocks.update.mockResolvedValue({ id: BLOCK, type: "embed" });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = "";
});
describe("R45 visual update durable phase checkpoint", () => {
  it("fsyncs STARTED then response_verified for a native matching block update", async () => {
    const result = await dispatch("reconcile_dashboard", {
      manifest, dry_run: false, idempotency_key: "R45-phase-ok",
    });
    expect(result).toMatchObject({ ok: true, idempotency_receipt: { durable: true } });
    expect(client.blocks.update).toHaveBeenCalledTimes(1);
    const ledger = JSON.parse(await readFile(join(dir, "ledger.json"), "utf8"));
    const entry = Object.values(ledger.entries)[0] as any;
    const phases = Object.values(entry.phase_progress) as any[];
    expect(phases).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: "dashboard.embed_update", status: "response_verified",
        block_id: BLOCK, file_upload_id: UPLOAD }),
    ]));
  });

  it("preserves a started phase when the native block update acknowledgment is lost", async () => {
    client.blocks.update.mockRejectedValueOnce(new Error("post-send response lost"));
    const first = await dispatch("reconcile_dashboard", {
      manifest, dry_run: false, idempotency_key: "R45-phase-lost",
    });
    expect(first).toMatchObject({ ok: false, error: {
      code: "dashboard_reconciliation_indeterminate", send_state: "sent_outcome_unknown",
    }, idempotency_receipt: { decision: "indeterminate", durable: false } });
    const id = (first as any).idempotency_receipt.receipt_id;
    const recovered = await getReceiptById(id);
    expect(recovered).toMatchObject({ ok: true, data: {
      recovery: { classification: "native_reconciliation_required" },
    } });
    const ledger = JSON.parse(await readFile(join(dir, "ledger.json"), "utf8"));
    const entry = Object.values(ledger.entries)[0] as any;
    const phases = Object.values(entry.phase_progress) as any[];
    expect(phases).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: "dashboard.embed_update", status: "started",
        block_id: BLOCK, file_upload_id: UPLOAD }),
    ]));
    expect(client.blocks.update).toHaveBeenCalledTimes(1);
  });

  it("refuses malformed successful provider identity without marking phase settled", async () => {
    client.blocks.update.mockResolvedValueOnce({ id: "different-block", type: "embed" });
    const result = await dispatch("reconcile_dashboard", {
      manifest, dry_run: false, idempotency_key: "R45-phase-malformed",
    });
    expect(result).toMatchObject({ ok: false, error: {
      code: "dashboard_reconciliation_indeterminate", send_state: "sent_outcome_unknown",
    } });
    const ledger = JSON.parse(await readFile(join(dir, "ledger.json"), "utf8"));
    const entry = Object.values(ledger.entries)[0] as any;
    const phases = Object.values(entry.phase_progress) as any[];
    expect(phases).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: "dashboard.embed_update", status: "started" }),
    ]));
  });
});
