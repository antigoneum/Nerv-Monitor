param(
    [switch]$EnableAutostart,
    [switch]$DisableAutostart,
    [switch]$NoPrompt,
    [string]$TaskName = "RemoteSensorPanel Backend"
)

$ErrorActionPreference = "Stop"

function Test-Command {
    param([string]$Name)
    return [bool](Get-Command $Name -ErrorAction SilentlyContinue)
}

function Ensure-WingetPackage {
    param(
        [string]$CommandName,
        [string]$PackageId,
        [string]$DisplayName
    )

    if (Test-Command $CommandName) {
        return
    }

    if (-not (Test-Command "winget")) {
        throw "$DisplayName is required, and winget is not available. Install $DisplayName manually, then re-run this script."
    }

    Write-Host "Installing $DisplayName with winget..."
    winget install --id $PackageId --exact --accept-package-agreements --accept-source-agreements

    if (-not (Test-Command $CommandName)) {
        throw "$DisplayName was installed, but '$CommandName' is still not available in this PowerShell session. Open a new PowerShell window and re-run this script."
    }
}

function Test-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

$projectRoot = Split-Path -Parent $PSScriptRoot
$frontendDir = Join-Path $projectRoot "frontend"
$publishDir = Join-Path $projectRoot "publish"

Set-Location $projectRoot

Ensure-WingetPackage -CommandName "dotnet" -PackageId "Microsoft.DotNet.SDK.8" -DisplayName ".NET 8 SDK"
Ensure-WingetPackage -CommandName "node" -PackageId "OpenJS.NodeJS.LTS" -DisplayName "Node.js LTS"
Ensure-WingetPackage -CommandName "npm" -PackageId "OpenJS.NodeJS.LTS" -DisplayName "npm"

$sdkList = dotnet --list-sdks
if (-not ($sdkList -match "^8\.")) {
    if (-not (Test-Command "winget")) {
        throw ".NET 8 SDK is required, and winget is not available. Installed SDKs:`n$sdkList"
    }

    Write-Host "Installing .NET 8 SDK with winget..."
    winget install --id Microsoft.DotNet.SDK.8 --exact --accept-package-agreements --accept-source-agreements
    $sdkList = dotnet --list-sdks

    if (-not ($sdkList -match "^8\.")) {
        throw ".NET 8 SDK is still unavailable. Open a new PowerShell window and re-run this script. Installed SDKs:`n$sdkList"
    }
}

Write-Host "Installing frontend dependencies..."
Set-Location $frontendDir
if (Test-Path (Join-Path $frontendDir "package-lock.json")) {
    npm ci
} else {
    npm install
}

Write-Host "Building frontend..."
npm run build

Write-Host "Publishing backend..."
Set-Location $projectRoot
dotnet publish $projectRoot\remoteSensorPenal.csproj -c Release -o $publishDir

if ($DisableAutostart) {
    powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $projectRoot "scripts\unregister-backend-autostart.ps1") -TaskName $TaskName
} else {
    if (-not $EnableAutostart -and -not $NoPrompt) {
        $answer = Read-Host "Register backend auto-start at Windows startup? [y/N]"
        if ($answer -match "^(y|yes)$") {
            $EnableAutostart = $true
        }
    }

    if ($EnableAutostart) {
        if (-not (Test-Administrator)) {
            throw "Auto-start registration requires an elevated PowerShell window."
        }

        powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $projectRoot "scripts\register-backend-autostart.ps1") -TaskName $TaskName
    }
}

Write-Host "Starting backend..."
powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $projectRoot "scripts\start-backend.ps1")

Write-Host ""
Write-Host "Deployment complete."
Write-Host "Open http://127.0.0.1:5077/ on this PC, or http://<this-pc-lan-ip>:5077/ from another LAN device."
