[CmdletBinding()]
param(
    [string]$InstallRoot = 'D:\Workspace\ai-ops',
    [string]$PythonwPath = 'D:\Workspace\chatGPT\.uv-python\cpython-3.14.7-windows-x86_64-none\pythonw.exe',
    [string]$TaskName = 'AI Ops Session Monitor',
    [string]$InteractiveUserSid,
    [switch]$FilesOnly,
    [switch]$RegisterOnly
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
    throw "This installer only manages the explicitly requested D:\Workspace\ai-ops path."
}
$targetSid = if ([string]::IsNullOrWhiteSpace($InteractiveUserSid)) { [Security.Principal.WindowsIdentity]::GetCurrent().User.Value } else { $InteractiveUserSid }
if ($targetSid -notmatch '^S-1-(?:\d+-)+\d+$') { throw 'InteractiveUserSid must be a Windows SID captured before elevation.' }
$null = [Security.Principal.SecurityIdentifier]::new($targetSid)
if (-not $FilesOnly -and -not (Test-Path -LiteralPath $PythonwPath -PathType Leaf)) {
    throw "Pythonw was not found: $PythonwPath"
}
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'daemon.py') -PathType Leaf)) {
    throw 'Run install.ps1 from the staged tools/ai-ops directory.'
}

New-Item -ItemType Directory -Path $resolvedInstall -Force | Out-Null
$manifestPath = Join-Path $resolvedInstall '.installed-files.json'
$configWasPresentBeforeInstall = Test-Path -LiteralPath (Join-Path $resolvedInstall 'config.json') -PathType Leaf
$oldManifest = $null
if (Test-Path -LiteralPath $manifestPath -PathType Leaf) {
    try { $oldManifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $oldManifest = $null }
}
$installed = @{}
Get-ChildItem -LiteralPath $PSScriptRoot -File -Recurse | Where-Object {
    $_.Name -notlike '*.pyc' -and $_.FullName -notmatch '\\(__pycache__|tests)\\'
} | ForEach-Object {
    $baseUri = [Uri](([IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\') + '\'))
    $fileUri = [Uri]([IO.Path]::GetFullPath($_.FullName))
    $relative = [Uri]::UnescapeDataString($baseUri.MakeRelativeUri($fileUri).ToString()).Replace('/', '\')
    $destination = Join-Path $resolvedInstall $relative
    $destinationParent = Split-Path -Parent $destination
    New-Item -ItemType Directory -Path $destinationParent -Force | Out-Null
    $sourceHash = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash
    if (Test-Path -LiteralPath $destination -PathType Leaf) {
        $targetHash = (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash
        if ($targetHash -ne $sourceHash) {
            $oldOwnedHash = if ($oldManifest -and $oldManifest.PSObject.Properties.Name -contains $relative) { [string]$oldManifest.$relative } else { '' }
            if ($oldOwnedHash -and $targetHash -eq $oldOwnedHash) {
                Copy-Item -LiteralPath $_.FullName -Destination $destination -Force
            } else {
                Write-Warning "Preserving user-edited installed file: $destination"
                return
            }
        }
    } else {
        Copy-Item -LiteralPath $_.FullName -Destination $destination
    }
    $installed[$relative] = $sourceHash
}

$sourceAssetRoot = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path -LiteralPath (Join-Path $sourceAssetRoot 'antigravity\sync_history.py') -PathType Leaf)) {
    $repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
    $sourceAssetRoot = Join-Path $repoRoot 'packages\vscode-extension\assets'
}
$assetFiles = @()
$historyReader = Join-Path $sourceAssetRoot 'antigravity\sync_history.py'
if (Test-Path -LiteralPath $historyReader -PathType Leaf) {
    $assetFiles += [pscustomobject]@{ Source = $historyReader; Relative = 'assets\antigravity\sync_history.py' }
}
$sourceScripts = Join-Path $sourceAssetRoot 'ip-orchestrator-plugin\skills\ip-orchestrator\scripts'
if (Test-Path -LiteralPath $sourceScripts -PathType Container) {
    foreach ($file in (Get-ChildItem -LiteralPath $sourceScripts -File -Recurse | Where-Object { $_.Name -notlike '*.pyc' -and $_.FullName -notmatch '\\(__pycache__|tests)\\' })) {
        $baseUri = [Uri](([IO.Path]::GetFullPath($sourceScripts).TrimEnd('\') + '\'))
        $fileUri = [Uri]([IO.Path]::GetFullPath($file.FullName))
        $subpath = [Uri]::UnescapeDataString($baseUri.MakeRelativeUri($fileUri).ToString()).Replace('/', '\')
        $assetFiles += [pscustomobject]@{ Source = $file.FullName; Relative = "assets\ip-orchestrator-plugin\skills\ip-orchestrator\scripts\$subpath" }
    }
}
$registrySource = Join-Path $sourceAssetRoot 'ip-orchestrator-plugin\skills\ip-orchestrator\references\local_llm_model_registry.csv'
if (-not (Test-Path -LiteralPath $registrySource -PathType Leaf)) {
    throw "The selector's required bundled registry is missing: $registrySource"
}
$assetFiles += [pscustomobject]@{
    Source = $registrySource
    Relative = 'assets\ip-orchestrator-plugin\skills\ip-orchestrator\references\local_llm_model_registry.csv'
}
foreach ($asset in $assetFiles) {
    $destination = Join-Path $resolvedInstall $asset.Relative
    New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force | Out-Null
    $sourceHash = (Get-FileHash -LiteralPath $asset.Source -Algorithm SHA256).Hash
    if (Test-Path -LiteralPath $destination -PathType Leaf) {
        $targetHash = (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash
        if ($targetHash -ne $sourceHash) {
            $oldOwnedHash = if ($oldManifest -and $oldManifest.PSObject.Properties.Name -contains $asset.Relative) { [string]$oldManifest.$($asset.Relative) } else { '' }
            if ($oldOwnedHash -and $targetHash -eq $oldOwnedHash) {
                Copy-Item -LiteralPath $asset.Source -Destination $destination -Force
            } else {
                Write-Warning "Preserving user-edited installed asset: $destination"
                continue
            }
        }
    } else {
        Copy-Item -LiteralPath $asset.Source -Destination $destination
    }
    $installed[$asset.Relative] = $sourceHash
}

$stateRoot = 'D:\Workspace\ai-ops\state'
New-Item -ItemType Directory -Path $stateRoot -Force | Out-Null
$installedConfig = Join-Path $resolvedInstall 'config.json'
if (Test-Path -LiteralPath $installedConfig -PathType Leaf) {
    $config = Get-Content -LiteralPath $installedConfig -Raw -Encoding UTF8 | ConvertFrom-Json
    $oldConfigHash = if ($oldManifest -and $oldManifest.PSObject.Properties.Name -contains 'config.json') { [string]$oldManifest.'config.json' } else { '' }
    $configWasUserEdited = $configWasPresentBeforeInstall -and (-not $oldConfigHash -or (Get-FileHash -LiteralPath $installedConfig -Algorithm SHA256).Hash -ne $oldConfigHash)
    $pathDefaults = @{
        state_dir = @($stateRoot, 'D:/Workspace/ai-ops/state')
        repo_root = @($resolvedInstall, 'D:/Workspace/Integrated POWER', 'D:\Workspace\Integrated POWER')
        asset_root = @((Join-Path $resolvedInstall 'assets'))
        local_scripts_root = @((Join-Path $resolvedInstall 'assets\ip-orchestrator-plugin\skills\ip-orchestrator\scripts'))
    }
    foreach ($entry in $pathDefaults.GetEnumerator()) {
        $property = $config.PSObject.Properties[$entry.Key]
        if (-not $property) {
            $config | Add-Member -NotePropertyName $entry.Key -NotePropertyValue $entry.Value[0]
        } elseif ($null -eq $property.Value -or [string]::IsNullOrWhiteSpace([string]$property.Value) -or $entry.Value -contains [string]$property.Value) {
            $config.($entry.Key) = $entry.Value[0]
        }
    }
    $configTemp = Join-Path $stateRoot ('config-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        $configJson = $config | ConvertTo-Json -Depth 20
        [IO.File]::WriteAllText($configTemp, $configJson, [Text.UTF8Encoding]::new($false))
        Move-Item -LiteralPath $configTemp -Destination $installedConfig -Force
    } finally {
        Remove-Item -LiteralPath $configTemp -Force -ErrorAction SilentlyContinue
    }
    if (-not $configWasUserEdited) { $installed['config.json'] = (Get-FileHash -LiteralPath $installedConfig -Algorithm SHA256).Hash }
}
$installed | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $manifestPath -Encoding UTF8
'Integrated Power AI Ops managed install' | Set-Content -LiteralPath (Join-Path $resolvedInstall '.ai-ops-managed') -Encoding UTF8

if ($FilesOnly) {
    Write-Output "Copied monitor files to $resolvedInstall. No scheduled task or process was started."
    return
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$esc = { param([string]$Value) [Security.SecurityElement]::Escape($Value) }
$exe = & $esc $PythonwPath
$scriptPath = & $esc (Join-Path $resolvedInstall 'daemon.py')
$configPath = & $esc (Join-Path $resolvedInstall 'config.json')
$workdir = & $esc $resolvedInstall
$user = & $esc $targetSid
$xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Read-only local AI session monitor for the interactive user.</Description></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>$user</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>$user</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><AllowHardTerminate>true</AllowHardTerminate><StartWhenAvailable>true</StartWhenAvailable><Enabled>true</Enabled><Hidden>true</Hidden><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><Priority>7</Priority><RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure></Settings>
  <Actions Context="Author"><Exec><Command>$exe</Command><Arguments>"$scriptPath" --config "$configPath"</Arguments><WorkingDirectory>$workdir</WorkingDirectory></Exec></Actions>
</Task>
"@
$taskXmlPath = Join-Path $stateRoot ('task-' + [Guid]::NewGuid().ToString('N') + '.xml')
try {
    Set-Content -LiteralPath $taskXmlPath -Value $xml -Encoding Unicode
    $query = Invoke-Schtasks -CommandArgs @('/Query', '/TN', $TaskName, '/XML')
    $queryMissing = $query.Output -match '(?i)cannot find (the )?(file specified|task)'
    if ($query.ExitCode -ne 0 -and -not $queryMissing) {
        throw "schtasks /Query failed with exit code $($query.ExitCode): $($query.Output)"
    }
    if ($query.ExitCode -eq 0 -and ($query.Output.IndexOf((Join-Path $resolvedInstall 'daemon.py'), [StringComparison]::OrdinalIgnoreCase) -lt 0 -or $query.Output.IndexOf($targetSid, [StringComparison]::OrdinalIgnoreCase) -lt 0)) {
        throw "A task named '$TaskName' is not owned by this install and interactive SID; it was preserved."
    }
    $created = Invoke-Schtasks -CommandArgs @('/Create', '/TN', $TaskName, '/XML', $taskXmlPath, '/F')
    if ($created.ExitCode -ne 0) {
        throw "schtasks /Create failed with exit code $($created.ExitCode): $($created.Output)"
    }
    if ($RegisterOnly) {
        $startupMode = 'scheduled-task-registered-only'
    } else {
        $started = Invoke-Schtasks -CommandArgs @('/Run', '/TN', $TaskName)
        if ($started.ExitCode -ne 0) {
            throw "schtasks /Run failed with exit code $($started.ExitCode): $($started.Output)"
        }
        $startupMode = 'scheduled-task'
    }
} finally {
    Remove-Item -LiteralPath $taskXmlPath -Force -ErrorAction SilentlyContinue
}
Set-Content -LiteralPath (Join-Path $resolvedInstall '.startup-mode') -Value $startupMode -Encoding ASCII
if ($RegisterOnly) {
    Write-Output "Registered the hidden logon task for $identity. It will start at the next logon; state remains under D:\Workspace\ai-ops\state."
} else {
    Write-Output "Installed for interactive user $identity and started hidden ($startupMode). State and pending records remain under D:\Workspace\ai-ops\state."
}
Write-Output 'The review endpoint is unset; queued reviews will remain pending until local_model_endpoint is configured in config.json.'
