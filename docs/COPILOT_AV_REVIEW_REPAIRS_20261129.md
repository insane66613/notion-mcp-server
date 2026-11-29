# Copilot Advanced Visuals Release Review — 2026-11-29

**Reviews:** `chatjob-3cdccc075b6942a4823c6c83` (release **HOLD**); `chatjob-4372e1dc37914fff9d4a890b` (patch **REPAIR**).
**Pinned baseline:** downstream `be4c145601a9b20694af7ff8df30822c803ed9cc`; Portal bundle `0ba9cf0f36f8a8c98ef614d74b9df114dfb71195`.
**Scope:** staging repair, not production activation or legal-record mutation.

## Scoped repairs on downstream development branch

- `validateHtmlBundle` rejects nested frames/objects/base tags, inline event handlers, dangerous URL schemes, external styles and media, form/refresh navigation, browser storage and parent-frame access.
- Added pinned `parse5@8.1.1` HTML5 parsing for normalized entity-decoded attributes and malformed-tag recovery, a conservative CSS escape/URL deny policy, restrictive CSP checks, and allowlisted HTTPS Notion page navigation with `noopener noreferrer`. Adversarial fixture tests entity-encoded schemes, protocol-relative resources, malformed SVG, CSS evasions and scriptable SVG data URLs. **Not** proof of complete XSS sanitization or actual iframe sandbox security.
- `apply_dashboard_manifest` now returns `ok:false` when individual writes fail and exposes a structured `error.details` effect ledger, requiring manual reconciliation before a replay.
- New synthetic fixtures check both execution orders and injected credential/signed-URL exception messages. Unverified remote write outcomes now use `indeterminate` and public effects emit fixed classifications, not raw SDK errors.
- Non-atomic compiler still lacks a durable cross-process per-step journal and comprehensive failpoint coverage. Never replay a partially applied manifest blindly. `failed_count` is retained for API compatibility but means unresolved responses, not confirmed remote non-commit.

## Independent release acceptance still required

1. Clean source-to-tarball and overlay provenance, deterministic manifest, exact SHA-256 verification.
2. Multi-account negative tests across reads, writes, caches, file uploads, component IDs and receipt IDs.
3. W144 versus candidate operation-schema and permission compatibility snapshot; full 92-operation Portal and ChatGPT connector readback.
4. Browser sandbox and CSP review with malicious HTML/CSS/SVG and cross-origin probes; evidence that sensitive data cannot escape.
5. Durable compiler recovery/uncertain-outcome tests; preserve effect IDs and fail closed on any unknown mutation outcome.
6. Verified candidate PR and independent reviewer approvals, immutable cutover, service generation and rollback checks.

**Release status:** HOLD until all of the above pass. The managed Portal GUI must not be rebuilt for a routine NotionNow service update.
