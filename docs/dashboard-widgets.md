# Dashboard widget operations (Notion 2026-03-11 API)

The `create_view` operation can add a widget to an existing Notion Dashboard view.
This extends the database-view path without modifying normal database view behavior.

```json
{
  "view_id": "<dashboard-view-id>",
  "data_source_id": "<specific-data-source-id>",
  "name": "Open engineering work",
  "type": "table",
  "where": { "Status": "In Progress" },
  "placement": { "type": "existing_row", "row_index": 0 }
}
```

Only dashboard widget creations use `view_id` and optional `placement`.
Do not combine `view_id` with `database_id`. Pass a valid source ID
even if the target dashboard is hosted on another database.
New rows can omit `row_index`; existing rows require an existing 0-based index.
The connector checks Dashboard type, row membership metadata and capacity
before writing (maximum 4 widgets per row; 12 total). A Dashboard cannot
be nested as a widget.

## Idempotent reconciliation

Use `ensure_dashboard_widget` for repeated automation, first with `dry_run:true`.
It checks the Dashboard's widget memberships; an exact name + source + view type
+ saved filter (+ saved `sorts` and `configuration` when supplied) returns action `existing`.
Property names and internal/encoded property IDs in filters, sorts, and supported
configuration fields (`property_id`, `date_property_id`, `end_date_property_id`, `map_by`,
`x_axis_property_id`, `y_axis_property_id`, `toggle_column_id`) are normalized against
the source schema before comparing. Ambiguous name/ID aliases in a retrieved
schema produce `dashboard_widget_property_alias_ambiguous` rather than an
order-dependent match. If the name matches but any of the requested settings
differ, it fails closed with `dashboard_widget_conflict` naming the drifted fields.
It never assumes a name match proves the filter or source is correct.
Timestamp sort selectors and directions are compared without discarding them.
If Notion omits a caller-requested timestamp sort from saved readback, the
requested ordering is unverified; a same-name widget is held as a conflict
rather than silently treated as existing or created again.

A newly created widget returns an ID even when immediate Notion readback
has not yet reflected the change. `verified:true` requires the returned widget
identity, source, type, dashboard membership and requested saved settings to
match. `verified:false` means reconcile the returned ID and saved settings
before any retry; it does not mean creation failed. This server serializes
Dashboard create and ensure requests by authorization identity and Dashboard ID,
preventing same-process check-then-create races within that authorization.
The selected client is captured before queue admission; replacement clients
using the same token share the queue, while unrelated authorizations and
different dashboards have independent queues. Idle queues and empty pending-ID
partitions are removed; unresolved pending IDs are retained until reconciled.
A later ensure for the same name cannot clear a
pending creation using a different matching widget ID; it is held with
`dashboard_widget_verification_pending` until the original ID is visible.
Conflicting settings on the original ID remain a conflict. The
pending-ID guard lives in memory, not in a distributed transaction: another
server process, a restart, a different credential accessing the same physical
Dashboard, or an external Notion writer can still race. This does not partition
the server-wide provider rate limiter or coordinate external writers.

**Protected runtime durable-key requirement:** When the approved protected
idempotency ledger is enabled, creating a Dashboard widget through
`create_view` (`view_id` supplied) or `ensure_dashboard_widget` (without
`dry_run:true`) requires a **stable, non-secret `idempotency_key`** at the
single-operation or batch envelope. An unkeyed mutation is refused with
`dashboard_idempotency_key_required` before the SDK is called. Read-only
`dry_run:true` requires no key. For a given intended creation, preserve the
exact same key and payload on every submission, including after restart.
The protected on-disk ledger pre-arms before the downstream write and blocks
the same key after ambiguous transport/process outcomes; it coordinates
only processes using the same protected ledger path on one host. A *different*
key, another credential or an external writer can still race. The ledger is
retention-bounded and does not make Notion operations globally idempotent.
Never rotate the key to bypass a pending/indeterminate receipt. Reconcile
native membership and settings before any independent new mutation.

The Dashboard layout's `configuration.rows[].widgets` is read-only:
the API accepts placement at widget creation, not arbitrary updates to row
geometry. Retrieve views with `verbose:true` to inspect full rows.
Ordinary `get_view` exposes a small `layout` summary for Dashboard
views and `dashboard_view_id` on widget views. Live Notion subscription
and connection permissions may still reject Dashboard API writes.

## Protected dashboard widget ledger: release gates

The SQLite receipt ledger and one-shot widget protocol are repository components,
not an active production write path. A configured JSON request-idempotency
ledger and a healthy read-only MCP session do not attest widget storage.
Do not enable the durable widget boundary using a request field, environment
flag/path, generated receipt, or a test's path verifier.

### Required owner-controller binding

- Bind the approved immutable launcher's exact release, runtime principal, and
  live process generation to the controller's exclusive writer authority.
  The existing JSON journal reservation alone does not grant widget authority.
- Provision the widget SQLite database separately with the expected application
  schema on a fixed local volume under owner-only write permissions. Verify
  canonical path, current runtime-token access, owner-controlled ancestors,
  ordinary file identities, sidecars and native lock ownership. Refuse a missing
  or replaced ledger; a serving process must open it in `open` mode, not
  initialize or rebuild it. No network/share or directory redirection.
- Bind every accepted workspace/principal pair from the exact account used for
  the operation, using an independently pinned allowlist. `users.me` from the
  same live client must match. A caller workspace, alias, or default is not
  proof of provider scope. Never put authorization values or credentials in
  the receipt or user-visible diagnostics.
- The controller must retain and verify exclusion across handoff, drift,
  close, and rollback. Include the dedicated SQLite resource and its durable
  uncertain receipts in backup/restore procedures. A previously prepared or
  started attempt is not authority to replay. Reconciliation of a known
  provider ID is read-only unless the controller independently proves the
  previous owner is gone and grants the separate recovery operation.

The protected adapter is **deny-by-default** and does not initialize, migrate,
truncate, or adopt a database. An arbitrary environment variable, account
label or database path does not enable Dashboard CREATE. Operator-controlled
activation requires a pre-existing SQLite **schema v2** database under the
protected service-owned data directory
`%USERPROFILE%\AppData\Local\SanityCloud\NotionAwkoy\widget-receipts-v2`,
AND a separately operator-provisioned
`C:\ProgramData\SC-NotionAwkoy-WidgetApprovals-v2\dashboard-widget-approval.json`.
The operator directory and approval file must be owned by SYSTEM or
Administrators, have a protected DACL, and grant the verified service SID
**ReadAndExecute only**, with no modify/delete/ACL-edit/ownership rights.
The service-owned data directory is **not** an acceptable approval root.

The approval specifies schema version 2, a unique approval ID, an exact
Notion workspace ID and bot root user ID verified using `users.me`, an
allowlist of at most eight exact Dashboard view IDs, a SHA-256 digest of
the separately verified and SOURCE-PINNED approved service's Windows SID,
and SHA-256 hashes of **all seven** compiled modules on the CREATE path (ledger, guard, adapter,
protocol, identity, view operations and Notion transport). The same client
that authenticates must be used for CREATE and readback. Hash changes, extra
approval fields, changed Dashboard IDs and wrong bot/workspace identities
fail closed. A synthetic fixture must not be reused as production approval.

On every new guarded request, native Windows attestation proves the
effective process SID hashes to the approved, immutable source-pinned SID
digest (not the running process's arbitrary self-selected SID), and checks
that the data directory is on a fixed local NTFS drive; the data directory
and database ACLs permit only that verified service SID and SYSTEM; the
separate operator-owned approval directory and file deny the service
token all write, delete, ownership and ACL-change rights. Denial is verified
using native Win32 `CreateFileW` OPEN_EXISTING access checks for mutating
permissions (no file modification), not only textual ACL entries.
An enabled Administrators token is rejected even with a read-only direct-user
ACE. The fixed `C:\ProgramData` parent is also checked for ownership and
effective delete-child/replace authority; the directory DACL is protected;
and database/configuration paths are not reparse points. Database file identity and SQLite schema are rechecked by the receipt
protocol on every transaction. An approval change requires a controlled
process drain; it must never silently switch live SQLite connections.
No secrets or provider credentials are stored in the approval file.

### Operation and acceptance

Both widget creation entrypoints must use one guarded adapter only after
operation-specific request validation and policy checks. Supply the resolved
immutable create intent and verifier for exact widget ID, parent membership,
workspace/data source, type and configuration. An uncertain send or a stale
authorization must not fall back to the existing legacy write route.
Read-only actions, including widget listing and dry-run, need no create
admission. Do not claim native success from local ledger tests.

Exercise the exact launcher in a disposable scope before production. Require:
correct owner and credential succeed, wrong principal or path refuse before
provider mutation, same-key and different-key concurrent requests create at
most one object, lost responses remain held across restart, and rollback
preserves pre-existing uncertain receipts. Verify the external native object
and ledger independently before considering the feature live.

## Operator-controlled second admission barrier (fork PR #36 integration)

A protected `ensure_dashboard_widget` or Dashboard-targeted `create_view`
must pass **both** the incumbent fsynced JSON idempotency journal and the
operator-owned SQLite v2 receipt gate. Neither layer substitutes for the other.
The JSON journal preserves per-request and phase checkpoints and prevents
unknown-outcome replay. The separate SQLite guard requires a pre-existing
schema-v2 database, a Windows ACL-protected operator approval, immutable
compiled-module hashes, and an authenticated workspace/bot and exact Dashboard
allowlist. The service must not create, migrate, reset or adopt either ledger
implicitly. No environment flag or request key supplies operator authority.

The guarded callback starts the original JSON `dashboard.widget_create`
phase **only after** the operator-controlled gate admits the intended CREATE.
Native provider identity, Dashboard membership and filter/configuration must
be verified; uncertain outcomes remain held across restarts and all
credentials. Legacy JSON keys remain stable and never rotate to evade a hold.

Production activation is separately gated on immutable affected-service
release, effective service SID/ACL proof, operator-held approval and compatible
module hashes, account/workspace readback, exclusive writer ownership,
historical unknown-outcome reconciliation, rollback and one native QA widget
create plus same-key dedup and authoritative view readback. A successful
source merge or test run does not authorize a Portal restart or provider write.

**Mandatory separate release gates:** an authorized launcher pins the exact
immutable code/approval/database file identities and checks recovery history;
the service's effective token and selected profile match the approved bot;
the legacy JSON ledger and all unknown outcomes are reconciled without
blind replay; only one approved writer family may issue CREATE for an
allowlisted Dashboard; the Notion API accepts a real test widget and native
readback confirms its parent/layout/settings; transport-level lost responses
produce no second provider CREATE; and rollback preserves the ledger and
provider-created widget. Verify native Windows ACCESS DENIED when the
non-elevated service attempts to overwrite, rename, replace, delete, or
repermission the operator approval; source-code hashes must be pinned in
that separate read-only approval before launch. This adapter alone is
**not** permission to deploy,
restart, initialize a live ledger, or issue provider CREATE. It cannot prevent
an uncooperative external Notion writer or a hostile process running as the
same approved Windows account.
