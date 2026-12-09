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

A newly created widget returns an ID even when immediate Notion readback
has not yet reflected the change. `verified:true` requires the returned widget
identity, source, type, dashboard membership and requested saved settings to
match. `verified:false` means reconcile the returned ID and saved settings
before any retry; it does not mean creation failed. This server serializes
Dashboard create and ensure requests by Dashboard ID, preventing same-process
check-then-create races. A later ensure for the same name cannot clear a
pending creation using a different matching widget ID; it is held with
`dashboard_widget_verification_pending` until the original ID is visible.
Conflicting settings on the original ID remain a conflict. The
pending-ID guard is still process-local, but the reviewed guarded CREATE
source additionally uses a durable SQLite v2 Dashboard gate across cooperating
local processes, widget names and bot principals. The old live R47b adapter
was disabled and must not be treated as automatically upgraded merely because
source was merged. An unguarded external writer can still race. Never treat
a stable idempotency_key alone as a provider-accepted idempotent CREATE.
Keep a stable idempotency_key where supported; reconcile uncertain outcomes
before retrying and do not run cross-case filter migrations.

The Dashboard layout's `configuration.rows[].widgets` is read-only:
the API accepts placement at widget creation, not arbitrary updates to row
geometry. Retrieve views with `verbose:true` to inspect full rows.
Ordinary `get_view` exposes a small `layout` summary for Dashboard
views and `dashboard_view_id` on widget views. Live Notion subscription
and connection permissions may still reject Dashboard API writes.

## Governed production ledger activation (Windows)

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
