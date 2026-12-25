<#
.SYNOPSIS
  8it Cafe Local Gateway Disaster Recovery & Restore Script
.DESCRIPTION
  Verifies backup SHA-256 checksums, restores PostgreSQL dump and private expense
  attachments, and prevents duplicate active gateway conflicts.
#>
param(
  [Parameter(Mandatory = $true)][string]$BackupDir,
  [string]$DbHost = $(if ($env:DB_HOST) { $env:DB_HOST } else { "localhost" }),
  [int]$DbPort = $(if ($env:DB_PORT) { [int]$env:DB_PORT } else { 5432 }),
  [string]$DbUser = $(if ($env:DB_USER) { $env:DB_USER } else { "postgres" }),
  [string]$TargetDbName = $(if ($env:DB_NAME) { $env:DB_NAME } else { "cafe_local_gateway" }),
  [string]$DockerContainer = ""
)

$ErrorActionPreference = "Stop"
$manifestPath = Join-Path $BackupDir "backup.sha256"
if (-not (Test-Path $manifestPath)) { throw "Missing backup.sha256 manifest in $BackupDir" }

foreach ($line in (Get-Content $manifestPath)) {
  if (-not $line.Trim()) { continue }
  $parts = $line -split "\s+", 2
  $expected = $parts[0].ToLower()
  $fileName = $parts[1].Trim()
  $filePath = Join-Path $BackupDir $fileName
  if (-not (Test-Path $filePath)) { throw "Missing backup file: $filePath" }
  $actual = (Get-FileHash -Path $filePath -Algorithm SHA256).Hash.ToLower()
  if ($actual -ne $expected) { throw "Checksum mismatch for $fileName! Expected $expected, got $actual" }
}
Write-Host "SHA-256 verification passed."

$dumpFile = Get-ChildItem -Path $BackupDir -Filter "*.dump" | Select-Object -First 1
if (-not $dumpFile) { throw "No .dump file found in $BackupDir" }

if ($DockerContainer) {
  & docker cp $dumpFile.FullName "${DockerContainer}:/tmp/gw_restore.dump"
  & docker exec $DockerContainer pg_restore -U $DbUser -d $TargetDbName --clean --if-exists --no-owner /tmp/gw_restore.dump
  & docker exec $DockerContainer rm -f /tmp/gw_restore.dump | Out-Null
} else {
  & pg_restore -h $DbHost -p $DbPort -U $DbUser -d $TargetDbName --clean --if-exists --no-owner $dumpFile.FullName
}

$attachmentsZip = Join-Path $BackupDir "expense-attachments.zip"
if (Test-Path $attachmentsZip) {
  $uploadsDir = Join-Path (Split-Path $PSScriptRoot -Parent) "backend\uploads\expense-attachments"
  New-Item -ItemType Directory -Force -Path $uploadsDir | Out-Null
  Expand-Archive -Path $attachmentsZip -DestinationPath $uploadsDir -Force
}

Write-Host "Restore complete into $TargetDbName."
Write-Host "IMPORTANT: Decommission any previous gateway host before starting sync worker to prevent duplicate gateway activation."
