# Windows ACL checks for Bitwarden worker-only machine-token custody.
# The actual gateway and incumbent token denial also requires native tests.
function Assert-WorkerBwsReadOnlyAcl {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][string]$Path,
    [string]$WorkerServiceName = 'NotionAwkoyDashboardMutation'
  )
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'protected worker path is a reparse point'
  }
  $acl = Get-Acl -LiteralPath $Path -ErrorAction Stop
  $owner = [string]$acl.Owner
  if (-not $acl.AreAccessRulesProtected -or
      $owner -notin @('NT AUTHORITY\SYSTEM','BUILTIN\Administrators')) {
    throw 'worker root owner or protected DACL unavailable'
  }
  $worker = 'NT SERVICE\' + $WorkerServiceName
  $allowed = @('NT AUTHORITY\SYSTEM','BUILTIN\Administrators',$worker)
  $mutating = [Security.AccessControl.FileSystemRights]::Write -bor
    [Security.AccessControl.FileSystemRights]::Delete -bor
    [Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor
    [Security.AccessControl.FileSystemRights]::ChangePermissions -bor
    [Security.AccessControl.FileSystemRights]::TakeOwnership
  $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  foreach ($entry in @($acl.Access)) {
    $principal = $entry.IdentityReference.Value
    if ($entry.IsInherited -or $entry.AccessControlType -ne 'Allow' -or
        $principal -notin $allowed) {
      throw 'worker DACL has unapproved ACE or inheritance'
    }
    $null = $seen.Add($principal)
    if ($principal -eq $worker -and (
      ($entry.FileSystemRights -band $mutating) -ne 0 -or
      ($entry.FileSystemRights -band [Security.AccessControl.FileSystemRights]::ReadData) -eq 0
    )) {
      throw 'worker has missing read or unauthorized mutation rights'
    }
  }
  foreach ($principal in $allowed) {
    if (-not $seen.Contains($principal)) {
      throw 'required worker custody principal missing'
    }
  }
  return $true
}
function Set-WorkerBwsTokenReadOnlyAcl {
  [CmdletBinding(SupportsShouldProcess = $true)]
  param(
    [Parameter(Mandatory)][string]$Path,
    [string]$WorkerServiceName = 'NotionAwkoyDashboardMutation'
  )
  if (-not $PSCmdlet.ShouldProcess($Path, 'Install restricted worker-only token DACL')) {
    throw 'worker token ACL change not authorized'
  }
  $acl = Get-Acl -LiteralPath $Path -ErrorAction Stop
  $acl.SetAccessRuleProtection($true,$false)
  foreach ($ace in @($acl.Access)) { $null = $acl.RemoveAccessRuleAll($ace) }
  $acl.SetOwner([Security.Principal.NTAccount]::new('BUILTIN\Administrators'))
  $rules = @(
    [PSCustomObject]@{ Name = 'NT AUTHORITY\SYSTEM'; Rights = 'FullControl' },
    [PSCustomObject]@{ Name = 'BUILTIN\Administrators'; Rights = 'FullControl' },
    [PSCustomObject]@{ Name = ('NT SERVICE\' + $WorkerServiceName); Rights = 'ReadAndExecute' }
  )
  foreach ($entry in $rules) {
    $rights = [Enum]::Parse([Security.AccessControl.FileSystemRights],$entry.Rights)
    $rule = [Security.AccessControl.FileSystemAccessRule]::new(
      $entry.Name,$rights,[Security.AccessControl.AccessControlType]::Allow)
    $acl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $Path -AclObject $acl -ErrorAction Stop
  if (-not (Assert-WorkerBwsReadOnlyAcl -Path $Path -WorkerServiceName $WorkerServiceName)) {
    throw 'worker token file ACL readback failed'
  }
}
