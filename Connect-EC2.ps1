$ErrorActionPreference = 'Stop'
$bridgeDir = Join-Path $env:LOCALAPPDATA 'EGK SRT Switcher'
$bridgeConfig = Join-Path $bridgeDir 'ec2-bridge.json'
if (-not (Get-Command ssh.exe -ErrorAction SilentlyContinue)) {
    throw 'Windows OpenSSH Client is required.'
}

function Read-Value([string]$prompt, [string]$defaultValue) {
    if ($defaultValue) {
        $value = Read-Host "$prompt [$defaultValue]"
    } else {
        $value = Read-Host $prompt
    }
    if ([string]::IsNullOrWhiteSpace($value)) { return $defaultValue }
    return $value.Trim()
}

$saved = @{}
if (Test-Path -LiteralPath $bridgeConfig) {
    $previous = Get-Content -LiteralPath $bridgeConfig -Raw | ConvertFrom-Json
    $saved = @{
        HostName = $previous.HostName; Login = $previous.Login; KeyFile = $previous.KeyFile
        SshPort = $previous.SshPort; ObsPort = $previous.ObsPort
    }
}
$ec2Host = Read-Value 'EC2 hostname or public IPv4' $saved.HostName
if ($ec2Host -notmatch '^[A-Za-z0-9][A-Za-z0-9.-]*$') { throw 'Enter an EC2 hostname or IPv4 address.' }
$login = Read-Value 'EC2 SSH username' $(if ($saved.Login) { $saved.Login } else { 'ec2-user' })
if ($login -notmatch '^[a-zA-Z0-9_-]+$') { throw 'Invalid SSH username.' }
[string]$keyFile = Read-Value 'SSH private key path (blank = default SSH keys)' $saved.KeyFile
$keyFile = $keyFile.Trim('"')
if ($keyFile -and -not (Test-Path -LiteralPath $keyFile -PathType Leaf)) { throw 'SSH key file not found.' }
$sshPort = [int](Read-Value 'EC2 SSH port' $(if ($saved.SshPort) { $saved.SshPort } else { '22' }))
$obsPort = [int](Read-Value 'OBS WebSocket port on this PC' $(if ($saved.ObsPort) { $saved.ObsPort } else { '4455' }))
if ($sshPort -lt 1 -or $sshPort -gt 65535 -or $obsPort -lt 1 -or $obsPort -gt 65535) { throw 'Invalid port.' }

$mapDir = Join-Path $env:PUBLIC 'Documents\EGK-SRT-Switcher'
New-Item -ItemType Directory -Path $mapDir -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'public\map-frame.png') -Destination (Join-Path $mapDir 'map-frame.png') -Force
New-Item -ItemType Directory -Path $bridgeDir -Force | Out-Null
@{ HostName=$ec2Host; Login=$login; KeyFile=$keyFile; SshPort=$sshPort; ObsPort=$obsPort } |
    ConvertTo-Json | Set-Content -LiteralPath $bridgeConfig -Encoding UTF8

$sshArgs = @('-N', '-T', '-p', [string]$sshPort, '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3',
    '-R', "127.0.0.1:17745:127.0.0.1:$obsPort",
    '-L', '127.0.0.1:17744:127.0.0.1:17744')
if ($keyFile) { $sshArgs += @('-i', $keyFile) }
$sshArgs += "$login@$ec2Host"

Write-Host ''
Write-Host 'Keep this window open while switching.'
Write-Host 'Open http://127.0.0.1:17744/ after SSH connects.'
Write-Host 'OBS connection port in the web panel: 17745'
Write-Host "OBS map frame: $(Join-Path $mapDir 'map-frame.png')"
while ($true) {
    $started = Get-Date
    & ssh.exe @sshArgs
    $exitCode = $LASTEXITCODE
    if ($exitCode -eq 0) { break }
    if (((Get-Date) - $started).TotalSeconds -lt 5) {
        Write-Host 'SSH did not stay connected. Check the EC2 address, key and port availability.'
        break
    }
    Write-Host 'SSH disconnected. Reconnecting in 5 seconds...'
    Start-Sleep -Seconds 5
}
