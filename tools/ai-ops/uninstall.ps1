[CmdletBinding()]
param(
    [string]$InstallRoot = 'D:\Workspace\ai-ops',
    [string]$TaskName = 'AI Ops Session Monitor',
    [string]$InstallUserSid
)

$ErrorActionPreference = 'Stop'
function Invoke-Schtasks {
    param([Parameter(Mandatory = $true)][string[]]$CommandArgs)
    $previousPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        $captured = & schtasks.exe @CommandArgs 2>&1
        $exitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousPreference
    }
    [pscustomobject]@{ ExitCode = $exitCode; Output = (@($captured | ForEach-Object { $_.ToString() }) -join "`n") }
}

$resolvedInstall = [IO.Path]::GetFullPath($InstallRoot)
if ($resolvedInstall -ne 'D:\Workspace\ai-ops') {
    throw "This uninstaller only manages the explicitly requested D:\Workspace\ai-ops path."
}
$targetSid = if ([string]::IsNullOrWhiteSpace($InstallUserSid)) { [Security.Principal.WindowsIdentity]::GetCurrent().User.Value } else { $InstallUserSid }
if ($targetSid -notmatch '^S-1-(?:\d+-)+\d+$') { throw 'InstallUserSid must be a Windows SID.' }
$null = [Security.Principal.SecurityIdentifier]::new($targetSid)

$query = Invoke-Schtasks -CommandArgs @('/Query', '/TN', $TaskName, '/XML')
$queryMissing = $query.Output -match '(?i)cannot find (the )?(file specified|task)'
if ($query.ExitCode -ne 0 -and -not $queryMissing) {
    throw "schtasks /Query failed with exit code $($query.ExitCode): $($query.Output)"
}
if ($query.ExitCode -eq 0 -and $query.Output.IndexOf((Join-Path $resolvedInstall 'daemon.py'), [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $query.Output.IndexOf($targetSid, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
    $null = Invoke-Schtasks -CommandArgs @('/End', '/TN', $TaskName)
    $deleted = Invoke-Schtasks -CommandArgs @('/Delete', '/TN', $TaskName, '/F')
    if ($deleted.ExitCode -ne 0) { throw "schtasks /Delete failed with exit code $($deleted.ExitCode): $($deleted.Output)" }
} elseif ($query.ExitCode -eq 0) {
    Write-Warning "Preserving '$TaskName' because it does not match $resolvedInstall and interactive SID $targetSid."
}

$manifestPath = Join-Path $resolvedInstall '.installed-files.json'
$sentinel = Join-Path $resolvedInstall '.ai-ops-managed'
if ((Test-Path -LiteralPath $sentinel -PathType Leaf) -and (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($entry in $manifest.PSObject.Properties) {
        $candidate = [IO.Path]::GetFullPath((Join-Path $resolvedInstall $entry.Name))
        if (-not $candidate.StartsWith($resolvedInstall + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
            throw "Refusing to remove a path outside the install folder: $candidate"
        }
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            $currentHash = (Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash
            if ($currentHash -eq [string]$entry.Value) {
                Remove-Item -LiteralPath $candidate -Force
            } else {
                Write-Warning "Preserving user-edited installed file: $candidate"
            }
        }
    }
    Remove-Item -LiteralPath $manifestPath -Force
    Remove-Item -LiteralPath $sentinel -Force
}

Write-Output "Removed only this D-drive installation's task and unchanged managed files. State, pending reviews, and modified install files were preserved."
