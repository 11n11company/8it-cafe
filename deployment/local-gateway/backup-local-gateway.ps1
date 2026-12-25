param(
  [string]$DbName = 'cafe_local_gateway',
  [string]$DbHost = '127.0.0.1',
  [int]$DbPort = 5432,
  [string]$DbUser = 'postgres',
  [string]$BackupDir = 'C:\8it-cafe-gateway-backups'
)

$ErrorActionPreference = 'Stop'
if (-not (Test-Path $BackupDir)) { New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null }
$ts = Get-Date -Format 'yyyyMMdd-HHmmss'
$outFile = Join-Path $BackupDir "gateway-${DbName}-${ts}.sql"

& pg_dump -h $DbHost -p $DbPort -U $DbUser -d $DbName -f $outFile
if ($LASTEXITCODE -ne 0) { throw "pg_dump failed with exit code $LASTEXITCODE" }

$hash = (Get-FileHash -Path $outFile -Algorithm SHA256).Hash
"$hash  $(Split-Path $outFile -Leaf)" | Set-Content -Path "$outFile.sha256" -Encoding ASCII
Write-Host "Backup created: $outFile (SHA-256: $hash)"
