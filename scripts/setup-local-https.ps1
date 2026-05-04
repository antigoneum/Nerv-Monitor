param(
    [string]$IpAddress,
    [string]$DnsName = "remote-sensor-panel.local",
    [string]$Password = "changeit"
)

$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$certDir = Join-Path $projectRoot "certs"
$rootSubject = "CN=RemoteSensorPanel Local Root CA"
$serverSubject = "CN=$DnsName"
$pfxPath = Join-Path $certDir "remote-sensor-panel.pfx"
$cerPath = Join-Path $certDir "remote-sensor-panel-root-ca.cer"
$appSettingsDevPath = Join-Path $projectRoot "appsettings.Development.json"

if (-not $IpAddress) {
    $candidateIps = Get-CimInstance Win32_NetworkAdapterConfiguration |
        Where-Object { $_.IPEnabled -and $_.IPAddress } |
        ForEach-Object { $_.IPAddress } |
        Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' -and $_ -notmatch '^127\.' }

    $IpAddress = $candidateIps | Select-Object -First 1
}

if (-not $IpAddress) {
    throw "Unable to determine a LAN IPv4 address automatically. Re-run with -IpAddress <your-lan-ip>."
}

New-Item -ItemType Directory -Force -Path $certDir | Out-Null

$existingServer = Get-ChildItem Cert:\CurrentUser\My |
    Where-Object { $_.Subject -eq $serverSubject } |
    Select-Object -First 1

if ($existingServer) {
    Remove-Item -LiteralPath $existingServer.PSPath -Force
}

$rootCert = Get-ChildItem Cert:\CurrentUser\Root |
    Where-Object { $_.Subject -eq $rootSubject } |
    Select-Object -First 1

if (-not $rootCert) {
    $rootCert = New-SelfSignedCertificate `
        -Type Custom `
        -Subject $rootSubject `
        -KeyAlgorithm RSA `
        -KeyLength 2048 `
        -HashAlgorithm sha256 `
        -CertStoreLocation "Cert:\CurrentUser\My" `
        -KeyExportPolicy Exportable `
        -KeyUsageProperty Sign `
        -KeyUsage CertSign, CRLSign, DigitalSignature `
        -TextExtension @("2.5.29.19={critical}{text}ca=true&pathlength=1")

    $rootStore = New-Object System.Security.Cryptography.X509Certificates.X509Store("Root", "CurrentUser")
    $rootStore.Open("ReadWrite")
    $rootStore.Add($rootCert)
    $rootStore.Close()
}

$serverCert = New-SelfSignedCertificate `
    -Type Custom `
    -Subject $serverSubject `
    -Signer $rootCert `
    -CertStoreLocation "Cert:\CurrentUser\My" `
    -KeyAlgorithm RSA `
    -KeyLength 2048 `
    -HashAlgorithm sha256 `
    -KeyExportPolicy Exportable `
    -TextExtension @(
        "2.5.29.37={text}1.3.6.1.5.5.7.3.1",
        "2.5.29.17={text}DNS=$DnsName&IPAddress=$IpAddress"
    )

$securePassword = ConvertTo-SecureString -String $Password -AsPlainText -Force

Export-PfxCertificate `
    -Cert $serverCert `
    -FilePath $pfxPath `
    -Password $securePassword `
    -Force | Out-Null

Export-Certificate `
    -Cert $rootCert `
    -FilePath $cerPath `
    -Force | Out-Null

$config = @{
    Logging = @{
        LogLevel = @{
            Default = "Information"
            "Microsoft.AspNetCore" = "Warning"
        }
    }
    RemotePanel = @{
        HttpPort = 5077
        HttpsPort = 5078
        HttpsCertificatePath = "certs/remote-sensor-panel.pfx"
        HttpsCertificatePassword = $Password
    }
}

$config | ConvertTo-Json -Depth 10 | Set-Content -Path $appSettingsDevPath -Encoding UTF8

Write-Host ""
Write-Host "Local HTTPS setup complete." -ForegroundColor Green
Write-Host "LAN IP: $IpAddress"
Write-Host "DNS Name: $DnsName"
Write-Host "PFX: $pfxPath"
Write-Host "Root CA: $cerPath"
Write-Host ""
Write-Host "Next steps:" -ForegroundColor Yellow
Write-Host "1. Add '$DnsName' -> $IpAddress to your PC/Android hosts or DNS if you want to use the DNS name."
Write-Host "2. Install '$cerPath' on your Android device and trust it for browsing if required by your ROM/browser."
Write-Host "3. Start the backend, then open https://$IpAddress:5078/ or https://$DnsName:5078/."
