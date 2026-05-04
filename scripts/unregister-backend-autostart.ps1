param(
    [string]$TaskName = "RemoteSensorPanel Backend"
)

$ErrorActionPreference = "Stop"

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Removed startup task '$TaskName'."
    exit 0
}

Write-Host "Startup task '$TaskName' was not found."
