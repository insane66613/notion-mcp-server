# Protected Dashboard widget coordination (R30 source integration)

This is an **isolated source candidate**, not active production admission. Exact tested SHA and release state are recorded in the existing NotionAwkoy atomic task.

## Implemented source

- `widget-identity.ts` derives bounded canonical widget creation intent (Dashboard ID, name, configuration, authorized principal/workspace) and a fingerprint.
- `dashboard-widget-receipts.ts` provides a strict SQLite receipt state machine with versioned schema, compare-and-swap owner leases, one-call admission, ambiguity holds, native success verification, and fail-closed backend rejection. Its file identity, journal mode and per-scope verifier are supplied by a **trusted supervisor** and cannot be authorized by an arbitrary process environment value.
- `widget-create-protocol.ts` coordinates immutable intent, admission, one native CREATE and reconciliation. `widget-runtime-attestation.ts` requires an independently attested ledger and authenticated `users.me` scope; without them it refuses before sending any mutation.
- `withSingleAttemptNotionWrite` provides an AsyncLocalStorage-scoped one-attempt policy for accepted CREATE callbacks. The existing protected package also independently limits all non-GET SDK retries to one attempt.

## Remaining production gate

`getProtectedDashboardWidgetLedger()` intentionally returns `undefined` until a Windows supervisor-owned, immutable-release-pinned trust proof validates the ledger's canonical path, local volume/ACL, owner and account scope, unbroken lease state and previous process exclusion. **Do not substitute `NOTION_WIDGET_LEDGER_PATH` or a caller-provided SQLite path for this attestation.** The old PR #22 Dashboard parity test suite was not transplanted because it predates the protected dispatcher's mandatory idempotency-key gate. The registered `create_view` and `ensure_dashboard_widget` handlers are active via the **incumbent fsynced JSON idempotency ledger** and now journal `dashboard.widget_create` STARTED before the one-attempt provider write, settling only after an attributable native UUID response. Their shared Dashboard+normalized-name target claims fence competing keys across both operations, while allowing different names. The separate SQLite adapter is **source-only, unconnected and not an active production capability**. Its standalone tests are not acceptance evidence for these registered handlers.

No source commit, local unit tests or Copilot advisory establishes cross-process exactly-once at Notion. A safe production integration requires exact runtime attestation, one authoritative admission owner, two-process/native uncertain-create tests and independent Copilot review before deployment. Never reissue an unknown native CREATE.
