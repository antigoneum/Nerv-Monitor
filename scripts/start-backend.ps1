param()

$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$processName = "remoteSensorPenal"
$publishExe = Join-Path $projectRoot "publish\remoteSensorPenal.exe"

$existing = Get-Process -Name $processName -ErrorAction SilentlyContinue | Select-Object -First 1
if ($existing) {
    Write-Host "Backend already running with PID $($existing.Id)."
    exit 0
}

if (Test-Path $publishExe) {
    $exe = Get-Item $publishExe
} else {
    $exe = Get-ChildItem -Path (Join-Path $projectRoot "bin") -Recurse -Filter "remoteSensorPenal.exe" |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 1
}

if (-not $exe) {
    throw "No built backend executable found. Run scripts\\deploy.ps1 first."
}

Set-Location $exe.DirectoryName
Start-Process -FilePath $exe.FullName -WorkingDirectory $exe.DirectoryName -WindowStyle Hidden
Write-Host "Backend started from '$($exe.FullName)'."
