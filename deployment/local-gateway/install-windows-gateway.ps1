<#
.SYNOPSIS
  8it Cafe Local POS Gateway — Windows Installer & Lifecycle Manager
.DESCRIPTION
  Supports: install, upgrade, restart, repair, uninstall.
  Uninstalling stops/removes the service & firewall rule WITHOUT erasing financial PostgreSQL data.
#>
param(
  [ValidateSet('install', 'upgrade', 'restart', 'repair', 'uninstall')]
  [string]$Action = 'install',
  [int]$GatewayPort = 5050,
  [string]$DbName = 'cafe_local_gateway',
  [string]$DbHost = '127.0.0.1',
  [int]$DbPort = 5432,
  [string]$DbUser = 'postgres',
  [string]$CloudBaseUrl = 'https://8it-cafe-production.up.railway.app',
  [string]$InstallDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
)

$ErrorActionPreference = 'Stop'
$TaskName = '8itCafeLocalGateway'
$FirewallRuleName = '8it Cafe Local POS Gateway'
$EnvFile = Join-Path $InstallDir '.env.gateway'

function Test-Prerequisites {
  $os = Get-CimInstance Win32_OperatingSystem
  $drive = Get-PSDrive -Name ($InstallDir.Substring(0, 1))
  $freeGb = [math]::Round($drive.Free / 1GB, 2)
  Write-Host "OS: $($os.Caption) ($($os.Version)) | Free disk: $freeGb GB"
  if ($freeGb -lt 2) { throw "Insufficient disk space (< 2 GB free)." }
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw "Node.js is required on PATH." }
  if (-not (Get-Command psql -ErrorAction SilentlyContinue)) { Write-Warning "psql not found on PATH; ensure PostgreSQL 16+ is installed." }
}

function Register-GatewayTask {
  $nodeExe = (Get-Command node).Source
  $scriptPath = Join-Path $InstallDir 'backend\src\gateway\local-gateway.server.js'
  $cmdArgs = "`"$scriptPath`""
  $action = New-ScheduledTaskAction -Execute $nodeExe -Argument $cmdArgs -WorkingDirectory $InstallDir
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -RunLevel Highest -Force | Out-Null
}

switch ($Action) {
  'uninstall' {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Remove-NetFirewallRule -DisplayName $FirewallRuleName -ErrorAction SilentlyContinue
    Write-Host "Gateway service and firewall rule removed. PostgreSQL financial data in '$DbName' was preserved."
    exit 0
  }
  'restart' {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Start-ScheduledTask -TaskName $TaskName
    Write-Host "Gateway service restarted."
    exit 0
  }
  default {
    Test-Prerequisites
    if (-not (Test-Path $EnvFile)) {
      $jwtSecret = [Convert]::ToBase64String((1..48 | ForEach-Object { Get-Random -Maximum 256 }))
      @(
        "RUNTIME_MODE=LOCAL_GATEWAY"
        "NODE_ENV=production"
        "GATEWAY_PORT=$GatewayPort"
        "PORT=$GatewayPort"
        "HOST=0.0.0.0"
        "DB_HOST=$DbHost"
        "DB_PORT=$DbPort"
        "DB_NAME=$DbName"
        "DB_USER=$DbUser"
        "CLOUD_BASE_URL=$CloudBaseUrl"
        "JWT_SECRET=$jwtSecret"
        "ALLOW_PERMANENT_INVOICE_DELETE=false"
      ) | Set-Content -Path $EnvFile -Encoding UTF8
      Write-Host "Created $EnvFile (set DB_PASSWORD and gateway credentials before first cloud sync)."
    }

    Push-Location $InstallDir
    try {
      $env:DB_NAME = $DbName
      $env:DB_HOST = $DbHost
      $env:DB_PORT = "$DbPort"
      $env:DB_USER = $DbUser
      & npm.cmd run db:up
      if ($LASTEXITCODE -ne 0) { throw "Database migration failed." }
      $env:RAYON_NUM_THREADS = '1'
      $env:TOKIO_WORKER_THREADS = '1'
      & npm.cmd run build
      if ($LASTEXITCODE -ne 0) { throw "Frontend build failed." }
    } finally {
      Pop-Location
    }

    New-NetFirewallRule -DisplayName $FirewallRuleName -Direction Inbound -Protocol TCP -LocalPort $GatewayPort -Action Allow -Profile Private -ErrorAction SilentlyContinue | Out-Null
    Register-GatewayTask
    Start-ScheduledTask -TaskName $TaskName

    $lanIp = (Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.InterfaceAlias -notmatch 'Loopback' -and $_.IPAddress -notlike '169.254.*' } | Select-Object -First 1 -ExpandProperty IPAddress)
    Write-Host "Gateway installed & started. Local URL: http://${lanIp}:${GatewayPort}"
    Write-Host "Diagnostics page: http://${lanIp}:${GatewayPort}/gateway/status"
  }
}
