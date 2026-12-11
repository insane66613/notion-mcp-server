# Operator-scoped identity bootstrap, not a release or credential installer.
# Stages disabled SCM virtual accounts so interactive BWS enrollment can follow.
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidatePattern('^[A-Za-z0-9._-]{5,80}$')]
    [string] $GatewayServiceName,
    [Parameter(Mandatory)]
    [string] $GatewayExecutableTarget,
    [Parameter(Mandatory)]
    [string] $WorkerExecutableTarget,
    [switch] $StageDisabled,
    [switch] $OperatorAuthorizedStage
)
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'Assert-WorkerBwsAcl.ps1')
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'Windows SCM bootstrap required.' }
$workerName = 'NotionAwkoyDashboardMutation'
if ($GatewayServiceName -ieq $workerName) { throw 'Gateway and worker must be distinct service identities.' }
$workerRoot = 'C:\ProgramData\SC-NotionAwkoy-Protected-v2'
$gatewayRoot = 'C:\ProgramData\SanityCloud\NotionAwkoy\gateway-host'
function Assert-Target([string]$target,[string]$requiredRoot) {
    if (-not [IO.Path]::IsPathFullyQualified($target)) { throw 'Absolute SCM executable target required.' }
    $full = [IO.Path]::GetFullPath($target)
    $root = [IO.Path]::GetFullPath($requiredRoot).TrimEnd('\') + '\'
    if (-not $full.StartsWith($root,[StringComparison]::OrdinalIgnoreCase) -or
        [IO.Path]::GetExtension($full) -ine '.exe') { throw 'SCM executable target outside dedicated root.' }
    $cursor = [IO.Path]::GetDirectoryName($full)
    while ($cursor) {
        if (Test-Path -LiteralPath $cursor) {
            $item = Get-Item -LiteralPath $cursor -Force
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'SCM path crosses a reparse point.' }
        }
        $parent = [IO.Path]::GetDirectoryName($cursor)
        if (-not $parent -or $parent -eq $cursor) { break }
        $cursor = $parent
    }
    return $full
}
$gatewayExe = Assert-Target $GatewayExecutableTarget $gatewayRoot
$workerExe = Assert-Target $WorkerExecutableTarget $workerRoot
$existing = @(Get-CimInstance Win32_Service)
function Find-Service([string]$name) {
    $found = @($existing | Where-Object { $_.Name -ceq $name })
    if ($found.Count -gt 1) { throw 'Ambiguous SCM identity.' }
    if ($found.Count -eq 0) { return $null }
    return $found[0]
}
function Assert-Existing([string]$name,[string]$exe) {
    $svc = Find-Service $name
    if ($null -eq $svc) { return }
    if ($svc.State -ne 'Stopped' -or $svc.StartMode -ne 'Disabled' -or
        $svc.StartName -ine ('NT SERVICE\' + $name) -or
        $svc.PathName.Trim('"') -ine $exe) {
        throw ('Existing SCM service configuration conflicts: ' + $name)
    }
}
Assert-Existing $workerName $workerExe
Assert-Existing $GatewayServiceName $gatewayExe
if (-not $StageDisabled) {
    [ordered]@{
        schema='notionawkoy-scm-identity-stage-v1'; mode='AUDIT_ONLY'
        workerName=$workerName; workerInstalled=($null -ne (Find-Service $workerName))
        gatewayName=$GatewayServiceName; gatewayInstalled=($null -ne (Find-Service $GatewayServiceName))
        protectedRootPresent=(Test-Path -LiteralPath $workerRoot -PathType Container)
        credentialsProvisioned=$false; releaseAuthorized=$false
    } | ConvertTo-Json -Depth 4
    return
}
if (-not $OperatorAuthorizedStage) { throw 'Explicit operator staging authorization required.' }
$principal=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Elevated SCM operator required.'
}
# Do not create or run executable binaries, receipts, secrets or scheduled tasks.
# Register only service identities, fixed future paths and disabled start mode.
function Register-DisabledServiceIdentity([string]$name,[string]$exe) {
    if ($null -eq (Find-Service $name)) {
        $account='NT SERVICE\' + $name
        # Do not pass password=: a new virtual service account is created by SCM
        # with no operator-provided password; an empty password= is rejected.
        $null = & sc.exe create $name 'binPath=' $exe 'start=' 'disabled' 'obj=' $account 2>&1
        if ($LASTEXITCODE -ne 0) { throw ('SCM identity stage failed: ' + $name) }
    }
    $status=(& sc.exe qsidtype $name 2>&1)|Out-String
    if ($LASTEXITCODE -ne 0) { throw ('SCM SID metadata unavailable: ' + $name) }
    if ($status -notmatch 'SERVICE_SID_TYPE\s*:\s*RESTRICTED') {
        $null = & sc.exe sidtype $name restricted 2>&1
        if ($LASTEXITCODE -ne 0) { throw ('SCM service SID configuration failed: ' + $name) }
    }
}
Register-DisabledServiceIdentity $workerName $workerExe
Register-DisabledServiceIdentity $GatewayServiceName $gatewayExe
# Verify each registration with an independent SCM readback, not create's exit status.
$now=@(Get-CimInstance Win32_Service)
foreach ($pair in @(@($workerName,$workerExe),@($GatewayServiceName,$gatewayExe))) {
    $name=[string]$pair[0];$exe=[string]$pair[1]
    $svc=@($now|Where-Object{$_.Name -ceq $name})
    if ($svc.Count -ne 1 -or $svc[0].State -ne 'Stopped' -or
        $svc[0].StartMode -ne 'Disabled' -or
        $svc[0].StartName -ine ('NT SERVICE\' + $name) -or
        $svc[0].PathName.Trim('"') -ine $exe) { throw ('SCM readback mismatch: '+$name) }
    $sidtype=(& sc.exe qsidtype $name 2>&1)|Out-String
    if ($LASTEXITCODE -ne 0 -or $sidtype -notmatch 'SERVICE_SID_TYPE\s*:\s*RESTRICTED') {
        throw ('SCM SID type readback mismatch: '+$name)
    }
}
# Resolve service SID BEFORE directory creation. Never infer custody from
# path existence: interrupted ACL work leaves the root as a HOLD.
$workerSidText=((& sc.exe showsid $workerName 2>&1)|Out-String)
if ($LASTEXITCODE -ne 0 -or $workerSidText -notmatch 'S-1-5-80-(?:\d+-){4}\d+') {
    throw 'Worker service SID not resolvable.'
}
$workerSid=[Security.Principal.SecurityIdentifier]$Matches[0]
if (-not (Test-Path -LiteralPath $workerRoot)) {
    $null=New-Item -ItemType Directory -Path $workerRoot -ErrorAction Stop
    $acl=Get-Acl -LiteralPath $workerRoot
    $acl.SetAccessRuleProtection($true,$false)
    $inherit=[Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    $none=[Security.AccessControl.PropagationFlags]::None
    $allow=[Security.AccessControl.AccessControlType]::Allow
    $admin=[Security.Principal.SecurityIdentifier]'S-1-5-32-544'
    $system=[Security.Principal.SecurityIdentifier]'S-1-5-18'
    $acl.SetOwner($admin)
    foreach ($sid in @($admin,$system)) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $sid,[Security.AccessControl.FileSystemRights]::FullControl,$inherit,$none,$allow))
    }
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        $workerSid,[Security.AccessControl.FileSystemRights]::ReadAndExecute,$inherit,$none,$allow))
    Set-Acl -LiteralPath $workerRoot -AclObject $acl
}
# Existing roots must never be silently re-ACL'd. Both new and existing
# directory states require independent owner/DACL readback or refusal.
$rootAclVerified = Assert-WorkerBwsReadOnlyAcl -Path $workerRoot -WorkerServiceName $workerName
if (-not $rootAclVerified) { throw 'Protected worker directory ACL not verified.' }
[ordered]@{
    schema='notionawkoy-scm-identity-stage-v1';mode='DISABLED_IDENTITIES_STAGED'
    workerName=$workerName;gatewayName=$GatewayServiceName
    protectedRootPresent=(Test-Path -LiteralPath $workerRoot -PathType Container)
    protectedRootAclVerified=[bool]$rootAclVerified
    credentialsProvisioned=$false;releaseAuthorized=$false;serviceStarted=$false
    next='independent ACL/operator review, dedicated BWS enrollment, pinned images and native acceptance'
} | ConvertTo-Json -Depth 4
