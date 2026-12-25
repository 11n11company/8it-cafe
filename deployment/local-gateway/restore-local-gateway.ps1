param(
  [Parameter(Mandatory = $true)][string]$BackupFile,
  [string]$TargetDbName = 'cafe_local_gateway_restore_verify',
  [string]$DbHost = '127.0.0.1',
  [int]$DbPort = 5432,
  [string]$DbUser = 'postgres'
)

$ErrorActionPreference = 'Stop'
if (-not (Test-Path $BackupFile)) { throw "Backup file not found: $BackupFile" }
$shaFile = "$BackupFile.sha256"
if (Test-Path $shaFile) {
  $expected = ((Get-Content $shaFile -TotalCount 1) -split '\s+')[0]
  $actual = (Get-FileHash -Path $BackupFile -Algorithm SHA256).Hash
  if ($expected -ne $actual) { throw "SHA-256 mismatch! Expected $expected, got $actual" }
}

& psql -h $DbHost -p $DbPort -U $DbUser -d postgres -c "DROP DATABASE IF EXISTS `"$TargetDbName`";"
& psql -h $DbHost -p $DbPort -U $DbUser -d postgres -c "CREATE DATABASE `"$TargetDbName`";"
& psql -h $DbHost -p $DbPort -U $DbUser -d $TargetDbName -f $BackupFile
if ($LASTEXITCODE -ne 0) { throw "Restore failed with exit code $LASTEXITCODE" }
Write-Host "Restored and verified backup into '$TargetDbName'."
