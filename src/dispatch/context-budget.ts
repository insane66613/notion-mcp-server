import { getClient } from "../services/notion.js";
import type { OperationResult } from "../operations/types.js";

type Dict = Record<string, unknown>;
type BudgetError = { code: string; message: string; fix: string };
type BudgetPolicy = Map<string, number>;
const pageQueues = new Map<string, Promise<void>>();
const UUID = /^[0-9a-f]{32}$/i;
const RECEIPT = /\bRCP-\d{8}-[A-Z0-9-]+\b/gi;
const chars = (text: string): number => Array.from(text).length;

const record = (value: unknown): Dict | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Dict : undefined;
const normalize = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const id = value.replace(/-/g, "").toLowerCase();
  return UUID.test(id) ? id : undefined;
};
const error = (code: string, message: string, fix: string): BudgetError =>
  ({ code, message, fix });

/** Explicit page scope. Invalid policy never silently disables a guard. */
export function readContextBudgets(raw = process.env.NOTION_CONTEXT_PAGE_BUDGETS): BudgetPolicy {
  const budgets = new Map<string, number>();
  if (!raw?.trim()) return budgets;
  const value: unknown = JSON.parse(raw);
  const entries = record(value);
  if (!entries) throw new Error("NOTION_CONTEXT_PAGE_BUDGETS must be a JSON object");
  for (const [page, amount] of Object.entries(entries)) {
    const id = normalize(page);
    if (!id || !Number.isInteger(amount) || (amount as number) < 1000 ||
        (amount as number) > 100000) {
      throw new Error("Invalid context page budget entry: " + page);
    }
    budgets.set(id, amount as number);
  }
  return budgets;
}

/** A second idempotency key cannot bypass duplicate receipt-ID/content checks. */
export function contextBudgetDecision(
  current: string, operation: string, payload: Dict, limit: number,
  originalText?: string
): { projected: number; reason?: BudgetError } {
  const markdown = payload.markdown;
  let next = current;
  let adjustment = 0;
  if (operation === "append_blocks") {
    if (typeof markdown !== "string") {
      return { projected: chars(current), reason: error("context_structured_append_hold",
        "Structured appends to a budgeted page cannot be measured safely.",
        "Use Markdown on the guarded page, or reconcile a separately approved scoped operation.") };
    }
    const existingIds = new Set(Array.from(current.matchAll(RECEIPT), (m) => m[0].toLowerCase()));
    for (const match of markdown.matchAll(RECEIPT)) {
      const id = match[0].toLowerCase();
      if (existingIds.has(id)) {
        return { projected: chars(current), reason: error("duplicate_receipt_id",
          "This receipt ID already exists on the target page or within the proposed append.",
          "Update its existing record after independent readback; do not append another receipt.") };
      }
      existingIds.add(id);
    }
    if (markdown.trim().length >= 20 && current.includes(markdown.trim())) {
      return { projected: chars(current), reason: error("duplicate_receipt_content",
        "The proposed receipt content is already on the target page.",
        "Reuse the existing receipt and update its pointer.") };
    }
    next += "\n" + markdown;
  } else if (operation === "update_page_markdown") {
    if (payload.allow_async === true) {
      return { projected: chars(current), reason: error("context_async_update_hold",
        "Asynchronous page updates cannot receive immediate budget readback.",
        "Use a synchronous scoped update and verify persisted Markdown.") };
    }
    const updates = payload.content_updates;
    if (Array.isArray(updates)) {
      for (const item of updates) {
        const update = record(item);
        if (!update || typeof update.old_str !== "string" ||
            typeof update.new_str !== "string" || !next.includes(update.old_str)) {
          return { projected: chars(current), reason: error("context_replace_source_mismatch",
            "Targeted replacement does not match the verified source.",
            "Read the source again and use exact unique text.") };
        }
        next = update.replace_all_matches === true
          ? next.split(update.old_str).join(update.new_str)
          : next.replace(update.old_str, update.new_str);
      }
    } else if (typeof markdown === "string") {
      next = payload.insert_content ? current + "\n" + markdown : markdown;
    } else {
      return { projected: chars(current), reason: error("context_unknown_update_hold",
        "The proposed page update cannot be measured.", "Use a bounded Markdown update.") };
    }
  } else if (operation === "update_block") {
    if (typeof originalText !== "string") {
      return { projected: chars(current), reason: error("context_block_snapshot_unavailable",
        "The target block has no verified current rich-text snapshot.",
        "Reconcile the native block type and source text before this update.") };
    }
    const data = record(payload.data);
    const value = typeof markdown === "string" ? markdown :
      data?.[(data?.type as string) || "paragraph"];
    const typed = record(value);
    const rich = typed?.rich_text;
    // Partial/structured updates can expand Markdown without a rich_text delta.
    // Only plain, unlinked text is measurable before the provider write.
    if (typeof value !== "string" && (
      !typed || Object.keys(typed).some((key) => key !== "rich_text") ||
      !Array.isArray(rich) || rich.some((part) => {
        const item = record(part);
        const text = record(item?.text);
        return !item || (item.type !== undefined && item.type !== "text") ||
          Object.keys(item).some((key) => key !== "type" && key !== "text") ||
          !text || typeof text.content !== "string" ||
          Object.keys(text).some((key) => key !== "content");
      })
    )) {
      return { projected: chars(current), reason: error("context_structured_update_hold",
        "This block update may change rendered Markdown in unmeasurable fields.",
        "Use a bounded Markdown update or reconcile the structured edit separately.") };
    }
    const text = typeof value === "string" ? value :
      Array.isArray(rich) ? rich.map((part) =>
        String(record(record(part)?.text)?.content)).join("") : originalText;
    adjustment = chars(text) - chars(originalText);
  }
  const projected = chars(next) + adjustment;
  if (projected > limit && projected >= chars(current)) {
    return { projected, reason: error("context_budget_exceeded",
      "Proposed page would exceed its " + limit + "-character budget (" + projected + ").",
      "Reduce content or place the full receipt in a designated COLD shard.") };
  }
  return { projected };
}

async function withPageQueue<T>(id: string, action: () => Promise<T>): Promise<T> {
  const preceding = pageQueues.get(id) ?? Promise.resolve();
  let release!: () => void;
  const completion = new Promise<void>((resolve) => { release = resolve; });
  pageQueues.set(id, completion);
  await preceding;
  try { return await action(); }
  finally {
    release();
    if (pageQueues.get(id) === completion) pageQueues.delete(id);
  }
}

type Client = Awaited<ReturnType<typeof getClient>>;
type Target = { id: string; limit: number; originalText?: string };
type ScopeResolution = Target | { hold: BudgetError };
async function targetFor(
  name: string, payload: Dict, budgets: BudgetPolicy, notion: Client,
  captureOriginalText = false
): Promise<ScopeResolution | undefined> {
  let id = normalize(name === "update_page_markdown" ? payload.page_id : payload.block_id);
  if (!id) return undefined;
  let originalText: string | undefined;
  // Database rows are parented by a data source, which is parented by a database.
  // Keep traversing the native object chain until a configured page or workspace.
  let kind: "block" | "data_source" | "database" = "block";
  const visited = new Set<string>();
  // A registered ancestor exactly 12 parent edges away is still in scope.
  for (let depth = 0; depth <= 12; depth++) {
    const nodeKey = kind + ":" + id;
    if (visited.has(nodeKey)) return { hold: error("context_ancestry_cycle_hold",
      "Cycle in the target block's parent chain.", "Resolve native block ancestry before mutation.") };
    visited.add(nodeKey);
    const limit = kind === "block" ? budgets.get(id) : undefined;
    if (limit !== undefined) return { id, limit, originalText };
    if (name === "update_page_markdown") return undefined;
    if (depth === 12) return { hold: error("context_ancestry_depth_hold",
      "Ancestry did not resolve within 12 parent edges.",
      "Reconcile the native parent chain before any write; never infer an unguarded page.") };
    let block: Dict;
    try {
      block = kind === "data_source"
        ? await notion.dataSources.retrieve({ data_source_id: id }) as unknown as Dict
        : kind === "database"
          ? await notion.databases.retrieve({ database_id: id }) as unknown as Dict
          : await notion.blocks.retrieve({ block_id: id }) as unknown as Dict;
    } catch { throw new Error("Unable to establish page ancestry before guarded write"); }
    if (depth === 0 && name === "update_block" && captureOriginalText) {
      const typed = record(block[block.type as string]);
      const rich = typed?.rich_text;
      if (Array.isArray(rich)) originalText = rich.map((item) => {
        const part = record(item);
        return String(part?.plain_text ?? record(part?.text)?.content ?? "");
      }).join("");
    }
    const parent = record(block.parent);
    // A source can belong to a database or another synchronized data source.
    // Neither a source nor an invalid workspace discriminator may terminate
    // ancestry as an unguarded write.
    if (kind === "data_source" &&
        parent?.type !== "database_id" && parent?.type !== "data_source_id") {
      return { hold: error("context_ancestry_unresolved_hold",
        "A native data-source parent is not a database or data source.",
        "Resolve the containing source/database before allowing a write.") };
    }
    if (parent?.type === "workspace") {
      if (parent.workspace === true) return undefined;
      return { hold: error("context_ancestry_unresolved_hold",
        "The native workspace terminal discriminator is incomplete.",
        "Verify the exact native workspace parent before allowing a write.") };
    }
    const type = parent?.type;
    const next = type === "page_id" ? normalize(parent?.page_id)
      : type === "block_id" ? normalize(parent?.block_id)
      : type === "data_source_id" ? normalize(parent?.data_source_id)
      : type === "database_id" ? normalize(parent?.database_id) : undefined;
    if (!next) {
      return { hold: error("context_ancestry_unresolved_hold",
        "The native parent is incomplete or its object kind is unsupported.",
        "Resolve native page, block, data-source, and database ownership before mutation.") };
    }
    kind = type === "data_source_id" ? "data_source"
      : type === "database_id" ? "database" : "block";
    id = next;
  }
  return { hold: error("context_ancestry_depth_hold",
    "Ancestry remained unresolved.", "Reconcile native ancestry before mutation.") };
}

async function completeMarkdown(notion: Client, pageId: string): Promise<string> {
  const page = await notion.pages.retrieveMarkdown({ page_id: pageId });
  if (page.truncated !== false || !Array.isArray(page.unknown_block_ids) ||
      page.unknown_block_ids.length > 0 || typeof page.markdown !== "string") {
    throw new Error("Context guard cannot verify complete Notion Markdown for page " + pageId);
  }
  return page.markdown;
}

/**
 * A scoped, fail-closed guard for configured pages, not a workspace-wide lock.
 * It serializes writes inside one process; other hosts and direct Notion users
 * require separate admission coordination and post-write reconciliation.
 */
export async function withContextBudget(
  operation: string, raw: unknown, handler: () => Promise<OperationResult>
): Promise<OperationResult> {
  if (!["append_blocks", "update_page_markdown", "update_block", "batch_mixed_blocks"].includes(operation)) {
    return handler();
  }
  const budgets = readContextBudgets();
  if (!budgets.size) return handler();
  const payload = record(raw);
  if (!payload) return handler();
  const notion = await getClient();
  if (operation === "batch_mixed_blocks" && Array.isArray(payload.operations)) {
    for (const item of payload.operations) {
      const op = record(item);
      if (!op || !["append", "update", "delete"].includes(String(op.op)) ||
          !normalize(op.block_id)) {
        return { ok: false, error: error("context_mixed_batch_invalid_op_hold",
          "A mixed batch has an unrecognized operation or unresolved target.",
          "Validate every operation kind and native block ID before any write.") };
      }
      // Deletions require the same ancestry guard as updates.
      const mapped = op.op === "append" ? "append_blocks" : "update_block";
      const resolved = await targetFor(mapped, op, budgets, notion);
      if (resolved && "hold" in resolved) return { ok: false, error: resolved.hold };
      if (resolved) {
        return { ok: false, error: error("context_mixed_batch_hold",
          "A mixed block batch touches a budgeted page; its cumulative size cannot be proved.",
          "Use individually guarded writes with native readback instead.") };
      }
    }
    return handler();
  }
  const target = await targetFor(operation, payload, budgets, notion);
  if (target && "hold" in target) return { ok: false, error: target.hold };
  if (!target) return handler();
  return withPageQueue(target.id, async () => {
    // The first ancestry lookup selects the queue only. A descendant append or
    // block update must revalidate ancestry after prior queued writers finish.
    // For update_block, the original rich-text snapshot must also be fresh.
    let snapshotTarget = target;
    if (operation === "update_block" ||
        (operation === "append_blocks" && normalize(payload.block_id) !== target.id)) {
      let fresh: ScopeResolution | undefined;
      try { fresh = await targetFor(
        operation, payload, budgets, notion, operation === "update_block"
      ); }
      catch (cause) {
        return { ok: false, error: error("context_ancestry_readback_hold",
          String(cause), "Reconcile the native block's current ancestry before mutation.") };
      }
      if (fresh && "hold" in fresh) return { ok: false, error: fresh.hold };
      if (!fresh || fresh.id !== target.id) {
        return { ok: false, error: error("context_ancestry_changed_hold",
          "The target block no longer resolves to the same guarded page.",
          "Read the current native ancestry and retry only as a distinct authorized write.") };
      }
      snapshotTarget = fresh;
    }
    let current: string;
    try { current = await completeMarkdown(notion, target.id); }
    catch (cause) {
      return { ok: false, error: error("context_readback_unavailable",
        String(cause), "Do not mutate until the complete source can be retrieved.") };
    }
    const assessment = contextBudgetDecision(
      current, operation, payload, target.limit, snapshotTarget.originalText
    );
    if (assessment.reason) return { ok: false, error: assessment.reason };
    const result = await handler();
    if (!result.ok) return result;
    if (record(result.data)?.queued === true) {
      return { ok: false, data: result.data, error: error("context_async_postwrite_unverified",
        "An update was queued; it has not been independently confirmed in Notion.",
        "Preserve the returned task receipt, poll it read-only, then verify the actual page. Do not replay.") };
    }
    try {
      const persisted = await completeMarkdown(notion, target.id);
      if (chars(persisted) > target.limit && chars(persisted) >= chars(current)) {
        return { ok: false, error: error("context_postwrite_budget_breach",
          "Write may have committed, but persisted Markdown exceeds budget (" +
          chars(persisted) + "/" + target.limit + ").",
          "Do not replay. Reconcile the native page and archive/compact under authorization.") };
      }
    } catch (cause) {
      return { ok: false, error: error("context_postwrite_unverified",
        "Write may have committed; post-write source verification failed: " + String(cause),
        "Do not replay. Reconcile native source before further edits.") };
    }
    return result;
  });
}
