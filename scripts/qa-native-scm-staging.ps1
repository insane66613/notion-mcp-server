# Synthetic negative acceptance: never installs or starts SCM services.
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
function Snapshot {
    $names=@($workerName,$gatewayName)
    $services=@(Get-CimInstance Win32_Service | Where-Object { $_.Name -in $names } |
        Sort-Object Name | ForEach-Object { "$($_.Name)|$($_.StartName)|$($_.State)|$($_.StartMode)" })
    return (@($services) -join ';')+'|root='+
        [string][bool](Test-Path 'C:\ProgramData\SC-NotionAwkoy-Protected-v2')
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
if ($before -cne $after) { throw 'Audit/negative tests modified SCM or protected root.' }
Write-Output 'PR39_SCM_STAGING_NEGATIVE_QA_PASS=5'
