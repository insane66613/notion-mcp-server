# OPERATOR-ONLY, INTERACTIVE. Never run from the gateway or R47b.
# No token is accepted in a command-line parameter, environment or source file.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-f-]{36}$')][string]$ProjectId,
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-f-]{36}$')][string]$SecretId,
  [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9_.-]{1,96}$')][string]$SecretKey,
  [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9._-]{5,80}$')][string]$GatewayServiceName,
  [string]$BwsExe = 'X:\Tools\Bitwarden\bin\bws.exe'
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$workerService = 'NotionAwkoyDashboardMutation'
$root = Join-Path $env:ProgramData 'SC-NotionAwkoy-Protected-v2'
$destination = Join-Path $root 'worker-bws-machine-token.dpapi'
$secure = $null; $plaintext = $null; $ptr = [IntPtr]::Zero
$bytes = $null; $encrypted = $null
try {
  if (-not $IsWindows -or $GatewayServiceName -ieq $workerService) {
    throw 'Windows distinct-service operator enrollment required'
  }
  $principal = [Security.Principal.WindowsPrincipal]::new(
    [Security.Principal.WindowsIdentity]::GetCurrent())
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'elevated authorized operator required'
  }
  foreach ($name in @($workerService, $GatewayServiceName)) {
    $service = Get-CimInstance Win32_Service -Filter ("Name='" + $name + "'")
    if (-not $service -or $service.StartName -ine ('NT SERVICE\' + $name)) {
      throw 'independent SCM virtual service identity not installed'
    }
    $sidType = & sc.exe qsidtype $name 2>$null
    if ($LASTEXITCODE -ne 0 -or
        -not ($sidType -match 'SERVICE_SID_TYPE_(UNRESTRICTED|RESTRICTED)')) {
      throw 'protected SCM service SID is not enabled'
    }
  }
  if (-not (Test-Path -LiteralPath $root -PathType Container) -or
      (Test-Path -LiteralPath $destination)) {
    throw 'preapproved protected root unavailable or token already enrolled'
  }
  $rootItem = Get-Item -LiteralPath $root -Force
  $acl = Get-Acl -LiteralPath $root
  if (($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
      -not $acl.AreAccessRulesProtected) { throw 'protected root identity/ACL refused' }
  foreach ($access in $acl.Access) {
    if ($access.AccessControlType -ne 'Allow') { continue }
    $who = $access.IdentityReference.Value
    if ($who -notin @('NT AUTHORITY\SYSTEM','BUILTIN\Administrators',
        ('NT SERVICE\' + $workerService))) {
      throw 'protected root grants an unrelated principal'
    }
  }
  if ((Get-Item -LiteralPath $BwsExe).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'untrusted BWS executable path'
  }
  $secure = Read-Host 'Enter dedicated BWS worker machine-account token' -AsSecureString
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  $plaintext = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
  if ($plaintext.Length -lt 32 -or $plaintext.Length -gt 1024 -or
      $plaintext -match '\s') { throw 'invalid machine token' }
  $env:BWS_ACCESS_TOKEN = $plaintext
  $projectsRaw = & $BwsExe project list --output json 2>$null
  if ($LASTEXITCODE -ne 0) { throw 'machine-account project access refused' }
  $projects = @($projectsRaw | Out-String | ConvertFrom-Json)
  if ($projects.Count -ne 1 -or [string]$projects[0].id -cne $ProjectId -or
      [string]$projects[0].name -ceq 'SanityCloud Runtime Secrets') {
    throw 'dedicated BWS project scope not verified'
  }
  $secretRaw = & $BwsExe secret get $SecretId --output json 2>$null
  if ($LASTEXITCODE -ne 0) { throw 'dedicated BWS secret access refused' }
  $record = ($secretRaw | Out-String | ConvertFrom-Json)
  if ([string]$record.projectId -cne $ProjectId -or
      [string]$record.id -cne $SecretId -or
      [string]$record.key -cne $SecretKey -or
      $record.value -isnot [string] -or $record.value.Length -lt 21) {
    throw 'dedicated secret identity unavailable'
  }
  Add-Type -AssemblyName System.Security.Cryptography.ProtectedData
  $bytes = [Text.Encoding]::UTF8.GetBytes($plaintext)
  $encrypted = [Security.Cryptography.ProtectedData]::Protect(
    $bytes, $null, [Security.Cryptography.DataProtectionScope]::LocalMachine)
  $contents = [Text.Encoding]::ASCII.GetBytes([Convert]::ToBase64String($encrypted))
  $fs = [IO.FileStream]::new($destination, [IO.FileMode]::CreateNew,
    [IO.FileAccess]::Write, [IO.FileShare]::None, 4096, [IO.FileOptions]::WriteThrough)
  try { $fs.Write($contents); $fs.Flush($true) } finally { $fs.Dispose() }
  Write-Output 'WORKER_BWS_DPAPI_ENROLLMENT_CREATED_OPERATOR_READBACK_REQUIRED'
  Write-Output ('APPROVED_NOTION_TOKEN_SHA256 ' +
    [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData(
      [Text.Encoding]::UTF8.GetBytes([string]$record.value))).ToLowerInvariant())
  Write-Output ('BWS_DPAPI_FILE_SHA256 '+(Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash)
}
catch {
  [Console]::Error.WriteLine('worker BWS operator enrollment refused; inspect authorization and ACL')
  exit 1
}
finally {
  Remove-Item Env:BWS_ACCESS_TOKEN -ErrorAction SilentlyContinue
  if ($ptr -ne [IntPtr]::Zero) {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
  }
  if ($bytes) { [Array]::Clear($bytes, 0, $bytes.Length) }
  if ($encrypted) { [Array]::Clear($encrypted, 0, $encrypted.Length) }
  $plaintext = $null; $secure = $null
}
