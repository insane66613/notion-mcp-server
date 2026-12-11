# Synthetic Windows protected-DACL negative fixture. Never touches production.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (-not $IsWindows) { throw 'Windows ACL fixture required' }
. (Join-Path $PSScriptRoot 'Assert-WorkerBwsAcl.ps1')
$target = Join-Path $env:TEMP ('pr39-bws-acl-qa-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $target -ErrorAction Stop
$service = 'TrustedInstaller' # Windows built-in service SID; NOT PR39 worker.
function Add-Allow {
  param($Acl,[string]$Who,[string]$Rights)
  $kind = [Enum]::Parse([Security.AccessControl.FileSystemRights],$Rights)
  $Acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    $Who,$kind,[Security.AccessControl.AccessControlType]::Allow))
}
try {
  if (-not (Get-CimInstance Win32_Service -Filter "Name='TrustedInstaller'")) {
    throw 'synthetic service account unavailable'
  }
  $acl = Get-Acl -LiteralPath $target
  $acl.SetAccessRuleProtection($true,$false)
  foreach ($a in @($acl.Access)) { $null = $acl.RemoveAccessRuleAll($a) }
  $acl.SetOwner([Security.Principal.NTAccount]::new('BUILTIN\Administrators'))
  Add-Allow $acl 'NT AUTHORITY\SYSTEM' 'FullControl'
  Add-Allow $acl 'BUILTIN\Administrators' 'FullControl'
  Add-Allow $acl 'NT SERVICE\TrustedInstaller' 'ReadAndExecute'
  Set-Acl -LiteralPath $target -AclObject $acl
  if (-not (Assert-WorkerBwsReadOnlyAcl -Path $target -WorkerServiceName $service)) {
    throw 'valid protected root rejected'
  }
  $overgrant = Get-Acl -LiteralPath $target
  $overgrant.SetAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    'NT SERVICE\TrustedInstaller',
    [Security.AccessControl.FileSystemRights]::FullControl,
    [Security.AccessControl.AccessControlType]::Allow))
  Set-Acl -LiteralPath $target -AclObject $overgrant
  $refused = $false
  try { $null = Assert-WorkerBwsReadOnlyAcl -Path $target -WorkerServiceName $service }
  catch { $refused = $true }
  if (-not $refused) { throw 'worker write/ownership overgrant was accepted' }
  Set-Acl -LiteralPath $target -AclObject $acl
  $broad = Get-Acl -LiteralPath $target
  Add-Allow $broad 'Everyone' 'ReadAndExecute'
  Set-Acl -LiteralPath $target -AclObject $broad
  $refused = $false
  try { $null = Assert-WorkerBwsReadOnlyAcl -Path $target -WorkerServiceName $service }
  catch { $refused = $true }
  if (-not $refused) { throw 'unauthorized principal accepted' }
  Set-Acl -LiteralPath $target -AclObject $acl
  $file = Join-Path $target 'sample.dpapi'
  [IO.File]::WriteAllText($file,'synthetic-not-a-real-BWS-token')
  Set-WorkerBwsTokenReadOnlyAcl -Path $file -WorkerServiceName $service
  if (-not (Assert-WorkerBwsReadOnlyAcl -Path $file -WorkerServiceName $service)) {
    throw 'created token file ACL readback refused'
  }
  $refused = $false
  try { Set-WorkerBwsTokenReadOnlyAcl -Path $file -WorkerServiceName $service -WhatIf }
  catch { $refused = $true }
  if (-not $refused) { throw 'WhatIf must not certify enrollment' }
  Write-Output 'BWS_ACL_FIXTURE_PASS=4'
}
finally {
  if (Test-Path -LiteralPath $target) {
    Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction SilentlyContinue
  }
}
