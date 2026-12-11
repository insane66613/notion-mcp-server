# Bounded Windows SCM negative tests. Never stage or start production services.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$RepoPath)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
if (-not $IsWindows) { throw 'Windows-only SCM acceptance.' }
$script=Join-Path $RepoPath 'scripts\stage-native-scm-identities.ps1'
$workerName='NotionAwkoyDashboardMutation'
$gatewayName='NotionAwkoyDashboardGatewayQA'
$gateway='C:\ProgramData\SanityCloud\NotionAwkoy\gateway-host\NotionAwkoyGatewayService.exe'
$worker='C:\ProgramData\SC-NotionAwkoy-Protected-v2\NotionAwkoyProtectedWorker.exe'
$root='C:\ProgramData\SC-NotionAwkoy-Protected-v2'
. (Join-Path $RepoPath 'scripts\Assert-WorkerBwsAcl.ps1')
function Snapshot {
    param([string]$RootPath=$root,[string]$SyntheticWorkerSidType='')
    $names=@($workerName,$gatewayName,'NotionAwkoyDashboardGateway')
    $services=@(Get-CimInstance Win32_Service | Where-Object { $_.Name -in $names } | Sort-Object Name)
    $details=[System.Collections.Generic.List[string]]::new()
    foreach ($service in $services) {
        $sidType=(& sc.exe qsidtype $service.Name 2>&1)|Out-String
        if ($LASTEXITCODE -ne 0) { throw 'SCM SID snapshot failed' }
        if ($SyntheticWorkerSidType -and $service.Name -ceq $workerName) {
            $sidType=$SyntheticWorkerSidType
        }
        $sddl=(& sc.exe sdshow $service.Name 2>&1)|Out-String
        if ($LASTEXITCODE -ne 0) { throw 'SCM security descriptor snapshot failed' }
        $details.Add(@($service.Name,$service.PathName,$service.StartName,
            $service.State,$service.StartMode,$sidType.Trim(),$sddl.Trim()) -join '|')
    }
    $rootData=[ordered]@{ present=$false }
    if (Test-Path -LiteralPath $RootPath) {
        $item=Get-Item -LiteralPath $RootPath -Force -ErrorAction Stop
        $acl=Get-Acl -LiteralPath $RootPath -ErrorAction Stop
        $aces=@($acl.Access | ForEach-Object {
            @($_.IdentityReference.Value,[string]$_.FileSystemRights,
              [string]$_.AccessControlType,[string]$_.IsInherited,
              [string]$_.InheritanceFlags,[string]$_.PropagationFlags) -join '|'
        } | Sort-Object)
        $items=@(Get-ChildItem -LiteralPath $RootPath -Force -ErrorAction Stop | Select-Object -First 257)
        if ($items.Count -gt 256) { throw 'Root inventory exceeds bounded QA snapshot.' }
        $rootData=[ordered]@{
            present=$true;attributes=[string]$item.Attributes
            reparse=[bool]($item.Attributes -band [IO.FileAttributes]::ReparsePoint)
            owner=[string]$acl.Owner;aclProtected=$acl.AreAccessRulesProtected
            aces=$aces
            entries=@($items | Sort-Object Name | ForEach-Object {
                @($_.Name,[string]$_.Attributes,[string]$_.Length) -join '|'
            })
        }
    }
    return ([ordered]@{ services=@($details.ToArray()); root=$rootData } |
        ConvertTo-Json -Depth 8 -Compress)
}
$before=Snapshot
$a=& pwsh -NoProfile -NonInteractive -File $script -GatewayServiceName $gatewayName -GatewayExecutableTarget $gateway -WorkerExecutableTarget $worker 2>&1
if ($LASTEXITCODE -ne 0) { throw 'Audit-only SCM inspection failed.' }
$r=($a|Out-String)|ConvertFrom-Json
if ($r.mode -cne 'AUDIT_ONLY' -or $r.releaseAuthorized -ne $false) {
    throw 'Audit inspection misreported authorization.'
}
$null=& pwsh -NoProfile -NonInteractive -File $script -GatewayServiceName $gatewayName -GatewayExecutableTarget $gateway -WorkerExecutableTarget $worker -StageDisabled 2>&1
if ($LASTEXITCODE -eq 0) { throw 'Staging succeeded without operator authorization.' }
$null=& pwsh -NoProfile -NonInteractive -File $script -GatewayServiceName $workerName -GatewayExecutableTarget $gateway -WorkerExecutableTarget $worker 2>&1
if ($LASTEXITCODE -eq 0) { throw 'Identical service identities were accepted.' }
$null=& pwsh -NoProfile -NonInteractive -File $script -GatewayServiceName $gatewayName -GatewayExecutableTarget 'C:\Users\Public\untrusted.exe' -WorkerExecutableTarget $worker 2>&1
if ($LASTEXITCODE -eq 0) { throw 'Unprotected gateway image target accepted.' }
$null=& pwsh -NoProfile -NonInteractive -File $script -GatewayServiceName $gatewayName -GatewayExecutableTarget 'C:\Users\Public\untrusted.exe' -WorkerExecutableTarget $worker -StageDisabled -OperatorAuthorizedStage 2>&1
if ($LASTEXITCODE -eq 0) { throw 'Authorized stage accepted an unprotected gateway path.' }
$after=Snapshot
if ($before -cne $after) { throw 'Negative tests modified path, SCM security, SID, root owner, DACL or children.' }

# Simulate interrupted root ACL installation using a disposable directory:
# the same production verifier must reject it, not certify mere existence.
$temp=Join-Path $env:TEMP ('pr39-scm-stage-qa-'+[guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path $temp -ErrorAction Stop
try {
    $refused=$false
    try { $null=Assert-WorkerBwsReadOnlyAcl -Path $temp -WorkerServiceName $workerName }
    catch { $refused=$true }
    if (-not $refused) { throw 'Interrupted unsealed worker root incorrectly certified.' }
    $initial=Snapshot -RootPath $temp
    $acl=Get-Acl -LiteralPath $temp
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        'Everyone',[Security.AccessControl.FileSystemRights]::ReadAndExecute,
        [Security.AccessControl.AccessControlType]::Allow))
    Set-Acl -LiteralPath $temp -AclObject $acl
    $modified=Snapshot -RootPath $temp
    if ($initial -ceq $modified) { throw 'Root ACE mutation invisible to snapshot.' }
    $refused=$false
    try { $null=Assert-WorkerBwsReadOnlyAcl -Path $temp -WorkerServiceName $workerName }
    catch { $refused=$true }
    if (-not $refused) { throw 'Unauthorized root ACL incorrectly certified.' }
} finally {
    if (Test-Path -LiteralPath $temp) {
        Remove-Item -LiteralPath $temp -Recurse -Force
    }
}
if (Get-CimInstance Win32_Service -Filter ("Name='"+$workerName+"'")) {
    $changedSid=Snapshot -SyntheticWorkerSidType 'SERVICE_SID_TYPE: UNRESTRICTED'
    if ($changedSid -ceq $before) { throw 'SCM SID-type mutation invisible to snapshot.' }
}
Write-Output 'PR39_SCM_STAGING_ADVERSARIAL_QA_PASS=8'
