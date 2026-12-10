import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DashboardWidgetReceipts } from "./dashboard-widget-receipts.js";

// Source-level guarded activation contract. This package does not initialize
// or migrate any production SQLite file. A profile label, arbitrary path, or
// env boolean alone never authorizes a Dashboard CREATE.
const DIR_PARTS = ["AppData", "Local", "SanityCloud", "NotionAwkoy", "widget-receipts-v2"];
// This location is provisioned separately by an elevated operator. A runtime
// service SID has READ access only, never CREATE/WRITE/DELETE/WRITE_DAC.
const OPERATOR_APPROVAL_DIR = "C:\\ProgramData\\SC-NotionAwkoy-WidgetApprovals-v2";
const APPROVAL_NAME = "dashboard-widget-approval.json";
const DATABASE_NAME = "dashboard-widget-receipts.sqlite";
const HEX64 = /^[0-9a-f]{64}$/;
// Independently pinned from the approved live service's Windows token SID,
// not the current process or mutable local approval. Its digest avoids
// publishing the raw machine/account SID in this fork's source.
const EXPECTED_SERVICE_SID_SHA256 = "500fc917a1a4ab8da4cbc487a0da50c1c37cfa3b445705debdb50bf89653bdf9";
const MODULES = [
  "coordination/dashboard-widget-receipts.js",
  "coordination/widget-runtime-attestation.js",
  "coordination/protected-widget-ledger.js",
  "coordination/widget-create-protocol.js",
  "coordination/widget-identity.js",
  "operations/views.js",
  "services/notion.js",
] as const;
const UUID = /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const canonical = (value: string) => value.replace(/-/g, "").toLowerCase();
// Match the widget-identity layer: the nil UUID is not a valid live
// operator approval, workspace, principal, or Dashboard target.
const nonNilUuid = (value: unknown): value is string =>
  typeof value === "string" && UUID.test(value) && !/^0{32}$/.test(canonical(value));

type Approval = Readonly<{
  schema_version: 2; approval_id: string; workspace_id: string;
  principal_id: string; windows_service_sid_sha256: string;
  allowed_dashboard_view_ids: string[];
  approved_modules: Record<(typeof MODULES)[number], string>;
}>;

function protectedFile(file: string): boolean {
  try {
    const s = lstatSync(file);
    return s.isFile() && !s.isSymbolicLink() && s.nlink === 1 &&
      path.normalize(realpathSync.native(file)).toLowerCase() === path.normalize(file).toLowerCase();
  } catch { return false; }
}

export function parseApprovedWidgetPolicy(raw: Buffer): Approval | undefined {
  if (raw.length === 0 || raw.length > 8192) return undefined;
  let a: Record<string, unknown>;
  try { a = JSON.parse(raw.toString("utf8")) as Record<string, unknown>; }
  catch { return undefined; }
  if (!a || typeof a !== "object" || Array.isArray(a) ||
      Object.keys(a).sort().join(",") !== [
        "allowed_dashboard_view_ids", "approval_id", "approved_modules",
        "principal_id", "schema_version", "windows_service_sid_sha256", "workspace_id",
      ].sort().join(",") || a.schema_version !== 2 ||
      a.windows_service_sid_sha256 !== EXPECTED_SERVICE_SID_SHA256 ||
      !nonNilUuid(a.approval_id) ||
      !nonNilUuid(a.workspace_id) ||
      !nonNilUuid(a.principal_id) ||
      !a.approved_modules || typeof a.approved_modules !== "object" ||
      Array.isArray(a.approved_modules) ||
      Object.keys(a.approved_modules).sort().join(",") !== [...MODULES].sort().join(",") ||
      !MODULES.every(name => typeof (a.approved_modules as Record<string, unknown>)[name] === "string" &&
        HEX64.test((a.approved_modules as Record<string, string>)[name])) ||
      !Array.isArray(a.allowed_dashboard_view_ids) ||
      a.allowed_dashboard_view_ids.length === 0 || a.allowed_dashboard_view_ids.length > 8 ||
      !a.allowed_dashboard_view_ids.every(nonNilUuid) ||
      new Set(a.allowed_dashboard_view_ids.map(v => canonical(v as string))).size !==
        a.allowed_dashboard_view_ids.length) return undefined;
  return a as Approval;
}

// Use a fixed pwsh binary and programmatic arguments. No token values, path
// templates or requests are ever interpolated into PowerShell source.
const WINDOWS_ATTEST = String.raw`$ErrorActionPreference='Stop'
$dir=$env:SC_WIDGET_DIR; $approval=$env:SC_WIDGET_APPROVAL; $db=$env:SC_WIDGET_DB
$operatorDir=$env:SC_OPERATOR_DIR
if(-not (Test-Path -LiteralPath $dir -PathType Container) -or
    -not (Test-Path -LiteralPath $operatorDir -PathType Container)) { exit 11 }
$me=[Security.Principal.WindowsIdentity]::GetCurrent()
$mine=$me.User.Value
$allowed=@($mine,'S-1-5-18')
function CheckObject([string]$p,[bool]$isDir,[bool]$mustProtect) {
  $obj=Get-Item -LiteralPath $p -Force
  if($isDir -and -not $obj.PSIsContainer) { throw 'wrong type' }
  if(-not $isDir -and $obj.PSIsContainer) { throw 'wrong type' }
  if(($obj.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse point' }
  if([IO.Path]::GetFullPath($obj.FullName) -ine [IO.Path]::GetFullPath($p)) { throw 'path alias' }
  $acl=Get-Acl -LiteralPath $p
  if($mustProtect -and -not $acl.AreAccessRulesProtected) { throw 'DACL not protected' }
  $owner=([Security.Principal.NTAccount]::new($acl.Owner)).Translate([Security.Principal.SecurityIdentifier]).Value
  if($owner -notin $allowed) { throw 'unapproved owner' }
  $aces=@($acl.Access)
  if($aces.Count -lt 2 -or $aces.Count -gt 4) { throw 'unexpected DACL size' }
  $sids=@()
  foreach($ace in $aces) {
    $sid=([Security.Principal.NTAccount]::new($ace.IdentityReference.Value)).Translate([Security.Principal.SecurityIdentifier]).Value
    if($sid -notin $allowed -or $ace.AccessControlType -ne 'Allow') { throw 'unapproved ACE' }
    if(($ace.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -ne [Security.AccessControl.FileSystemRights]::FullControl) { throw 'not full control' }
    $sids+= $sid
  }
  if($mine -notin $sids -or 'S-1-5-18' -notin $sids) { throw 'missing trusted principal' }
}
function CheckOperatorObject([string]$p,[bool]$isDir) {
  $obj=Get-Item -LiteralPath $p -Force
  if($isDir -and -not $obj.PSIsContainer) { throw 'wrong operator directory type' }
  if(-not $isDir -and $obj.PSIsContainer) { throw 'wrong operator file type' }
  if(($obj.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'operator reparse point' }
  if([IO.Path]::GetFullPath($obj.FullName) -ine [IO.Path]::GetFullPath($p)) { throw 'operator alias' }
  $acl=Get-Acl -LiteralPath $p
  if(-not $acl.AreAccessRulesProtected) { throw 'operator DACL not protected' }
  $admin='S-1-5-32-544'; $system='S-1-5-18'
  $owner=([Security.Principal.NTAccount]::new($acl.Owner)).Translate([Security.Principal.SecurityIdentifier]).Value
  if($owner -notin @($admin,$system)) { throw 'operator owner must not be service' }
  $aces=@($acl.Access)
  if($aces.Count -ne 3) { throw 'operator DACL unexpected number of grants' }
  $sids=@()
  foreach($ace in $aces) {
    $sid=([Security.Principal.NTAccount]::new($ace.IdentityReference.Value)).Translate([Security.Principal.SecurityIdentifier]).Value
    if($sid -notin @($admin,$system,$mine) -or $ace.AccessControlType -ne 'Allow') { throw 'operator untrusted ACE' }
    if($sid -eq $mine) {
      # Use individual mutating bits. The aggregate Modify flag also
      # contains READ bits and would falsely reject ReadAndExecute.
      $forbidden=[Security.AccessControl.FileSystemRights]::WriteData -bor
        [Security.AccessControl.FileSystemRights]::AppendData -bor
        [Security.AccessControl.FileSystemRights]::WriteExtendedAttributes -bor
        [Security.AccessControl.FileSystemRights]::WriteAttributes -bor
        [Security.AccessControl.FileSystemRights]::Delete -bor
        [Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor
        [Security.AccessControl.FileSystemRights]::ChangePermissions -bor
        [Security.AccessControl.FileSystemRights]::TakeOwnership
      if(($ace.FileSystemRights -band $forbidden) -ne 0) { throw 'service can modify approval' }
      if(($ace.FileSystemRights -band [Security.AccessControl.FileSystemRights]::ReadAndExecute) -ne
          [Security.AccessControl.FileSystemRights]::ReadAndExecute) { throw 'service cannot read approval' }
    } else {
      if(($ace.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -ne
          [Security.AccessControl.FileSystemRights]::FullControl) { throw 'operator lacks full control' }
    }
    $sids+= $sid
  }
  if((@($sids |Sort-Object -Unique)).Count -ne 3) { throw 'missing or duplicate operator grants' }
}
CheckObject $dir $true $true
CheckObject $db $false $false
CheckOperatorObject $operatorDir $true
CheckOperatorObject $approval $false

# Effective Windows-token access check. Textual ACE inspection is insufficient
# when a service user belongs to a privileged group. An enabled administrator
# token MUST fail even if the direct user-SID ACE is ReadAndExecute.
$principal=[Security.Principal.WindowsPrincipal]::new($me)
if($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'elevated administrator service is not authorized'
}
# Probe rights using CreateFileW OPEN_EXISTING and immediately close handles.
# No file is created, truncated, renamed or written by these probes.
# AccessDenied (5) is required: share/IO errors are not treated as proof.
$probeType=@'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class NotionWidgetAccessProbe {
  [DllImport("kernel32.dll", EntryPoint="CreateFileW", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern SafeFileHandle Open(string path,uint access,uint share,IntPtr security,uint disposition,uint flags,IntPtr template);
}
'@
Add-Type -TypeDefinition $probeType -ErrorAction Stop
function RequireDenied([string]$object,[uint32]$access,[bool]$directory) {
  $flags=if($directory){[uint32]0x02000000}else{[uint32]0x00000080}
  $h=[NotionWidgetAccessProbe]::Open($object,$access,7,[IntPtr]::Zero,3,$flags,[IntPtr]::Zero)
  $error=[Runtime.InteropServices.Marshal]::GetLastWin32Error()
  $allowed=(-not $h.IsInvalid)
  $h.Dispose()
  if($allowed -or $error -ne 5) { throw 'service effective access not denied' }
}
$danger=@(
  [uint32]0x00040000, # WRITE_DAC
  [uint32]0x00080000, # WRITE_OWNER
  [uint32]0x00010000, # DELETE
  [uint32]0x40000000  # GENERIC_WRITE
)
foreach($p in @($operatorDir,$approval)) {
  $isDir=($p -eq $operatorDir)
  foreach($right in $danger){RequireDenied $p $right $isDir}
  if($isDir){RequireDenied $p ([uint32]0x00000040) $true} # DELETE_CHILD
}
# A caller must not be able to delete/replace the protected child through
# a privileged parent directory. The fixed ProgramData root is not a symlink.
$parent='C:\ProgramData'
$parentObject=Get-Item -LiteralPath $parent -Force
if(($parentObject.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
   ([IO.Path]::GetFullPath($parentObject.FullName) -ine $parent)) {
  throw 'untrusted operator parent'
}
$parentAcl=Get-Acl -LiteralPath $parent
$parentOwner=([Security.Principal.NTAccount]::new($parentAcl.Owner)).Translate([Security.Principal.SecurityIdentifier]).Value
if($parentOwner -ne 'S-1-5-18') { throw 'unexpected ProgramData parent owner' }
foreach($right in @([uint32]0x00040000,[uint32]0x00080000,[uint32]0x00010000,[uint32]0x00000040)) {
  RequireDenied $parent $right $true
}
$drive=[IO.Path]::GetPathRoot($dir).TrimEnd('\')
$volume=Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$drive'"
if($volume.DriveType -ne 3 -or $volume.FileSystem -ne 'NTFS') { throw 'not fixed NTFS' }
@{ verified=$true; windows_sid=$mine; ntfs_fixed=$true; dacl_scoped=$true }|ConvertTo-Json -Compress`;

function nativeAttestation(directory: string, approval: string, database: string): boolean {
  if (process.platform !== "win32") return false;
  const pwsh = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
  if (!protectedFile(pwsh)) return false;
  try {
    const proc = spawnSync(pwsh, [
      "-NoProfile", "-NonInteractive", "-Command", WINDOWS_ATTEST,
    ], {
      windowsHide: true, timeout: 12000, maxBuffer: 4096, encoding: "utf8",
      env: {
        SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
        USERPROFILE: os.homedir(),
        SC_WIDGET_DIR: directory,
        SC_WIDGET_APPROVAL: approval,
        SC_OPERATOR_DIR: path.dirname(approval),
        SC_WIDGET_DB: database,
      },
    });
    if (proc.status !== 0) return false;
    const result = JSON.parse(proc.stdout) as Record<string, unknown>;
    return result.verified === true && result.ntfs_fixed === true && result.dacl_scoped === true &&
      typeof result.windows_sid === "string" && /^S-1-5-[0-9-]+$/.test(result.windows_sid) &&
      // A self-owned directory under ANOTHER Windows user is never approval.
      createHash("sha256").update(result.windows_sid, "utf8").digest("hex") ===
        EXPECTED_SERVICE_SID_SHA256;
  } catch { return false; }
}

type Cached = { approvalDigest: string; ledger: DashboardWidgetReceipts };
let cached: Cached | undefined;

// The approval's authority comes from an operator-owned, service READ-ONLY
// Windows DACL, not from its self-declared module hashes. A service-owned
// approval under AppData is never recognized.
// The allowed Dashboard ID is checked before any provider authentication or
// transmission. The ledger's verifyScope pins the raw users.me bot identity,
// which is obtained from the SAME Client that executes CREATE and readback.
export function getApprovedDashboardWidgetLedger(dashboardViewId: string): DashboardWidgetReceipts | undefined {
  if (process.platform !== "win32" || !nonNilUuid(dashboardViewId)) return undefined;
  const directory = path.join(os.homedir(), ...DIR_PARTS);
  const file = path.join(directory, DATABASE_NAME);
  const manifest = path.join(OPERATOR_APPROVAL_DIR, APPROVAL_NAME);
  if (!protectedFile(file) || !protectedFile(manifest)) return undefined;
  let raw: Buffer;
  try { raw = readFileSync(manifest); }
  catch { return undefined; }
  const approval = parseApprovedWidgetPolicy(raw);
  if (!approval || !approval.allowed_dashboard_view_ids.some(id =>
    canonical(id) === canonical(dashboardViewId))) return undefined;
  // Bind approval to EVERY executable element on the Dashboard CREATE path.
  // A changed adapter, guard, receipt, intent, view handler or transport must
  // require a fresh signed-off immutable release manifest, not reuse approval.
  const buildDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  try {
    for (const name of MODULES) {
      const code = path.join(buildDir, ...name.split("/"));
      if (!protectedFile(code) ||
          createHash("sha256").update(readFileSync(code)).digest("hex") !== approval.approved_modules[name])
        return undefined;
    }
  } catch { return undefined; }
  if (!nativeAttestation(directory, manifest, file)) return undefined;
  const approvalDigest = createHash("sha256").update(raw).digest("hex");
  if (cached?.approvalDigest === approvalDigest) return cached.ledger;
  // An approval change during a running service requires a controlled drain.
  if (cached) return undefined;
  const opened = DashboardWidgetReceipts.open({
    databasePath: file,
    verifyLocalPath: current =>
      current.toLowerCase() === file.toLowerCase() &&
      protectedFile(manifest) &&
      createHash("sha256").update(readFileSync(manifest)).digest("hex") === approvalDigest,
    verifyScope: scope =>
      scope.workspaceId === canonical(approval.workspace_id) &&
      scope.principalId === canonical(approval.principal_id),
  });
  if (opened.kind !== "opened") return undefined;
  cached = { approvalDigest, ledger: opened.ledger };
  return cached.ledger;
}
