# Worker-scoped BWS secret resolution. Stdout contains ONLY the selected
# Notion credential on success. No interactive prompt, logging or token file.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-f-]{36}$')][string] $SecretId,
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-f-]{36}$')][string] $ProjectId,
  [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9_.-]{1,96}$')][string] $SecretKey,
  [Parameter(Mandatory)][string] $BwsExe,
  [Parameter(Mandatory)][string] $TokenFile
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$tokenBytes = $null
$cipher = $null
$token = $null
try {
  if (-not $IsWindows -or $env:BWS_ACCESS_TOKEN -or $env:NOTION_TOKEN -or
      $env:NOTION_API_KEY -or -not [IO.Path]::IsPathFullyQualified($BwsExe) -or
      -not [IO.Path]::IsPathFullyQualified($TokenFile)) {
    throw 'untrusted worker credential environment'
  }
  $bws = Get-Item -LiteralPath $BwsExe -ErrorAction Stop
  $dpapi = Get-Item -LiteralPath $TokenFile -ErrorAction Stop
  foreach ($f in @($bws, $dpapi)) {
    if ($f.PSIsContainer -or ($f.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw 'worker BWS file identity invalid'
    }
  }
  if ($dpapi.Length -lt 32 -or $dpapi.Length -gt 32768 -or
      [IO.Path]::GetExtension($TokenFile) -ne '.dpapi') {
    throw 'worker DPAPI envelope invalid'
  }
  Add-Type -AssemblyName System.Security.Cryptography.ProtectedData
  $cipher = [Convert]::FromBase64String((Get-Content -LiteralPath $TokenFile -Raw).Trim())
  $tokenBytes = [Security.Cryptography.ProtectedData]::Unprotect(
    $cipher, $null, [Security.Cryptography.DataProtectionScope]::LocalMachine)
  $token = [Text.Encoding]::UTF8.GetString($tokenBytes)
  if ($token.Length -lt 32 -or $token.Length -gt 1024 -or $token -match '\s') {
    throw 'worker machine token invalid'
  }
  $env:BWS_ACCESS_TOKEN = $token
  $projectsRaw = & $BwsExe project list --output json 2>$null
  if ($LASTEXITCODE -ne 0) { throw 'restricted machine project read failed' }
  $projects = @($projectsRaw | Out-String | ConvertFrom-Json)
  if ($projects.Count -ne 1 -or [string]$projects[0].id -cne $ProjectId -or
      [string]$projects[0].name -ceq 'SanityCloud Runtime Secrets') {
    throw 'machine account must expose one dedicated approved project'
  }
  $secretRaw = & $BwsExe secret get $SecretId --output json 2>$null
  if ($LASTEXITCODE -ne 0) { throw 'worker scoped secret unavailable' }
  $record = ($secretRaw | Out-String | ConvertFrom-Json)
  if ([string]$record.id -cne $SecretId -or
      [string]$record.projectId -cne $ProjectId -or
      [string]$record.key -cne $SecretKey -or
      $record.value -isnot [string] -or
      $record.value.Length -lt 21 -or $record.value.Length -gt 1024 -or
      $record.value -match '[\r\n]') {
    throw 'worker BWS response does not match approved secret'
  }
  # Node checks the operator-pinned token SHA256, and native provider identity.
  [Console]::Out.WriteLine([string]$record.value)
}
catch {
  [Console]::Error.WriteLine('worker BWS credential resolution refused')
  exit 1
}
finally {
  Remove-Item Env:BWS_ACCESS_TOKEN -ErrorAction SilentlyContinue
  if ($tokenBytes) { [Array]::Clear($tokenBytes, 0, $tokenBytes.Length) }
  if ($cipher) { [Array]::Clear($cipher, 0, $cipher.Length) }
  $token = $null
}
