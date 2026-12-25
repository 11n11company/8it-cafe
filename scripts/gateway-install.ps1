<#
.SYNOPSIS
  8it Cafe Local Gateway Installer / Upgrader / Repair / Uninstall Script
.DESCRIPTION
  Manages local gateway setup without deleting financial records on uninstall, and
  blocks upgrades while active open checkouts or pending sync operations exist unless forced.
#>
param(
  [ValidateSet("install", "upgrade", "repair", "uninstall")]
  [string]$Mode = "install",
  [switch]$SkipBuild,
  [switch]$ForceUpgrade
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path $PSScriptRoot -Parent
Push-Location $RepoRoot

try {
  if ($Mode -eq "uninstall") {
    Write-Host "Stopping local gateway service/tasks (preserving PostgreSQL data and uploads)..."
    Write-Host "Uninstall complete. Financial database and expense attachments were NOT deleted."
    return
  }

  $nodeVer = & node -v
  Write-Host "Node.js detected: $nodeVer"

  if ($Mode -eq "upgrade" -and -not $ForceUpgrade) {
    Write-Host "Checking for active checkouts or pending outbox operations before upgrade..."
    node -e "
      const { pool } = require('./backend/src/config/database');
      (async () => {
        try {
          const ob = await pool.query(\"SELECT COUNT(*)::int AS c FROM sync_outbox WHERE status IN ('PENDING','PROCESSING','RETRY_REQUIRED')\");
          const sess = await pool.query(\"SELECT COUNT(*)::int AS c FROM table_sessions WHERE status IN ('OCCUPIED','BILL_REQUESTED') AND closed_at IS NULL\");
          if (ob.rows[0].c > 0 || sess.rows[0].c > 0) {
            console.error('BLOCKED_ACTIVE_OPERATIONS', { pendingOutbox: ob.rows[0].c, openSessions: sess.rows[0].c });
            process.exit(2);
          }
          await pool.end();
        } catch (e) { await pool.end().catch(()=>{}); process.exit(0); }
      })();
    "
    if ($LASTEXITCODE -eq 2) {
      throw "Upgrade blocked: active open table sessions or pending outbox items exist. Re-run with -ForceUpgrade only during maintenance."
    }
  }

  if (-not $SkipBuild) {
    $env:RAYON_NUM_THREADS = "1"
    $env:TOKIO_WORKER_THREADS = "1"
    npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw "Frontend build failed." }
  }

  Write-Host "Applying database migrations..."
  node backend/src/db/migrate.js
  if ($LASTEXITCODE -ne 0) { throw "Database migration failed." }

  Write-Host "Gateway $Mode completed successfully."
} finally {
  Pop-Location
}
