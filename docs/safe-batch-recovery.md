# NotionAwkoy protected batch recovery and forecast

## Scope and non-goals
The provider's idempotency key is a **local durable admission fence**, not a
Notion API transaction or a promise of exactly-once remote effects. This
feature is intended for the protected, single-host, single-account-scoped
NotionAwkoy service and does not coordinate independently operating hosts
or third-party Notion API writers.

The hard defaults remain **20 batch items, 60 Notion API reservations, and
30 seconds**. Only already-approved bounded environment overrides can change
those ceilings. The soft adaptive forecast can stop earlier, never extend them.

## Explicit safe continuation
Send a non-atomic keyed batch normally. If the original returned a
`manual_resume.not_started_indices` suffix with no uncertain outcomes,
repeat **the exact original operation, ordered items, atomic flag,
concurrency, and idempotency key**, adding `resume_pending: true`.

If a worker crashed before completing its durable batch result, only submit
this marker after independently verifying the former process was terminated.
Recovery is allowed only if the ledger verifies every previously started
item has an atomic, safe settled checkpoint. A missing checkpoint, unknown
provider result, unresolved rollback, changed request fingerprint, stale
owner, or copied release ledger produces HOLD; no write is replayed.

The ledger checks original key/operation/target/payload digests, original
per-item digests, a bound policy version and ledger path, the SHA-256 of the
**immutable protected runtime release manifest** (wrapper/source/package pins),
an owner-generation epoch, and a native process liveness check. An absent or
changed deployment identity blocks recovery even if the ledger path is the same.
The isolated test harness may supply an explicitly pinned SHA-256; production
uses the verified runtime manifest. A file lock serializes each ownership transition. Only one owner may start a new, previously untouched
item. Confirmed settled prefix items are returned from privacy-sanitized
durable results and **never sent to Notion again**. An invalid first-time
resume marker returns `resume_key_not_found` without creating a batch.

Crash recovery of atomic batches is not supported. Non-atomic batches do not invoke rollback even when an operation defines one. A prior indeterminate
result is not converted into "not sent" merely because a process died.
The same key cannot be used for a different request or a different release
ledger. Recovery after immutable release migration requires independent
human reconciliation; never copy the ledger to bypass the scope guard.

## Adaptive stop-early estimate
Every completed item contributes its full wall-clock handler time and
reserved Notion API-request count, including SDK pacing. A subsequent
item is not started if its conservative forecast exceeds remaining request
capacity: maximum observed per-item cost or a fixed baseline, plus a
fixed safety margin and finalization reserve. Both API count and elapsed
time are evaluated. Forecast metadata appears in the `request` receipt.

An estimated stop returns `not_started_forecast` and leaves all untouched
indices available for *explicit* qualified continuation. A potentially
sent or partially applied write stops the rest of that batch as
`not_started_reconciliation`; any such key requires authoritative
Notion state reconciliation before another write.

## Release acceptance
Tests must demonstrate: restart-safe checkpoint persistence; no duplicate
transport across competing recovery attempts; exact payload and deployment
binding; stale epoch rejection; pre-send, uncertain, and completed states;
separate forward/rollback budgets; and unmodified 20/60/30 hard ceilings.
Run TypeScript build and full Vitest. AiGentAI Copilot source-grounded PASS,
the protected wrapper/release manifest, controlled native handoff, and
independent Notion MCP acceptance are separately required before deployment.
