# Protected Dashboard mutation service — native entry implemented / NOT ENABLED

The SCM-only Windows executable and `build/protected-mutation-service/native-entry.js`
are implemented in source and covered by disposable native fixtures.
The gateway-side `NotionAwkoyGatewayClient` native helper and fixed-path
`native-gateway-transport.ts` are also source-implemented. The helper accepts
no caller-selected pipe, SID, endpoint or credential, requires an assembly-pinned
`approved-native-gateway-v1.json` operator receipt, and verifies the **actual**
gateway Windows service token against the distinct approved service SID before
the native pipe call. An unprovisioned or interactive gateway remains unbound.
Production still requires two separately authorized SCM identities (gateway
and worker), both operator-pinned bootstrap receipts, immutable client
artifacts, a dedicated Notion integration, frozen journal, exclusive mutation
authority, and native per-request attribution. Neither service is installed.

**Gateway artifact custody:** The only accepted helper package is a
framework-dependent **single-file** `NotionAwkoyGatewayClient.exe` with no
adjacent application DLL, deps.json or runtimeconfig.json. The fixed
`approved-native-gateway-artifacts-v1.json` (operator-owned and protected
independently of the gateway service) must bind:
`schema=notionawkoy-gateway-artifacts-v1`,
`approval_model=exact_binary_only`, `source_sha`, `gateway_sid`,
`worker_sid`, `gateway_receipt_sha256`, `client_sha256` and
`package_kind=framework-dependent-single-file`. **The independently approved,
complete executable SHA-256 and protected receipt hash, not an embedded Git
label, are the activation authority.** `source_sha` is descriptive
operator-asserted provenance: agreeing with embedded metadata alone does not
prove which Git source was compiled. Verify source ancestry/build provenance
separately from the operator's exact-binary authorization. The runtime rehashes
the executable and receipt before binding, before each send, and after the child
exits before accepting a result. A changed artifact returns unavailable or
unknown, not a fabricated settled result.

Operator preflight must separately verify the owner, DACL and ancestor
DELETE_CHILD/replace rights for the receipt, manifest, executable and full
ProgramData directory chain. Neither the interactive R47b user nor the gateway
service may modify them or write replacement files. A matching JSON string or
SHA-256 value from a gateway-writable directory is NOT operator approval.
`scripts/package-native-gateway-candidate.ps1` produces a source-only,
single-executable QA candidate without embedding authorization or installing
anything. Exact operator-pinned release packaging and native service-token
readback remain HOLD until independently approved; no role can authorize itself.
The Node entry reads the fixed approved worker receipt,
checks credential and history receipts, and opens only preexisting stores.
Missing authorization fails closed and never invokes Notion writes. The live
R47b gateway credential must be independently denied protected resource writes
before the worker is enabled; source tests are not production acceptance.

## Required Windows host and custody

* Separate SCM virtual account NT SERVICE\\NotionAwkoyDashboardMutation, its
  resolved S-1-5-80 service SID, restricted service privileges, no interactive
  logon, no inherited gateway credential environment. Verify the actual
  process token user SID and enabled service SID against operator-approved
  values, not a username, PID, command line, or process-supplied string.
* Operator-owned immutable executable, runtime dependencies, policy and
  service configuration; gateway cannot write/replace the files or ancestors,
  change SCM configuration, read the dedicated credential, or modify the
  protected ledger/sidecars/parents. Verify local fixed volume, reparse-point
  exclusion, effective ACL/owner/delete-child rights, and service token.
  Admin/SYSTEM remains an explicit trusted operator boundary.
* Native CreateNamedPipeW with an explicit security descriptor; grant the
  service SID exclusive creation, exact approved gateway service SID only
  the required read/write data and synchronization rights (not generic write
  or FILE_CREATE_PIPE_INSTANCE); reject remote clients on every instance via
  PIPE_REJECT_REMOTE_CLIENTS, reserve first instance with
  FILE_FLAG_FIRST_PIPE_INSTANCE, fail closed on collisions. No TCP fallback.
* Frame: one bounded 32-bit LE length (1..8192 bytes) and exact compact UTF-8
  JSON per authenticated connection, no extra bytes; bounded read deadline
  and concurrency. Verify peer with ImpersonateNamedPipeClient after reading
  that message, OpenThreadToken and TokenUser (exact approved gateway virtual
  account SID); reject missing/invalid/anonymous token and remote connection.
  Always RevertToSelf before accessing policy, ledger or provider; on revert
  failure terminate without mutation. Native host supplies peer metadata to
  handleFrame; NEVER derive it from the JSON. Authentication, framing and
  service bootstrap are mandatory missing native work, not implemented by
  Node net.createServer. Do not accept a gateway-generated attestation.
* Gateway must independently authenticate the service endpoint (server token
  or protected authenticated handshake) and correlate responses; disconnect,
  timeout, or unavailable service is HOLD, never a local write fallback.

## Provider authorization and ledger gates

The service must receive its own dedicated Notion integration credential via
operator-provisioned, service-SID-protected storage. It must be scoped to the
approved workspace, bot, dashboard and data source. Gateway credentials must
be provider-denied INSERT/UPDATE for the protected resources (including every
alternate credential/route it can reach). Notion create-view requires both
insert and update capabilities; a general writer connected to the same
resources cannot enforce this isolation. If other gateway features require
equivalent write authority on those resources, they too must move behind a
protected service policy, or enablement remains HOLD. Do not rotate, read or
reuse any existing credential in this lane.

Before enablement: prove identity using users.me on the actual service client;
prove the gateway cannot create the same widget directly; native fake-provider
and disposable authorized provider acceptance are separate gates. Lane B must
safely preserve predecessor receipt scope when the dedicated integration
changes bot identity; old unresolved sends must remain blocked. Open only the
approved existing schema-v2 database after migration; no production bootstrap,
reset or competing writer. Unknown send stays HOLD; no exactly-once claim.

## V1 wire agreement (proposed; manager must reconcile Lane C)

Fields version=1, operation=dashboard.widget_create, payload, idempotency_key,
correlation_id. Payload contains only view_id, data_source_id, name, type=table.
The service independently validates the entire frame and checks target, exact
approved intent fingerprint, peer SID and authenticated provider identity.
The idempotency key is the existing fingerprintWidgetIntent SHA-256 of the
canonical payload (dashless lowercase IDs); correlation_id is a non-nil UUID,
not an authority or replay grant. No user-supplied principal/token/ACK/callback.
Unknown fields, duplicate keys, malformed UTF-8, wrong version, oversize
frames and unsupported fields are rejected before provider access. Result
carries the validated canonical correlation ID; a known receipt is never
replayed just because a new correlation ID is presented.

V1 is intentionally limited to minimal table widgets. Advanced configurations,
placement, sorts, filters and additional operations remain HOLD pending reuse
of the shared canonical view verification/schema code and exact policy review.
The SDK adapter performs actual CREATE/retrieve on its own isolated Client,
with retry:false and redirect rejection. No native pipe or live provider test
has been performed. The fake IPC peer is only an in-process test fixture.

Sources: pinned repository package-lock and installed @notionhq/client 5.32.0
Client.d.ts/Client.js; Context7 lookup returned unrelated libraries, so used
version-matched installed SDK and official documentation:
https://developers.notion.com/reference/create-view
https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-createnamedpipea
https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights
https://learn.microsoft.com/en-us/windows/win32/api/namedpipeapi/nf-namedpipeapi-impersonatenamedpipeclient

## Direct integration checkpoint 2026-12-10 (supersedes source-only transport status above)

The narrow gateway envelope now maps `create_view` / `ensure_dashboard_widget`
for a minimal table widget to the existing durable intent protocol. The caller
key must equal the canonical intent SHA-256; arbitrary caller keys need a
separately reviewed durable mapping. Advanced configuration, batch and other
composite operations remain refused; no dropped fields or local provider fallback.
A verified reply binds operation, key, correlation, target, source, name, type
and provider ID. The fingerprint witness is the ledger's actual identity,
not a fabricated receipt UUID. Existing verified receipts conservatively HOLD;
full `ensure` existing-object semantics still require native readback.

Native component source: `native/protected-mutation-pipe/`. It implements
exclusive named-pipe creation, a protected explicit DACL, remote-client
rejection, actual token identity at identification level and fail-fast revert,
server process/token verification before sending, bounded request/reply frames,
private inherited stdio to the child, and SCM-only lifecycle dispatch. The
runtime checks distinct service-shaped account SIDs; the proposed SCM name
`NotionAwkoyDashboardMutation` is NOT an installed or approved release identity.
The test fixture runs on the current Windows user with a disposable pipe and
explicit synthetic SID adaptation for the fake-provider child. It independently
records exactly one fake provider invocation across an original request and a
repeat. It is not a cross-account, live Notion, or installed SCM acceptance test.

Production bootstrap remains intentionally unbound. It must validate the exact
operator-pinned executable/runtime/module hashes, protected path/ACL and SCM
configuration, enabled service token, dedicated provider credential and target
permissions, historical receipt migration, and the authenticated gateway binding.
The current gateway runs under the interactive user, not the proposed distinct
virtual service identity. No generic environment-selected transport, credential
or production ledger initialization is authorized. No automatic fallback or replay.
The .NET project restore failed on this host; direct Roslyn compilation with the
installed .NET 9 reference assemblies and native fixture passed, which does not
substitute for a reproducible protected release build. Full historical operation
regressions remain a release blocker; do not weaken legacy assertions to enable
this partial implementation.
## Caller-key compatibility checkpoint

An optional, separately provisioned `CallerKeyBindings` store binds the original
caller key (persisted as a domain-separated hash), authenticated workspace/bot,
operation and canonical widget intent before the service can admit CREATE.
Conflicting operation or intent reuse is refused. The schema-v2 mutation ledger
is unchanged and remains responsible for single-attempt CREATE and ambiguity.
Both databases must be independently pinned and protected; a missing store is
never initialized at runtime. Without the explicitly supplied binding store,
only the original canonical-fingerprint keys are accepted. The worker verifies
identity and policy before binding, and the gateway checks the correlated
canonical fingerprint and binding witness from the authenticated service.

The new store is not provisioned in production. Historical JSON keys are salted
under a different digest contract and cannot be silently converted or discarded;
operator-reviewed migration and preservation of the original fences remain
mandatory. A crash between binding and receipt admission cannot grant a second
CREATE, but backup/restore and rollback of either store must be coordinated.
Advanced, composite and batch operations are still unsupported, the production
transport remains unbound, and the SCM project remains a library. No local
provider fallback or weakening of old regression assertions is permitted.
## Worker-owned legacy widget checkpoint

The authenticated worker now accepts bounded resolved single-widget intents
including raw filters, sorts, quick filters, configuration and placement. Pure
property-alias/settings comparison helpers were recovered from PR39 parent
88ce735, not its gateway mutation handlers. Before granting CALL_STARTED, the
existing durable per-Dashboard reservation protects a read-only layout check:
strict native membership, 12-widget/four-per-row capacity, placement bounds,
normalized same-name conflicts, and source schema availability. A failed or
late read leaves a PREPARED fence; no CREATE permit or automatic retry. This
conservative refusal still requires operator reconciliation before a new write.

Typed `where` has a distinct raw request fingerprint. Only a verified worker
identity and approved target may retrieve the source schema; compileWhere
uses the declared properties. The resolved CREATE fingerprint must be explicitly
approved, and the caller key binds to the resolved intent in the separate
store. Recompile under the durable reservation; changed resolution refuses
admission. Gateway validates raw fingerprint, resolved body fingerprint and
non-filter target fields against the authenticated worker witness. No gateway
schema inference or provider CREATE fallback. Typed requests require the
caller-key store, and the binding defines semantic resolved identity, not a
permanent ledger of every equivalent raw filter spelling.

Verification compares native provider UUID, target/source, name/type, unique
membership, requested row placement, filters/sorts/quick filters and requested
configuration using the authenticated source schema. Existing VERIFIED receipts
may be returned as existing only through a fresh read-only provider check in
ensure_dashboard_widget. No automatic adoption of an unreceipted native widget,
no replay of PROVIDER_ACK/AMBIGUOUS and no automatic fence release. The actual
provider adapter disables SDK retries and limits native routes to identity,
view and data-source reads and view CREATE. The legacy composite operations
(apply_dashboard_manifest, reconcile_dashboard, render_visual_component), batch
writes, dual JSON phase migration, production service activation, provider
credential isolation and full acceptance remain HOLD. No live writes tested.
## Worker-owned composite visual checkpoint

An optional, service-owned CompositeMutationReceipts journal is explicitly
provisioned separately; the existing widget schema and caller-key store are
unchanged. Exact schema, local path, file identity, scope, FULL synchronous
transactions and ordered plan descriptors are checked. Workspace-wide unresolved
composite jobs fence all other composite keys; completed request fingerprints and
keys cannot replay. The journal persists PREPARED -> CALL_STARTED -> PROVIDER_ACK
-> verified phase progression, including provider IDs and the ordered phase plan.
A failed or late read-only preflight cannot grant a send permit; failed send or
verification preserves the unresolved fence. No automatic release or resume.

The optional gateway frame handler supports registered visual rendering,
single-part HTML upload/create/send/append, native Dashboard tab-container
publication and native Dashboard widget-view creation from explicitly
approved manifests, plus operator-pinned existing embed updates. Each action
is an ordered worker-owned composite phase with exact native readback.
Requires independently pinned exact request fingerprints, service identity,
page target, explicit HTML publication policy and primitive operation grants.
Worker uses registered renderer validation, not caller-provided executable HTML;
exact rendered SHA-256 and target/caption identity bind the phase descriptors.
Complete bounded top-level inventory and duplicate component checks precede
admission, with a fresh bounded read-only check before each embed write. SDK
retries and redirect following disabled. No arbitrary URL/path/file inputs.

Upload identity and pending/uploaded status are independently read back. This
is not proof of remote byte content. Append/update requires exact acknowledged
block/upload identity and native parent, caption and upload readback; signed URL
alone cannot establish this, so actual Notion embeds may remain PROVIDER_ACK/HOLD.
Do not infer an upload ID from a filename, caption or signed URL. No live provider
mutation was performed. Tests use actual SDK with fake HTTPS responses and real
SQLite, including child exit after CALL_STARTED and late-preflight denial.

The composite handler remains opt-in and unbound in production. Native tabs
require exact bounded nested label/markdown readback. Dashboard widget views
require explicit create_view primitive permission, a validated native Dashboard
and source, no same-name conflict, and child/parent membership readback; a
provider ACK without verification remains a durable HOLD. Linked-database view mode, other templates, batch and worker dry-run writes
remain unsupported; existing read-only dry runs remain gateway operations.
Navigation is an explicit native toggle containing bounded linked list items;
the worker verifies its ownership marker, native parent/type and every child
label/link. Unknown append or mismatched readback holds the composite receipt. Existing reconciliation does not implement unchanged
component detection or automatic adoption. Multipart and general file uploads
are not implemented by this path. The separate composite journal does NOT yet
fence single-widget/ordinary writes or bind their caller keys across stores;
production bootstrap must coordinate all admission gates and reconcile incumbent
JSON phase/key migration before activation. Full legacy parity, historical
migration, signed-URL-safe recovery, production SCM executable and credential
isolation, reproducible .NET build, Copilot and native acceptance remain HOLD.
## Unified admission checkpoint

A source-only UnifiedMutationAdmission store now serializes cooperating widget
and composite worker handlers through a durable workspace-wide ACTIVE fence.
It binds one caller-key digest, authenticated principal, operation, intent
fingerprint and unique lease token; the same key cannot be reused across
operation types. The gate pins exact widget/caller/composite database file
identities and the frozen incumbent journal path/identity/hash/count. Existing
unresolved widget/composite receipts and prior caller keys are checked before
admission. Legacy keys are checked with the original salted HMAC, without
rewriting the incumbent file or assuming completeness of the current snapshot.
Pending/indeterminate entries, unsettled phases, target claims and incomplete
write evidence block all new admissions. Complete/quiesced history (including
pruned entries) requires independent trusted operator evidence. Missing, changed,
replaced or unavailable storage fails closed. No automatic ACTIVE release.

Both authenticated handlers acquire the same gate before subordinate admission,
check the active lease immediately before provider sends, and settle only after
independent durable subordinate receipt readback. The production-only frame
constructor requires both handlers to share the exact same gate object. Existing
unbound constructors remain source/test fixtures, not production entrypoints.
The global fence intentionally trades throughput and automatic retry/reconciliation
for safety, even for definitively unsent PREPARED cases. A crash between stores
leaves ACTIVE rather than permitting a second send. Tests cover actual child exit,
independent connections, historical HMAC keys, drift and cross-operation fencing.

Production still needs exactly one operator-pinned gate database and a separately
protected SCM executable, file/credential custody, proof that no uncoordinated
worker or ordinary gateway route can mutate the same targets, and reconciliation
of the incumbent unresolved/pruned history. This is not an atomic distributed
transaction across databases; the persistent outer fence is conservative and
must not be deleted, reset, restored independently or bypassed. The historical
journal is not proven complete or quiesced, and production stores are not created.
Full legacy compatibility, release build, Copilot and native acceptance remain
HOLD. No live provider mutation was tested.
## Post-review P0 repair checkpoint (2026-12-10, unreleased)

At the current *source-only* checkpoint the permissive gateway frame
constructor is no longer exported from the production module. The production
stdio worker checks a nonforgeable runtime WeakSet marker issued exclusively
by createUnifiedGatewayFrameHandler. The strict constructor also checks
source-factory handler provenance, same live UnifiedMutationAdmission identity,
and immutable handler bindings. The historical unbound wire/stdio adapters live
in test-only fixtures excluded from tsconfig and the published build; the native
C# pipe fixture now constructs a synthetic full unified gate and calls the
production strict frame and stdio path. No environment/test flag can bypass the
production runtime attestation. This does not yet establish separate-account
production credential custody or exclusive provider-token permissions.

The new unified_jobs schema is **version 2 only for newly initialized
unreleased stores**: owner, monotonically fenced epoch, unique token and a
QUARANTINED recovery state. No online upgrade of an incumbent ledger is
permitted or performed. The process-local owner is generated on open, not
selected by an IPC caller; every send and settlement checks owner+epoch+token.
The child widget CREATE owner is the identical unified owner. A recovery host
must supply an independently trustworthy old-executor-exclusion callback;
without it, recovery fails closed. Recovery rotates the owner, epoch and token
into QUARANTINED, never sends again, and only settles with independently
VERIFIED matching child receipt evidence. Old tokens and process instances
cannot authorize a send or settlement after rotation. The current test host
simulates the OS exclusion predicate; the production native SCM attestation
and child composite execution-generation linkage remain unproven. Do not treat
this as authority to start a new provider mutation or assume an old worker has
stopped. Existing protected JSON unknowns and legacy compatibility failures
remain hard release gates.
## Composite child generation binding checkpoint

The service-owned composite journal now binds new worker-submitted phase plans
to the exact unified owner, epoch, token, caller key digest, scope, operation
and fingerprint. This parent witness is persisted under the plan digest and
validated before each child PREPARED/CALL_STARTED/ACK/VERIFIED/AMBIGUOUS
transition. A store already bound to the unified gate refuses child admission
without that parent. Across reopened stores, the stale old parent cannot
advance a child lease after a simulated unified recovery rotation. The parent
key digest is independently verified against the submitted caller key.
Unbound legacy composite fixtures continue to exercise the old no-production
authority contract without weakening their assertions.

This is NOT a cross-database atomic transaction. A stale process may race a
unified epoch rotation between separate store locks unless actual native
process-tree/credential exclusion and a single authorized production bootstrap
are independently demonstrated. The recovery callback presently accepts an
external boolean witness; no native SCM process exclusion implementation or
PID-reuse-resistant proof was deployed. Production remains HOLD pending these
controls, historical native evidence, full compatibility, independent review,
and runtime acceptance.
## Child transition lock-order repair checkpoint

Worker-owned composite child admission and every child state transition now
acquire `UnifiedMutationAdmission.withActiveLease()` synchronously and hold
the parent SQLite `BEGIN IMMEDIATE` lock until the child database transaction
commits. Recovery also needs `BEGIN IMMEDIATE` on that identical parent store.
This enforces unified->child lock ordering and prevents a recovery epoch change
*between* a successful parent check and the durable child commit. Synchronous
callbacks returning a Promise are rejected with an unusable gate; no provider
I/O is authorized inside these synchronous critical sections. Focused tests
simulate a competing recovery under the exclusive parent lock and confirm it
cannot rotate the generation before the child lock is released.

This does **not** grant a protected provider send permit across an asynchronous
network call. Recovery after a worker crash still requires a native, non-PID-
reusable attestation that the old process and every descendant with provider
transport capability can no longer send. The current externally supplied
boolean exclusion callback is not that proof. A STARTED child phase can remain
unresolved after a crash, and its provider outcome cannot be inferred. The
legacy JSON journal remains unquiesced, with historical unknown effects.
Do not deploy, restart, merge, relax tests, synthesize a native witness or
resume/replay an indeterminate provider operation on the strength of these
source-only transaction tests.
## Suspended native worker custody checkpoint

A new native source-only implementation uses CreateProcessW with
CREATE_SUSPENDED + EXTENDED_STARTUPINFO_PRESENT. A strict three-handle
PROC_THREAD_ATTRIBUTE_HANDLE_LIST passes only child stdin/stdout/stderr.
The host creates a Job Object with KILL_ON_JOB_CLOSE, assigns the exact
suspended process kernel handle and verifies membership before ResumeThread.
No time-of-check launch window exists between Process.Start and job assignment.
The child receives only the SystemRoot environment variable, not inherited
provider credentials, NODE_OPTIONS or proxy settings. The already-existing
stdio channel now uses this fail-closed suspended-launch implementation.

On unknown response, cancellation or unexpected transport failure, the
channel becomes permanently unusable and attempts to terminate its exact job;
it never resubmits. Disposal waits for the exact kernel process and queries the
still-open job handle until ActiveProcesses is zero before publishing a
VerifiedTreeDrained local fact. Parent process IDs are never used as exclusion
proof. The native QA fixture exercises a real strict handler with one fake
provider call across a retry, and a second dedicated suite tests job assignment,
restricted stdout transport, a concurrently live descendant, forced tree drain,
post-disposal denial and uncertain-response cancellation. The native fixture
must not be mistaken for a live Notion/provider acceptance witness.

The source does not create an SCM executable, service identity, protected
credential store, operator-signed immutable release, or gateway SID binding.
The native Job Object proof applies to processes launched by THIS custody
instance only; it does not prove exclusion of any older unowned host or worker.
Historical unknowns remain in the incumbent JSON journal. No recovery callback
may be enabled from a process PID, timeout, simulated fixture result or a
job handle not demonstrably associated with that exact old execution owner.
The full legacy compatibility regression and comprehensive Copilot review
remain mandatory. No production service was restarted, installed or activated.
## Worker-owned Dashboard existing-widget reconciliation

`ensure_dashboard_widget` can now reuse a native Dashboard member even when
there was no earlier matching SQLite receipt. Only the separately bound
provider can make that observation: it fetches the parent layout and all
member views, requires unique exact name/source/type/placement/settings,
resolves source property aliases, and performs a second independent readback
before acknowledging the candidate. Drift, ambiguity or missing provider
readback is HOLD, not evidence of an absent widget.

`DashboardWidgetReceipts.confirmExisting` atomically moves the matching
PREPARED widget reservation and PREPARED Dashboard-wide gate to VERIFIED
with the exact observed UUID, without marking a provider CREATE as sent.
The unified mutation admission then settles that exact child receipt.
`create_view` remains create-only and refuses the same-name native member;
it cannot silently adopt an existing object. No retry, provider SDK fallback,
or gateway-local mutation path has been added. Full worker-owned historical
Dashboard/manifest/visual parity and deployment gates remain unresolved.
## Worker-owned Dashboard banner callout publication

`apply_dashboard_manifest` supports an explicit banner-only manifest or an
approved banner followed by rendered HTML visuals. The banner is a native
Notion callout, not an arbitrary HTML embed. The worker validates and binds
the exact Dashboard ID, text and Notion color; unsupported operations,
including linked-database native views, are refused before admission rather
than silently dropped. The banner carries an exact bounded
`[nn:dashboard=...;banner]` ownership marker and is refused if an existing
page member already has that marker, including after a different caller key.

The worker checks the entire parent page before plan admission and again
before the banner send. It commits `callout_append` as a distinct durable
composite phase, obtains the exact returned block UUID, and rereads that block
and its native parent/type/text/color before verifying. An unknown provider
response or different native readback leaves the phase unresolved and prevents
all later visual uploads. Tests cover banner-only success, mixed banner+HTML
order, duplicate marker, ambiguous append and readback drift. No direct
Gateway mutation path or implicit recovery was introduced. The affected
production service and full historical operation-contract parity and release
gates remain separate. The worker now includes native tabs and Dashboard-widget
view creation; actual Notion API acceptance and credential/SCM bootstrap are
still outstanding.
Banner compatibility contract: The worker sends `Notion-Version: 2026-03-11`
through the installed @notionhq/client 5.32.0 transport. When the manifest
omits callout color, the expected native readback is explicitly `default`,
not any arbitrary returned color. Every explicit supported foreground and
background color must match the saved native color exactly. A missing,
non-string or drifted native color leaves the effect unresolved. Banner text
containing CR/LF/tab/control characters is rejected rather than normalized.
For consumers, completed actions use a discriminated `type` union:
`banner_callout` has `step,id,action,block_id`; `html_visual` has
`component_id,action,file_upload_id,block_id,metadata,byte_size`. Explicit
Notion-Version 2026-03-11 and all allowed color variants are fixture-tested.
## PR39 worker-owned legacy compatibility (2026-12-10)

The widget and unified parent journals now use schema v3 on explicit offline initialization. No online migration, incumbent JSON rewrite or live R47b alteration is performed. Existing v2 stores are not silently accepted. A proven pre-send refusal or exact authenticated, documented provider rejection can durably settle NO_WRITE; its original key remains consumed and correction requires explicit new admission. Unknown provider responses remain fenced. Known acknowledged effects reconcile read-only using the exact original authenticated scope, operation, caller key, intent fingerprint, persisted provider ID and native membership/settings. The parent persists ACK before terminal verification.

Composite progress is reported from the bound worker-owned journal, including verified, indeterminate and not-attempted phases. Standalone visual exact-key deduplication requires matching verified parent and child receipts, exact native embed membership, original upload ID and metadata, deterministic rerender at the native recorded generation timestamp, and the persisted full plan digest. No SEND is replayed. Current drift is not reported as a verified existing effect. The historical JSON receipt store remains frozen and is not a substitute for worker receipt lookup. Unsupported linked-database mode remains refused before any mutation; workspace-wide unresolved mutation admission remains authoritative. Separate test-only authenticated HTTP fixtures exercise real SQLite journals and the strict worker frame, not direct SDK write mocks.

The installed Notion SDK is pinned to 5.32.0; the definitive error classification was checked against its installed error types and official status/retry documentation (https://developers.notion.com/reference/status-codes and https://developers.notion.com/reference/request-limits, Context7 Notion API reference). Ambiguous status/body mismatches and foreign errors are not definitive rejections. Production bootstrap, live credential custody, historical unknown reconciliation and independent exact-head review remain release gates.


## Read-only operator release diagnostics (PR39)

Run scripts/inspect-pr39-native-release.ps1 with the exact -RepoPath and
-ExpectedHead SHA; supply -GatewayServiceName only after its approved SCM
service name is established. It reports actual service/virtual-account SID-type
metadata and fixed artifact existence without reading secrets or changing SCM.
-RequireScmArtifactsPresent returns exit code 42 if the two service identities
or required files are missing. **Even a zero exit code is NOT release approval.**
The report always states deploymentAuthorized=false: only separate operator
approval, real native token/ACL checks, historical mutation fencing and live
provider acceptance can authorize protected activation. A source-only candidate
must never be installed or used to create approval receipts.

## BWS-only dedicated worker credential (owner approved, source candidate)

The native SCM worker optionally accepts an operator-pinned `WorkerPolicy.bwsCredential`
instead of `credentialFile`, never both. The pinned BWS CLI executable and
`scripts/resolve-native-worker-bws.ps1` must match the exact approved SHA256
values. The worker subprocess does not inherit a Notion or BWS token; only
its separately protected Windows service identity can read the machine-token
DPAPI ciphertext from the protected root. The resolver decrypts machine-scoped
DPAPI in memory, verifies the machine account sees exactly one **dedicated**
BWS project (not `SanityCloud Runtime Secrets`), and fetches one pinned
secret ID/key. Node checks the resulting Notion token's operator-pinned SHA256
and verifies the live provider workspace/principal identity before readiness.

Use the existing BWS infrastructure, **not** the broad existing machine
account or its access to 63 secrets. The Bitwarden admin/operator must create
a distinct read-only worker machine account, restricted project, and token;
`bws` CLI 2.1.0 does not issue a machine account or access token.
`scripts/enroll-native-worker-bws.ps1` is deliberately interactive and
fail-closed: it requires both approved distinct SCM services and an existing
locked-down root. It never runs implicitly at startup, overwrites an existing
token, or uses credentials from the `harmo` context. An operator must confirm
gateway/R47b ACL denial, worker-only read access, project/secret permission
scope, and independent artifact hashes before enrolling and cutting over.
Unprovisioned resources and indeterminate historical provider sends remain
HOLD. BWS source acceptance does not authorize PR39 merge or deployment.

**Copilot exact-head repair (source-only):** Native SCM pins the BWS
executable, resolver script and separately SHA256-approved DPAPI ciphertext as
nonreplaceable open file handles before launching the Node child. All three
must be under the dedicated `C:\ProgramData\SC-NotionAwkoy-Protected-v2`
root; the operator must separately prove that ancestor DACLs forbid replacement.
Node now obtains and verifies its real Windows TokenUser SID against the worker
SID in the independently pinned operator receipt, rejecting an interactive
launch even with matching Node binary, cwd and argv. The enrollment script
verifies explicit root owner, protected DACL, and a read-only worker ACE,
rejecting worker FullControl/WRITE_DAC/delete; newly created ciphertext receives
an explicit protected DACL with readback. These source checks are not substitutes
for operator-run effective-denial tests using actual gateway/R47b/service tokens,
independent package/source digest attestation, or native Notion acceptance.
The new BWS project `7dcb93cd-344f-4678-a69a-b51d0044b8ef` is currently
empty and cannot authorize a worker without a distinct Bitwarden machine
account and genuinely worker-scoped Notion integration credential.
