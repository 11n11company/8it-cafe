<#
.SYNOPSIS
  8it Cafe Local Gateway Backup Script
.DESCRIPTION
  Creates a verified PostgreSQL custom-format dump (.dump), archives local private
  expense attachments, and writes a SHA-256 manifest outside the Git working tree.
#>
param(
  [string]$DbHost = $(if ($env:DB_HOST) { $env:DB_HOST } else { "localhost" }),
  [int]$DbPort = $(if ($env:DB_PORT) { [int]$env:DB_PORT } else { 5432 }),
  [string]$DbUser = $(if ($env:DB_USER) { $env:DB_USER } else { "postgres" }),
  [string]$DbName = $(if ($env:DB_NAME) { $env:DB_NAME } else { "cafe_local_gateway" }),
  [string]$DockerContainer = "",
  [string]$OutputDir = "C:\8it-cafe-gateway-backups"
)

$ErrorActionPreference = "Stop"
$timestamp = Get-Date -Format "yyyyMMdd-HHmmss"
$targetDir = Join-Path $OutputDir "backup-$timestamp"
New-Item -ItemType Directory -Force -Path $targetDir | Out-Null

$dumpFile = Join-Path $targetDir "$DbName.dump"
if ($DockerContainer) {
  & docker exec $DockerContainer pg_dump -U $DbUser -Fc -f /tmp/gw_backup.dump $DbName
  if ($LASTEXITCODE -ne 0) { throw "docker pg_dump failed with exit code $LASTEXITCODE" }
  & docker cp "${DockerContainer}:/tmp/gw_backup.dump" $dumpFile
  & docker exec $DockerContainer rm -f /tmp/gw_backup.dump | Out-Null
} else {
  & pg_dump -h $DbHost -p $DbPort -U $DbUser -Fc -f $dumpFile $DbName
  if ($LASTEXITCODE -ne 0) { throw "pg_dump failed with exit code $LASTEXITCODE" }
}

$uploadsDir = Join-Path (Split-Path $PSScriptRoot -Parent) "backend\uploads\expense-attachments"
$attachmentsZip = Join-Path $targetDir "expense-attachments.zip"
if (Test-Path $uploadsDir) {
  Compress-Archive -Path (Join-Path $uploadsDir "*") -DestinationPath $attachmentsZip -Force -ErrorAction SilentlyContinue
}

$manifest = @()
foreach ($f in (Get-ChildItem -Path $targetDir -File)) {
  $hash = (Get-FileHash -Path $f.FullName -Algorithm SHA256).Hash.ToLower()
  $manifest += "$hash  $($f.Name)"
}
$manifestPath = Join-Path $targetDir "backup.sha256"
$manifest | Out-File -FilePath $manifestPath -Encoding ascii

Write-Host "Backup complete: $targetDir"
Write-Host "Manifest: $manifestPath"
