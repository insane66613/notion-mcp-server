# Pure parsers/identity invariants. No SCM changes or credential access.
function ConvertFrom-Pr39ScmSidType {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$Text)
    $pattern = '(?im)^\s*SERVICE_SID_TYPE\s*:\s*(RESTRICTED|UNRESTRICTED|NONE)\s*$'
    $observed = [regex]::Matches($Text, $pattern)
    if ($observed.Count -ne 1) { return 'UNKNOWN' }
    return $observed[0].Groups[1].Value.ToUpperInvariant()
}

function Test-Pr39ScmIdentityProvisioned {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]$Worker,
        [Parameter(Mandatory)]$Gateway,
        [Parameter(Mandatory)][bool]$DistinctNames
    )
    return [bool]($DistinctNames -and
        $Worker.nameConfigured -and $Gateway.nameConfigured -and
        $Worker.installed -and $Gateway.installed -and
        $Worker.distinctVirtualIdentity -and $Gateway.distinctVirtualIdentity -and
        $Worker.serviceSidType -ceq 'RESTRICTED' -and
        $Gateway.serviceSidType -ceq 'RESTRICTED')
}
