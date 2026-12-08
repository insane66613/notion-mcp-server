# Scoped Notion context-budget admission (SCCTX R12)

This optional dispatch guard protects explicitly configured Notion page UUIDs in the
NotionAwkoy MCP process. It is not a workspace-wide policy engine and does not affect
Notion UI, direct SDK clients, other profiles, or other hosts.

## Activation

Set the affected immutable MCP service's environment before launch, for example:

NOTION_CONTEXT_PAGE_BUDGETS={"42fe8db4692681ccb10fe8c607766561":6500,"42ae8db469268178aef9c40d87d74ad8":6500}

Each key is a Notion page UUID (dashed or undashed), each value an integer 1000–100000.
No environment variable means no budget enforcement; an invalid configured mapping
fails closed for guarded writes. Source and authorization must be verified before enabling
a page. Never apply a HOT cap to original legal evidence or unrelated source pages.
The adopted 6,500-character HOT and 12,000-character COLD caps are policy inputs,
not inferred automatically from a page title.

## Write behavior

- For a registered page, append_blocks, update_block, and update_page_markdown
  require complete native Markdown before mutation. batch_mixed_blocks touching a
  registered page fails closed because its cumulative effect cannot be pre-proven.
- The guard estimates Unicode code-point length, allows reducing already-oversize
  content, and rejects projected growth past the limit.
- Appending the same RCP-YYYYMMDD-* receipt identifier is denied whether it
  already exists on the page or repeats within one incoming Markdown append,
  case-insensitively, even if distinct idempotency keys are used. Exact long
  duplicated content is also denied.
- Incomplete source, ambiguous replacement, structured append/update, and asynchronous
  update require reconciliation. For `update_block`, only bounded Markdown or plain,
  unlinked text-only `rich_text` replacement is admitted: metadata-only changes,
  linked/mention rich elements, and nested fields such as table cells are held because
  their rendered Markdown size cannot be predicted safely. After successful
  synchronous writes it rereads persisted Markdown; unverified/over-budget results
  report possible partial application.
  Never auto-replay an unknown-outcome write.
- Descendant writes must have a provable native parent chain: exactly twelve
  parent edges may resolve to a configured page; deeper unresolved ancestry,
  missing parent metadata and parent cycles fail closed with explicit hold
  codes. The guard does not silently downgrade an unknown target to unguarded.
- The per-page queue serializes eligible writes within one Node process only.
  update_block refreshes its current block text and confirms ancestry **inside**
  that queue before measuring against complete native page Markdown. Unknown
  mixed-batch kinds or malformed targets fail closed before any batch mutation.
  It is NOT a distributed lock. Separate hosts and direct Notion clients can race;
  native post-write verification is necessary but not proof of global exclusivity.
- Other mutation surfaces, rich formatting expansion, and semantically duplicated
  receipts are not globally intercepted. Do not describe this as universal enforcement.
- Each guarded write adds native source reads; inspect Notion rate budgets under load.

## Release gates

Use the existing atomic task and governance, exclusive owner, reviewed exact HEAD,
tests, a pinned affected-service-only immutable release, native MCP initialize/list/call,
test-page append/update/reject canaries, rollback and readback. Do not restart Portal
for a Notion MCP-only change. Operator must verify actual running release and configured
environment before claiming enforcement is live.
