import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  beginIdempotentRequest, getReceiptById, markDownstreamAttempt,
  recordItemOutcome,
} from "../src/dispatch/protected-idempotency.js";

const priorState = process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH;
const priorPin = process.env.NOTIONNOW_RESUME_DEPLOYMENT_SHA256;
let scratch: string;
let ledger: string;

const payload = () => ({
  items: [{ value: "secret-a" }, { value: "secret-b" }, { value: "secret-c" }],
  concurrency: 1,
  idempotency_key: "recover-" + randomUUID(),
});

async function setup() {
  const p = payload();
  const admitted = await beginIdempotentRequest("set_page_title", p, p.idempotency_key);
  if (admitted.action !== "execute") throw new Error("Fixture admission rejected");
  return { p, context: admitted.context };
}
async function deadOwner() {
  const file = JSON.parse(await readFile(ledger, "utf8"));
  const entry = Object.values(file.entries)[0] as Record<string, unknown>;
  entry.owner_pid = 2147483601;
  entry.owner_instance = "terminated-native-process";
  await writeFile(ledger, JSON.stringify(file));
}
async function corruptEntry(callback: (entry: any) => void) {
  const file = JSON.parse(await readFile(ledger, "utf8"));
  callback(Object.values(file.entries)[0]);
  await writeFile(ledger, JSON.stringify(file));
}

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "notionnow-recovery-report-"));
  ledger = join(scratch, "ledger.json");
  process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH = ledger;
  process.env.NOTIONNOW_RESUME_DEPLOYMENT_SHA256 = "a".repeat(64);
});
afterEach(async () => {
  if (priorState === undefined) delete process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH;
  else process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH = priorState;
  if (priorPin === undefined) delete process.env.NOTIONNOW_RESUME_DEPLOYMENT_SHA256;
  else process.env.NOTIONNOW_RESUME_DEPLOYMENT_SHA256 = priorPin;
  await rm(scratch, { recursive: true, force: true });
});

describe("non-authorizing idempotency recovery evidence", () => {
  it("classifies safe recorded prefix and no-checkpoint suffix read-only after owner death", async () => {
    const { p, context } = await setup();
    await markDownstreamAttempt(context, 0, p.items[0]);
    await recordItemOutcome(context, 0, {
      index: 0, ok: true, data: { title: "never persist secret contents" },
    });
    await deadOwner();
    const before = await readFile(ledger, "utf8");
    const lookedUp = await getReceiptById(context.receipt_id);
    const after = await readFile(ledger, "utf8");
    expect(after).toBe(before);
    expect(lookedUp).toMatchObject({ ok: true, data: {
      recovery: { classification: "potential_safe_suffix", total_items: 3,
        settled_checkpoint_indices: [0], unresolved_started_indices: [],
        without_started_checkpoint_indices: [1, 2], same_immutable_release: true,
        owner_process_running: false, authoritative_resume_authorized: false },
    } });
    const output = JSON.stringify(lookedUp);
    expect(output).not.toContain("secret-a");
    expect(output).not.toContain("secret-b");
    expect(output).not.toContain("never persist secret contents");
    expect(output).not.toContain(p.idempotency_key);
    expect(output).not.toContain("terminated-native-process");
  });

  it("requires native reconciliation for a started item without terminal receipt", async () => {
    const { p, context } = await setup();
    await markDownstreamAttempt(context, 0, p.items[0]);
    await deadOwner();
    const lookedUp = await getReceiptById(context.receipt_id);
    expect(lookedUp.data.recovery).toMatchObject({
      classification: "native_reconciliation_required",
      settled_checkpoint_indices: [], unresolved_started_indices: [0],
      without_started_checkpoint_indices: [1, 2],
      authoritative_resume_authorized: false,
    });
  });

  it("never treats a prior alive owner as permission to resume", async () => {
    const { p, context } = await setup();
    await markDownstreamAttempt(context, 0, p.items[0]);
    await recordItemOutcome(context, 0, { index: 0, ok: true });
    const lookedUp = await getReceiptById(context.receipt_id);
    expect(lookedUp.data.recovery).toMatchObject({
      classification: "owner_still_running", owner_process_running: true,
      authoritative_resume_authorized: false,
    });
  });

  it("refuses to invent untouched indexes when old durable state lacks total item count", async () => {
    const { context } = await setup();
    await deadOwner();
    await corruptEntry((entry) => { delete entry.item_count; });
    const lookedUp = await getReceiptById(context.receipt_id);
    expect(lookedUp.data.recovery).toMatchObject({
      classification: "insufficient_history", total_items: null,
      without_started_checkpoint_indices: [], authoritative_resume_authorized: false,
    });
  });

  it("reports a corrupt index or incomplete write count as insufficient history", async () => {
    const { p, context } = await setup();
    await markDownstreamAttempt(context, 0, p.items[0]);
    await recordItemOutcome(context, 0, { index: 0, ok: true });
    await deadOwner();
    await corruptEntry((entry) => { entry.item_progress["00"] = entry.item_progress["0"]; });
    expect((await getReceiptById(context.receipt_id)).data.recovery).toMatchObject({
      classification: "insufficient_history", without_started_checkpoint_indices: [],
    });
    await corruptEntry((entry) => { delete entry.item_progress["00"]; entry.downstream_write_count = 3; });
    expect((await getReceiptById(context.receipt_id)).data.recovery).toMatchObject({
      classification: "insufficient_history", authoritative_resume_authorized: false,
    });
  });

  it("reports cross-release mismatch without treating checkpoint visibility as authorization", async () => {
    const { p, context } = await setup();
    await markDownstreamAttempt(context, 0, p.items[0]);
    await recordItemOutcome(context, 0, { index: 0, ok: true });
    await deadOwner();
    process.env.NOTIONNOW_RESUME_DEPLOYMENT_SHA256 = "b".repeat(64);
    const lookedUp = await getReceiptById(context.receipt_id);
    expect(lookedUp.data.recovery).toMatchObject({
      classification: "insufficient_history", same_immutable_release: false,
      authoritative_resume_authorized: false,
    });
  });
});
