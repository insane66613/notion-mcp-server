[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[0-9a-f]{40}$')]
    [string] $ExpectedHead,
    [Parameter(Mandatory = $true)]
    [string] $RepoPath,
    [string] $GatewayServiceName = '',
    [switch] $RequireScmArtifactsPresent
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'Pr39-ScmIdentityChecks.ps1')

# READ ONLY. SCM configuration and path existence are evidence, not operator
# authorization, credential possession, or live provider acceptance.
if (-not $IsWindows) { throw 'Windows native release preflight requires Windows.' }
$repo = (Resolve-Path -LiteralPath $RepoPath).Path
$actualHead = (& git -C $repo rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $actualHead -cne $ExpectedHead) {
    throw 'Local source is not the exact approved review candidate.'
}
$tracked = @(& git -C $repo status --porcelain --untracked-files=no)
if ($LASTEXITCODE -ne 0 -or $tracked.Count -ne 0) {
    throw 'Tracked source has changed since the reviewed HEAD.'
}
$workerServiceName = 'NotionAwkoyDashboardMutation'
$root = Join-Path $env:ProgramData 'SanityCloud\NotionAwkoy'
$protectedRoot = Join-Path $env:ProgramData 'SC-NotionAwkoy-Protected-v2'
$artifacts = [ordered]@{
    gatewayReceipt = Join-Path $root 'approved-native-gateway-v1.json'
    workerReceipt = Join-Path $root 'approved-native-worker-v1.json'
    gatewayManifest = Join-Path $root 'approved-native-gateway-artifacts-v1.json'
    gatewayExecutable = Join-Path $root 'gateway\NotionAwkoyGatewayClient.exe'
    protectedWorkerRoot = $protectedRoot
}
$artifactStatus = [ordered]@{}
foreach ($item in $artifacts.GetEnumerator()) {
    $artifactStatus[$item.Key] = [bool](Test-Path -LiteralPath $item.Value)
}
$services = @(Get-CimInstance -ClassName Win32_Service)
function ServiceStatus([string] $name) {
    if (-not $name) {
        return [ordered]@{
            nameConfigured = $false
            installed = $false
            distinctVirtualIdentity = $false
            serviceSidType = 'UNKNOWN'
            serviceSidTypeKnown = $false
            running = $false
        }
    }
    $found = @($services | Where-Object Name -CEQ $name)
    if ($found.Count -ne 1) {
        return [ordered]@{
            nameConfigured = $true
            installed = $false
            distinctVirtualIdentity = $false
            serviceSidType = 'UNKNOWN'
            serviceSidTypeKnown = $false
            running = $false
        }
    }
    $svc = $found[0]
    $expectedVirtualAccount = 'NT SERVICE\' + $name
    $virtual = $svc.StartName -ieq $expectedVirtualAccount
    # SCM SID type is diagnostic only. The child TokenUser must still be
    # independently attested by native service-process tests.
    $sidOutput = (& sc.exe qsidtype $name 2>$null) | Out-String
    $sidType = if ($LASTEXITCODE -eq 0) {
        ConvertFrom-Pr39ScmSidType -Text $sidOutput
    } else { 'UNKNOWN' }
    return [ordered]@{
        nameConfigured = $true
        installed = $true
        distinctVirtualIdentity = [bool]$virtual
        serviceSidType = $sidType
        serviceSidTypeKnown = ($sidType -ne 'UNKNOWN')
        running = ($svc.State -eq 'Running')
    }
}
$worker = ServiceStatus $workerServiceName
$gateway = ServiceStatus $GatewayServiceName
$distinctNames = $GatewayServiceName -ne '' -and $GatewayServiceName -ine $workerServiceName
$requiredArtifacts = @($artifactStatus.Values | Where-Object { -not $_ }).Count -eq 0
$scmProvisioned = Test-Pr39ScmIdentityProvisioned -Worker $worker -Gateway $gateway -DistinctNames $distinctNames
$blocks = [System.Collections.Generic.List[string]]::new()
if (-not $distinctNames) { $blocks.Add('approved_distinct_gateway_service_name_unavailable') }
if (-not $scmProvisioned) { $blocks.Add('distinct_scm_virtual_service_identities_not_proven') }
if (($worker.installed -and $worker.serviceSidType -ne 'RESTRICTED') -or
    ($gateway.installed -and $gateway.serviceSidType -ne 'RESTRICTED')) {
    $blocks.Add('scm_service_sid_type_not_restricted')
}
if (-not $requiredArtifacts) { $blocks.Add('approved_native_artifacts_not_present') }
# SCM metadata cannot prove credential isolation, signed operator approval,
# actual runtime TokenUser, provider exclusion, or unresolved-send handling.
$blocks.Add('operator_artifact_and_credential_authority_not_independently_verified')
$blocks.Add('native_service_token_acl_and_provider_acceptance_not_verified')
$blocks.Add('historical_indeterminate_mutation_not_reconciled')
$result = [ordered]@{
    schema = 'notionawkoy-pr39-readonly-provisioning-audit-v1'
    sourceSha = $actualHead
    mode = 'READ_ONLY_NO_ACTIVATION'
    workerService = $worker
    gatewayService = $gateway
    approvedArtifactExists = $artifactStatus
    scmProvisioned = [bool]$scmProvisioned
    artifactFilesPresent = [bool]$requiredArtifacts
    deploymentAuthorized = $false
    independentlyAccepted = $false
    remainingGates = @($blocks.ToArray())
}
$result | ConvertTo-Json -Depth 8
if ($RequireScmArtifactsPresent -and (-not $scmProvisioned -or -not $requiredArtifacts)) {
    exit 42
}
