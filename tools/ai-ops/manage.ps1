[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('status','register','start','pause','resume','remove','configure')]
    [string]$Action,
    [string]$InstallRoot = 'D:\Workspace\ai-ops',
    [string]$PythonwPath = 'D:\Workspace\chatGPT\.uv-python\cpython-3.14.7-windows-x86_64-none\pythonw.exe',
    [string]$TaskName = 'AI Ops Session Monitor',
    [string]$InstallUserSid,
    [AllowEmptyString()][string]$Endpoint,
    [string]$ObsidianModels,
    [string]$ObsidianKnowledge,
    [ValidateRange(0,86400)][int]$ResultIdleSeconds = 1800
)

$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($InstallRoot)
if ($root -ne 'D:\Workspace\ai-ops') { throw 'AI Ops management is restricted to D:\Workspace\ai-ops.' }
$daemonPath = Join-Path $root 'daemon.py'
$configPath = Join-Path $root 'config.json'
$targetSid = if ([string]::IsNullOrWhiteSpace($InstallUserSid)) { [Security.Principal.WindowsIdentity]::GetCurrent().User.Value } else { $InstallUserSid }
if ($targetSid -notmatch '^S-1-(?:\d+-)+\d+$') { throw 'InstallUserSid must be a Windows SID.' }
$null = [Security.Principal.SecurityIdentifier]::new($targetSid)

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

function Get-OwnedTask {
    $query = Invoke-Schtasks -CommandArgs @('/Query','/TN',$TaskName,'/XML')
    if ($query.ExitCode -ne 0) {
        if ($query.Output -match '(?i)cannot find (the )?(file specified|task)') { return $null }
        throw "Unable to query the scheduled task: $($query.Output)"
    }
    if ($query.Output.IndexOf($daemonPath, [StringComparison]::OrdinalIgnoreCase) -lt 0 -or $query.Output.IndexOf($targetSid, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
        throw "A task named '$TaskName' is not owned by $root and interactive SID $targetSid; it was preserved."
    }
    return $query.Output
}

function Read-MonitorConfig {
    if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) { return $null }
    return (Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json)
}

$result = [ordered]@{ ok = $true; action = $Action; taskState = 'missing'; config = $null; message = '' }
switch ($Action) {
    'status' {
        $taskXml = Get-OwnedTask
        if ($taskXml) {
            $query = Invoke-Schtasks -CommandArgs @('/Query','/TN',$TaskName,'/FO','LIST','/V')
            if ($query.ExitCode -ne 0) { throw "Unable to read task status: $($query.Output)" }
            $statusLine = $query.Output -split "`n" | Where-Object { $_ -match '^\s*Status:' } | Select-Object -First 1
            $result.taskState = if ($statusLine) { ($statusLine -replace '^\s*Status:\s*','').Trim() } else { 'registered' }
        }
        $config = Read-MonitorConfig
        if ($config) {
            $result.config = [ordered]@{
                local_model_endpoint = $config.local_model_endpoint
                result_idle_seconds = $config.result_idle_seconds
                obsidian_models = $config.obsidian_models
                obsidian_knowledge = $config.obsidian_knowledge
            }
        }
        $result.message = 'Read-only monitor state.'
    }
    'register' {
        if (-not (Test-Path -LiteralPath $PythonwPath -PathType Leaf)) { throw "Pythonw was not found: $PythonwPath" }
        $install = Join-Path $PSScriptRoot 'install.ps1'
        if (-not (Test-Path -LiteralPath $install -PathType Leaf)) { throw 'Packaged install.ps1 is missing.' }
        $output = & powershell.exe -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File $install -InstallRoot $root -PythonwPath $PythonwPath -TaskName $TaskName -InteractiveUserSid $targetSid -RegisterOnly 2>&1
        if ($LASTEXITCODE -ne 0) { throw "Register/update failed: $($output -join ' ')" }
        $result.taskState = 'registered'
        $result.message = 'Registered for the next user logon.'
    }
    'start' {
        $null = Get-OwnedTask
        $started = Invoke-Schtasks -CommandArgs @('/Run','/TN',$TaskName)
        if ($started.ExitCode -ne 0) { throw "Start failed: $($started.Output)" }
        $result.taskState = 'running'
        $result.message = 'Started the monitor in the current user session.'
    }
    'pause' {
        $null = Get-OwnedTask
        $null = Invoke-Schtasks -CommandArgs @('/End','/TN',$TaskName)
        $paused = Invoke-Schtasks -CommandArgs @('/Change','/TN',$TaskName,'/DISABLE')
        if ($paused.ExitCode -ne 0) { throw "Pause failed: $($paused.Output)" }
        $result.taskState = 'paused'
        $result.message = 'Paused and disabled logon startup.'
    }
    'resume' {
        $null = Get-OwnedTask
        $enabled = Invoke-Schtasks -CommandArgs @('/Change','/TN',$TaskName,'/ENABLE')
        if ($enabled.ExitCode -ne 0) { throw "Resume failed: $($enabled.Output)" }
        $started = Invoke-Schtasks -CommandArgs @('/Run','/TN',$TaskName)
        if ($started.ExitCode -ne 0) { throw "Resume succeeded but start failed: $($started.Output)" }
        $result.taskState = 'running'
        $result.message = 'Resumed logon startup and started the monitor.'
    }
    'remove' {
        $uninstall = Join-Path $PSScriptRoot 'uninstall.ps1'
        if (-not (Test-Path -LiteralPath $uninstall -PathType Leaf)) { throw 'Packaged uninstall.ps1 is missing.' }
        $output = & powershell.exe -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File $uninstall -InstallRoot $root -TaskName $TaskName -InstallUserSid $targetSid 2>&1
        if ($LASTEXITCODE -ne 0) { throw "Removal failed: $($output -join ' ')" }
        $result.taskState = 'removed'
        $result.message = 'Removed the managed task and unchanged files; user state was preserved.'
    }
    'configure' {
        $config = Read-MonitorConfig
        if (-not $config) { throw 'Install or register the monitor before editing its settings.' }
        if ($PSBoundParameters.ContainsKey('Endpoint')) {
            if ([string]::IsNullOrWhiteSpace($Endpoint)) {
                $config.local_model_endpoint = $null
            } else {
                $uri = $null
                if (-not [Uri]::TryCreate($Endpoint, [UriKind]::Absolute, [ref]$uri) -or $uri.Scheme -notin @('http','https') -or $uri.UserInfo) {
                    throw 'Endpoint must be an explicit HTTP(S) URL without embedded credentials.'
                }
                $config.local_model_endpoint = $uri.AbsoluteUri.TrimEnd('/')
            }
        }
        foreach ($entry in @(@('ObsidianModels','obsidian_models'), @('ObsidianKnowledge','obsidian_knowledge'))) {
            $value = Get-Variable -Name $entry[0] -ValueOnly
            if (-not [string]::IsNullOrWhiteSpace($value)) {
                $candidate = [IO.Path]::GetFullPath($value)
                if (-not $candidate.StartsWith('D:\', [StringComparison]::OrdinalIgnoreCase)) { throw "$($entry[1]) must stay on D:" }
                $config.($entry[1]) = $candidate
            }
        }
        if ($PSBoundParameters.ContainsKey('ResultIdleSeconds')) { $config.result_idle_seconds = $ResultIdleSeconds }
        $stateRoot = 'D:\Workspace\ai-ops\state'
        New-Item -ItemType Directory -Path $stateRoot -Force | Out-Null
        $tempConfig = Join-Path $stateRoot ('config-' + [Guid]::NewGuid().ToString('N') + '.tmp')
        try {
            $json = $config | ConvertTo-Json -Depth 20
            [IO.File]::WriteAllText($tempConfig, $json, [Text.UTF8Encoding]::new($false))
            Move-Item -LiteralPath $tempConfig -Destination $configPath -Force
        } finally {
            Remove-Item -LiteralPath $tempConfig -Force -ErrorAction SilentlyContinue
        }
        $result.config = [ordered]@{
            local_model_endpoint = $config.local_model_endpoint
            result_idle_seconds = $config.result_idle_seconds
            obsidian_models = $config.obsidian_models
            obsidian_knowledge = $config.obsidian_knowledge
        }
        $result.message = 'Monitor settings saved locally.'
    }
}
$result | ConvertTo-Json -Depth 10 -Compress
