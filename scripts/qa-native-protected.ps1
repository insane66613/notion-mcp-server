[CmdletBinding()]
param(
    [string] $SdkVersion = '9.0.321',
    [string] $ReferencePackVersion = '9.0.23'
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$dotnet = 'C:/Program Files/dotnet/dotnet.exe'
$sdk = "C:/Program Files/dotnet/sdk/$SdkVersion/Roslyn/bincore/csc.dll"
$refs = "C:/Program Files/dotnet/packs/Microsoft.NETCore.App.Ref/$ReferencePackVersion/ref/net9.0"
$workspace = Join-Path $root 'qa-native-protected'
foreach ($required in @($dotnet, $sdk, $refs)) {
    if (-not (Test-Path -LiteralPath $required)) { throw "Exact native SDK input unavailable: $required" }
}
New-Item -ItemType Directory -Path $workspace -Force | Out-Null
# The offline compilation uses only the pinned installed .NET reference pack:
# no NuGet restore, downloads, Portal mutation or service installation.
$helper = Join-Path $workspace 'NativeTestGlobalUsings.cs'
[IO.File]::WriteAllText($helper, 'global using System; global using System.IO; global using System.Linq; global using System.Threading; global using System.Threading.Tasks;' + "`n", [Text.UTF8Encoding]::new($false))
$base = @(
    'native/protected-mutation-pipe/AuthenticatedPipeHost.cs',
    'native/protected-mutation-pipe/ScmServiceDispatcher.cs',
    'native/protected-mutation-pipe/SuspendedJobWorker.cs',
    'native/protected-mutation-pipe/NativePinnedPaths.cs'
)
$cases = @(
    @{ Name = 'NativePipeFixture'; Sources = @('native/protected-mutation-pipe/StdioWorkerChannel.cs', 'tests/native/protected-mutation-pipe/Program.cs'); Marker = 'NATIVE_FIXTURE_PASS=15' },
    @{ Name = 'SuspendedFixture'; Sources = @('tests/native/suspended-custody/SuspendedFixture.cs'); Marker = 'SUSPENDED_FIXTURE_PASS=12' },
    @{ Name = 'ScmBootstrapFixture'; Sources = @('native/protected-mutation-pipe/ServiceProgram.cs', 'native/protected-mutation-pipe/StdioWorkerChannel.cs', 'tests/native/scm-bootstrap/ServiceBootstrapFixture.cs'); Marker = 'NATIVE_SCM_BOOTSTRAP_FIXTURE_PASS=13'; Main = 'NotionAwkoy.ProtectedMutation.Qa.ServiceBootstrapFixture' },
    @{ Name = 'GatewayClientFixture'; Sources = @('native/protected-gateway-client/GatewayClientProgram.cs', 'tests/native/gateway-client/GatewayClientFixture.cs'); Marker = 'NATIVE_GATEWAY_FIXTURE_PASS=9'; Main = 'NotionAwkoy.ProtectedMutation.Qa.GatewayClientFixture' }
)
$runtime = Join-Path $workspace 'Fixture.runtimeconfig.json'
[IO.File]::WriteAllText($runtime, '{"runtimeOptions":{"tfm":"net9.0","framework":{"name":"Microsoft.NETCore.App","version":"9.0.23"}}}' + "`n", [Text.UTF8Encoding]::new($false))
$env:DOTNET_CLI_HOME = $workspace
$env:DOTNET_GENERATE_ASPNET_CERTIFICATE = 'false'
$env:SC_NATIVE_FIXTURE_NODE = (Get-Command node -ErrorAction Stop).Source
foreach ($test in $cases) {
    $dll = Join-Path $workspace ($test.Name + '.dll')
    $rsp = Join-Path $workspace ($test.Name + '.rsp')
    $args = @('/nostdlib+', '/langversion:latest', '/nullable:enable', '/warnaserror+', '/target:exe', ('/out:"' + $dll + '"'))
    if ($test.ContainsKey('Main')) { $args += '/main:' + $test.Main }
    $args += @(Get-ChildItem -LiteralPath $refs -Filter '*.dll' | Sort-Object Name | ForEach-Object { '/reference:"' + $_.FullName + '"' })
    $sources = @($base + $test.Sources | ForEach-Object { Join-Path $root $_ }) + @($helper)
    foreach ($file in $sources) { if (-not (Test-Path -LiteralPath $file)) { throw "Missing source: $file" } }
    $args += @($sources | ForEach-Object { '"' + $_ + '"' })
    [IO.File]::WriteAllLines($rsp, $args, [Text.UTF8Encoding]::new($false))
    & $dotnet exec $sdk ('@' + $rsp) | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Native compilation failed: $($test.Name)" }
    Push-Location $root
    try { $result = @(& $dotnet exec --runtimeconfig $runtime $dll 2>&1) }
    finally { Pop-Location }
    $result | Out-Host
    if ($LASTEXITCODE -ne 0 -or @($result | Where-Object { [string]$_ -eq $test.Marker }).Count -ne 1) {
        throw "Missing exact native acceptance: $($test.Name)"
    }
    Write-Output ("SHA256=" + (Get-FileHash -LiteralPath $dll -Algorithm SHA256).Hash + " " + $test.Name)
}
Remove-Item Env:SC_NATIVE_FIXTURE_NODE -ErrorAction SilentlyContinue
# Synthetic Windows service-SID ACL fixture exercises credential custody
# negatives without reading any production key or changing an installed SCM.
$aclScript = Join-Path $PSScriptRoot 'qa-bws-worker-acl.ps1'
$aclResult = @(& pwsh -NoProfile -NonInteractive -File $aclScript 2>&1)
$aclExit = $LASTEXITCODE
$aclResult | Out-Host
if ($aclExit -ne 0 -or
    @($aclResult | Where-Object { [string]$_ -ceq 'BWS_ACL_FIXTURE_PASS=4' }).Count -ne 1) {
    throw 'Worker BWS ACL fixture did not independently pass'
}
Write-Output 'BWS_ACL_FIXTURE_VERIFIED=4'
Write-Output 'NATIVE_PROTECTED_ACCEPTANCE_PASS=53'