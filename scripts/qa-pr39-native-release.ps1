[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string] $SourceRoot,
    [string] $GatewayServiceName = ''
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (-not $IsWindows) { throw 'Windows fixture required.' }
$sha = (& git -C $SourceRoot rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $sha -notmatch '^[0-9a-f]{40}$') { throw 'Invalid source checkout.' }
. (Join-Path $SourceRoot 'scripts\Pr39-ScmIdentityChecks.ps1')
if ((ConvertFrom-Pr39ScmSidType -Text 'SERVICE_SID_TYPE: RESTRICTED') -cne 'RESTRICTED' -or
    (ConvertFrom-Pr39ScmSidType -Text 'SERVICE_SID_TYPE: UNRESTRICTED') -cne 'UNRESTRICTED' -or
    (ConvertFrom-Pr39ScmSidType -Text 'SERVICE_SID_TYPE: NONE') -cne 'NONE' -or
    (ConvertFrom-Pr39ScmSidType -Text 'SERVICE_SID_TYPE: RESTRICTED_EXTRA') -cne 'UNKNOWN') {
    throw 'SCM SID parser accepted a malformed or conflated SID type.'
}
$workerStatus = @{ nameConfigured=$true; installed=$true; distinctVirtualIdentity=$true; serviceSidType='RESTRICTED' }
$gatewayStatus = @{ nameConfigured=$true; installed=$true; distinctVirtualIdentity=$true; serviceSidType='RESTRICTED' }
if (-not (Test-Pr39ScmIdentityProvisioned -Worker $workerStatus -Gateway $gatewayStatus -DistinctNames $true)) {
    throw 'Valid restricted service pair refused.'
}
$gatewayStatus.serviceSidType='UNRESTRICTED'
if (Test-Pr39ScmIdentityProvisioned -Worker $workerStatus -Gateway $gatewayStatus -DistinctNames $true) {
    throw 'Unrestricted gateway SID incorrectly authorized.'
}
$gatewayStatus.serviceSidType='RESTRICTED'
$workerStatus.serviceSidType='UNRESTRICTED'
if (Test-Pr39ScmIdentityProvisioned -Worker $workerStatus -Gateway $gatewayStatus -DistinctNames $true) {
    throw 'Unrestricted worker SID incorrectly authorized.'
}
$workerStatus.serviceSidType='RESTRICTED'
$gatewayStatus.installed=$false
if (Test-Pr39ScmIdentityProvisioned -Worker $workerStatus -Gateway $gatewayStatus -DistinctNames $true) {
    throw 'Missing gateway service incorrectly authorized.'
}
$scriptPath = Join-Path $SourceRoot 'scripts\inspect-pr39-native-release.ps1'
$raw = (& pwsh -NoProfile -NonInteractive -File $scriptPath -RepoPath $SourceRoot -ExpectedHead $sha 2>&1)
if ($LASTEXITCODE -ne 0) { throw 'Read-only inventory invocation failed.' }
$json = ($raw | Out-String) | ConvertFrom-Json
if ($json.schema -cne 'notionawkoy-pr39-readonly-provisioning-audit-v1') { throw 'Unexpected schema.' }
if ($json.mode -cne 'READ_ONLY_NO_ACTIVATION' -or $json.deploymentAuthorized -ne $false -or $json.independentlyAccepted -ne $false) {
    throw 'A metadata-only preflight must never issue release authorization.'
}
if ($json.sourceSha -cne $sha -or $json.remainingGates.Count -lt 3) { throw 'Missing durable release identity or blockers.' }
if ($GatewayServiceName) {
    $raw = (& pwsh -NoProfile -NonInteractive -File $scriptPath -RepoPath $SourceRoot -ExpectedHead $sha -GatewayServiceName $GatewayServiceName 2>&1)
    if ($LASTEXITCODE -ne 0) { throw 'Explicit gateway SCM inspection failed.' }
    $observed = ($raw | Out-String) | ConvertFrom-Json
    if (-not $observed.workerService.installed -or -not $observed.gatewayService.installed -or
        -not $observed.workerService.distinctVirtualIdentity -or
        -not $observed.gatewayService.distinctVirtualIdentity -or
        -not $observed.workerService.serviceSidTypeKnown -or
        -not $observed.gatewayService.serviceSidTypeKnown -or
        -not $observed.scmProvisioned -or $observed.deploymentAuthorized -ne $false) {
        throw 'Staged SCM identity presence or release HOLD was misreported.'
    }
}
$wrong = '0000000000000000000000000000000000000000'
if ($sha -ceq $wrong) { $wrong = 'ffffffffffffffffffffffffffffffffffffffff' }
$null = & pwsh -NoProfile -NonInteractive -File $scriptPath -RepoPath $SourceRoot -ExpectedHead $wrong 2>&1
if ($LASTEXITCODE -eq 0) { throw 'Wrong source HEAD incorrectly accepted.' }
if (-not $json.scmProvisioned -or -not $json.artifactFilesPresent) {
    $null = & pwsh -NoProfile -NonInteractive -File $scriptPath -RepoPath $SourceRoot -ExpectedHead $sha -RequireScmArtifactsPresent 2>&1
    if ($LASTEXITCODE -ne 42) { throw 'Unavailable provisioned artifacts did not produce the expected HOLD exit code.' }
}
$after = (& git -C $SourceRoot rev-parse HEAD).Trim()
if ($after -cne $sha) { throw 'Preflight mutated source HEAD.' }
Write-Output 'PR39_NATIVE_READONLY_PREFLIGHT_PASS=11'
