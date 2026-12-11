# Advanced visuals: 3.6.1 integration (R30)

This documentation applies to the **source integration candidate**, not to a production release until its exact commit is independently activated and checked. The NotionAwkoy production package remains pinned separately.

## Operations and compatibility

This port adds 30 registered operation names to the version 3.6.1 registry: interactive HTML block validation and lifecycle, visual component rendering, dashboard planning/reconciliation, native layout convenience operations, relation inspection and graph summaries, and visual-dependency status/refresh. The server retains three MCP entrypoints (`notion_read`, `notion_write`, `notion_describe`), its current SDK 5.32.0, strict icon URL rules, and protected original-key batch admission. New bundled HTML parsing uses `parse5@8.1.1`.

The predecessor-era `create_linked_database` operation is **not restored**. Use current `create_view` with `data_source_id` and `create_database: { parent: { type: "page_id", page_id: "<uuid>" } }`, which checks `append_blocks` permission as well as `create_view`.

## Security and operational limitations

- HTML validation is an explicit policy check, **not sanitization** or proof of safe execution. Do not render arbitrary HTML in a trusted browser origin. The validator refuses dangerous links, external scripts/assets, active embeds and known exfiltration constructions, but no finite string validator establishes absolute safety.
- Raw caller-authored HTML publication through `create_html_block`, `update_html_block`, `refresh_html_block` and live `ensure_html_block` is **unconditionally disabled** in this revision. `NOTION_ALLOW_HTML_EMBEDS=true` does **not** enable raw HTML. Validation and dry-run remain read-only. Executable HTML publication requires server-registry-generated content with in-process provenance, operator HTML-embed permission and the relevant native mutation permissions. The in-process provenance token is not an immutable-binary attestation.
- `apply_dashboard_manifest` is explicitly **non-atomic**: multiple native Notion writes may have committed before an error or timeout. Return per-step reconciliation evidence and never blindly resubmit an unknown-outcome manifest. Existing protected dispatch idempotency is not a remote exactly-once guarantee for nested Notion writes.
- Visual refresh and dependency state is process-local, not a multi-process or crash-durable source of truth. It is not a substitute for protected batch receipts, profile authorization leases, or native readback.
- A Git merge or passing mock tests does not verify live Notion API acceptance. Before enabling new mutation paths in production, obtain exact-source Copilot technical review, native disposable-page read/write/unknown-outcome acceptance, and immutable affected-service-only release/rollback verification. Do not rebuild or restart the Portal for this MCP-only code.

## Test evidence

The R30 integrated branch passed `npm run build`, focused HTML/layout/visual and current guard regressions, and the complete Vitest suite. Exact counts and tested SHA belong in the canonical NotionAwkoy receipt rather than being inferred from this document.
