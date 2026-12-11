[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string] $OutputDirectory
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# SOURCE CANDIDATE ONLY. This script cannot sign operator approval, install a
# service, create an integration credential or publish a release manifest.
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$sha = (& git -C $root rev-parse HEAD).Trim()
if ($sha -cnotmatch '^[0-9a-f]{40}$') { throw 'Invalid exact HEAD' }
if ([string]::IsNullOrEmpty($root) -or
    @(& git -C $root status --porcelain --untracked-files=no).Count -ne 0) {
    throw 'Dirty tracked source is not a package input'
}
foreach ($source in @(
    'native/protected-gateway-client/GatewayClientProgram.cs',
    'native/protected-gateway-client/ProtectedGatewayClient.csproj',
    'native/protected-mutation-pipe/AuthenticatedPipeHost.cs',
    'src/coordination/native-gateway-transport.ts'
)) {
    & git -C $root ls-files --error-unmatch -- $source 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { throw ('Untracked source input: ' + $source) }
}
$out = [IO.Path]::GetFullPath($OutputDirectory)
if (-not $out.StartsWith($root + [IO.Path]::DirectorySeparatorChar,
        [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Source-only package must stay inside the authorized checkout'
}
if (Test-Path -LiteralPath $out) { throw 'Refusing to overwrite existing candidate output' }

# Some remote Windows shells lack the standard ProgramFiles variables. Restore
# them only for the child compiler, never in production service configuration.
foreach ($entry in @(
    @('ProgramFiles','C:\Program Files'),
    @('ProgramFiles(x86)','C:\Program Files (x86)'),
    @('CommonProgramFiles','C:\Program Files\Common Files'),
    @('CommonProgramFiles(x86)','C:\Program Files (x86)\Common Files'),
    @('ALLUSERSPROFILE','C:\ProgramData')
)) {
    [Environment]::SetEnvironmentVariable($entry[0], $entry[1])
}
$project = Join-Path $root 'native/protected-gateway-client/ProtectedGatewayClient.csproj'
& dotnet restore $project -r win-x64 --ignore-failed-sources -v minimal | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'Native RID restore failed' }
& dotnet publish $project -c Release -r win-x64 --self-contained false `
    -p:PublishSingleFile=true -p:DebugType=None -p:DebugSymbols=false `
    -p:GatewaySourceSha=$sha -p:GatewayReceiptSha256=UNPROVISIONED `
    --no-restore -o $out | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'Native single-file publish failed' }

$items = @(Get-ChildItem -LiteralPath $out -Force)
if ($items.Count -ne 1 -or $items[0].Name -cne 'NotionAwkoyGatewayClient.exe' -or
    $items[0].PSIsContainer) {
    throw 'Package must contain exactly one framework-dependent executable'
}
$exe = Join-Path $out 'NotionAwkoyGatewayClient.exe'
$hash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
if ((& git -C $root rev-parse HEAD).Trim() -cne $sha -or
    @(& git -C $root status --porcelain --untracked-files=no).Count -ne 0) {
    throw 'Source changed during package creation'
}
# The operator must build again from approved source with the actual receipt
# digest, place only this single executable in protected custody, and publish
# an independently protected exact-binary artifact manifest.
[ordered]@{
    schema = 'notionawkoy-gateway-source-candidate-v1'
    status = 'SOURCE_CANDIDATE_ONLY'
    approval_model = 'exact_binary_only'
    source_sha = $sha
    source_sha_is_proven_by_binary = $false
    package_kind = 'framework-dependent-single-file'
    native_executable_sha256 = $hash
    file_count = 1
    activation_authorized = $false
} | ConvertTo-Json -Compress
