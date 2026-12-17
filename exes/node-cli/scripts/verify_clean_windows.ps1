<#
.SYNOPSIS
Check that a Windows portable archive runs on clean Windows, not only on the build runner.

.DESCRIPTION
GitHub's Windows runners have a current Visual C++ runtime in System32, so `portable_release.py
verify` there cannot notice a release that depends on it. This script extracts the archive and runs
its self-check in Windows Server Core containers matching the runner's Windows build:

1. Negative control (when the release ships Visual C++ runtime DLLs): with those DLLs removed,
   self-check must fail to load a native module, proving the container lacks a usable runtime.
   When the release has ONNX Runtime's Node binding, it must also fail with only the old 14.29
   runtime installed, which that binding cannot use: it fails to initialize or crashes
   (clean-windows-self-check.ps1 lists the accepted signatures). Other native code, such as
   QSMbly's QSMxT, runs on 14.29, so this second control is skipped for releases without it.
2. Without any Visual C++ runtime installed.
3. With the Visual C++ 2015-2019 runtime 14.29 installed.
#>
param([Parameter(Mandatory)][string]$Archive)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$pins = Get-Content -Raw (Join-Path $PSScriptRoot 'clean-windows-inputs.json') | ConvertFrom-Json
$build = [Environment]::OSVersion.Version.Build
$imagePin = $pins.images.PSObject.Properties[[string]$build]
if ($null -eq $imagePin) { throw "No Server Core image is known for Windows build $build" }
$image = $imagePin.Value.image
$vcRuntimeNames = 'msvcp140*.dll', 'vcruntime140*.dll', 'concrt140.dll', 'vccorlib140.dll'

$work = Join-Path ([IO.Path]::GetTempPath()) 'clean-windows'
if (Test-Path $work) { Remove-Item $work -Recurse -Force }
New-Item -ItemType Directory $work | Out-Null
Expand-Archive -LiteralPath $Archive -DestinationPath (Join-Path $work 'release')
$release = @(Get-ChildItem (Join-Path $work 'release') -Directory)
if ($release.Count -ne 1) { throw "Expected one folder in $Archive" }
$name = $release[0].Name

function Invoke-WithRetry([string]$Description, [scriptblock]$Action, [int]$MaxAttempts = 5, [int]$BaseDelaySeconds = 5) {
    for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
        try {
            & $Action
            return
        } catch {
            if ($attempt -eq $MaxAttempts) { throw }
            $delay = $BaseDelaySeconds * $attempt
            "$Description failed (attempt $attempt/$MaxAttempts): $($_.Exception.Message); retrying in $delay s"
            if ($delay -gt 0) { Start-Sleep -Seconds $delay }
        }
    }
}

function Invoke-ProcessWithTimeout(
    [string]$Description,
    [string]$FilePath,
    [string[]]$ArgumentList = @(),
    [int]$TimeoutSeconds = 600,
    [scriptblock]$OnTimeout = $null
) {
    if ($TimeoutSeconds -le 0) { throw 'TimeoutSeconds must be positive' }
    $resolved = Get-Command $FilePath -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = if ($null -ne $resolved) { $resolved.Source } else { $FilePath }
    foreach ($arg in $ArgumentList) {
        [void]$psi.ArgumentList.Add($arg)
    }
    $psi.UseShellExecute = $false
    $process = [System.Diagnostics.Process]::Start($psi)
    if ($null -eq $process) { throw "$Description failed to start" }
    try {
        if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
            if (-not $process.HasExited) {
                try { $process.Kill($true) } catch { try { $process.Kill() } catch {} }
            }
            try { [void]$process.WaitForExit(15000) } catch {}
            if ($null -ne $OnTimeout) {
                & $OnTimeout
            }
            throw "$Description timed out after $TimeoutSeconds s"
        }
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) {
            throw "$Description failed (exit $($process.ExitCode))"
        }
    } finally {
        $process.Dispose()
    }
}

function Wait-DockerDaemon([int]$TimeoutSeconds = 60) {
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    while ($true) {
        $previousErrorAction = $ErrorActionPreference
        try {
            $ErrorActionPreference = 'Continue'
            $global:LASTEXITCODE = 1
            $output = & docker version --format 'Docker {{.Server.Version}} ({{.Server.Os}})' 2>&1
            $code = $global:LASTEXITCODE
        } finally {
            $ErrorActionPreference = $previousErrorAction
        }
        $text = ($output | Out-String).Trim()
        if ($code -eq 0) {
            if ($text) { $text }
            return
        }
        if ([DateTime]::UtcNow -ge $deadline) {
            if ($text) { $text }
            throw 'The Docker daemon is not reachable'
        }
        Start-Sleep -Seconds 2
    }
}

$installerPath = Join-Path $work 'vc_redist_2019.x64.exe'
Invoke-WithRetry 'Download Visual C++ 2019 installer' {
    if (Test-Path -LiteralPath $installerPath) { Remove-Item -LiteralPath $installerPath -Force }
    Invoke-WebRequest -Uri $pins.vc2019.url -OutFile $installerPath -TimeoutSec 120
    $installerHash = (Get-FileHash -LiteralPath $installerPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($installerHash -ne $pins.vc2019.sha256) { throw 'Visual C++ 2019 installer SHA256 mismatch' }
}
$vc2019 = (Get-Item $installerPath).VersionInfo.FileVersion
if ($vc2019 -ne $pins.vc2019.version) { throw "Expected Visual C++ $($pins.vc2019.version), got $vc2019" }
Copy-Item (Join-Path $PSScriptRoot 'clean-windows-self-check.ps1') $work

# Some Windows runner images install Docker with its service stopped.
$service = Get-Service docker -ErrorAction SilentlyContinue
if ($null -eq $service) { throw 'Docker is not installed on this runner; Windows containers are required' }
if ($service.Status -ne 'Running') {
    "Starting the $($service.Name) service ($($service.Status))"
    Start-Service $service.Name
    $service.WaitForStatus('Running', [TimeSpan]::FromMinutes(2))
}
Wait-DockerDaemon
# Bound each docker pull attempt so a stalled MCR layer download retries on a fresh connection
# instead of hanging until the 60-minute job timeout cancels the run.
$dockerPullTimeoutSeconds = 720
Invoke-WithRetry "docker pull $image" {
    Invoke-ProcessWithTimeout "docker pull $image" 'docker' @('pull', $image) $dockerPullTimeoutSeconds {
        'Restarting the docker service after a stalled pull'
        Restart-Service docker -Force
        (Get-Service docker).WaitForStatus('Running', [TimeSpan]::FromMinutes(2))
        Wait-DockerDaemon
    }
} -MaxAttempts 3

function Invoke-Clean([string]$Title, [string]$Folder, [string[]]$Switches) {
    "=== $Title ($image)"
    docker run --rm -v "${work}:C:\clean" $image powershell -NoProfile -ExecutionPolicy Bypass `
        -File C:\clean\clean-windows-self-check.ps1 -Release "C:\clean\$Folder\$name" @Switches
    if ($LASTEXITCODE -ne 0) { throw "$Title failed" }
}

$shipped = @(Get-ChildItem $release[0].FullName -Recurse -File -Include $vcRuntimeNames)
if ($shipped.Count -gt 0) {
    Copy-Item (Join-Path $work 'release') (Join-Path $work 'control') -Recurse
    Get-ChildItem (Join-Path $work "control\$name") -Recurse -File -Include $vcRuntimeNames | Remove-Item
    Invoke-Clean 'Negative control: release without its Visual C++ runtime' 'control' @('-ExpectFailure')
    $binding = @(Get-ChildItem (Join-Path $work "control\$name") -Recurse -File -Filter 'onnxruntime_binding.node')
    if ($binding.Count -gt 0) {
        Invoke-Clean 'Negative control: release with only the old system runtime' 'control' @('-InstallVc2019', '-ExpectFailure')
    } else {
        'The release has no ONNX Runtime Node binding, which is what needs a runtime newer than 14.29; skipping the old-runtime negative control'
    }
} else {
    'The release ships no Visual C++ runtime DLLs; skipping the negative control'
}
Invoke-Clean 'Clean Windows without a Visual C++ runtime' 'release' @()
Invoke-Clean "Clean Windows with the Visual C++ runtime $vc2019" 'release' @('-InstallVc2019')
"PASS clean Windows self-check for $name"
