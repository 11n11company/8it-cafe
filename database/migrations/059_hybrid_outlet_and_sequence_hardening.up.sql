-- Migration 059: Dedicated Restaurant Outlets, Multi-Location Support & Gateway Local State
-- Description:
--   1. Introduces dedicated `outlets` table separating restaurant outlets from `stock_locations` inventory stores.
--   2. Links `stock_locations.outlet_id -> outlets(id)` so one outlet can own multiple inventory locations.
--   3. Backfills `outlets` from existing `stock_locations` (preserving UUIDs) and `companies`.
--   4. Re-points hybrid gateway/sync outlet_id FKs to `outlets(id)`.
--   5. Adds `provisioning_snapshots` and `local_gateway_state` for local gateway initialization & recovery.

BEGIN;

CREATE TABLE IF NOT EXISTS outlets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    code VARCHAR(50) NOT NULL,
    name VARCHAR(120) NOT NULL,
    is_default BOOLEAN NOT NULL DEFAULT FALSE,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT uq_outlets_company_code UNIQUE (company_id, code)
);

CREATE INDEX IF NOT EXISTS idx_outlets_company ON outlets (company_id, is_active);

ALTER TABLE stock_locations
    ADD COLUMN IF NOT EXISTS outlet_id UUID REFERENCES outlets(id) ON DELETE SET NULL;

-- Seed outlets for existing stock_locations (preserving UUIDs for 058 compatibility)
INSERT INTO outlets (id, company_id, code, name, is_default, is_active)
SELECT id, company_id, code, name, is_default, is_active
FROM stock_locations
ON CONFLICT (company_id, code) DO NOTHING;

UPDATE stock_locations sl
SET outlet_id = o.id
FROM outlets o
WHERE o.company_id = sl.company_id AND o.code = sl.code AND sl.outlet_id IS NULL;

-- Ensure every company has at least one default outlet
INSERT INTO outlets (company_id, code, name, is_default, is_active)
SELECT c.id, 'MAIN', COALESCE(c.trade_name, c.legal_name, 'Main Outlet'), TRUE, TRUE
FROM companies c
WHERE NOT EXISTS (SELECT 1 FROM outlets o WHERE o.company_id = c.id);

-- Re-point hybrid tables outlet_id FKs from stock_locations to outlets
ALTER TABLE hybrid_gateways DROP CONSTRAINT IF EXISTS hybrid_gateways_outlet_id_fkey;
ALTER TABLE hybrid_gateways ADD CONSTRAINT hybrid_gateways_outlet_id_fkey
    FOREIGN KEY (outlet_id) REFERENCES outlets(id) ON DELETE CASCADE;

ALTER TABLE outlet_hybrid_configs DROP CONSTRAINT IF EXISTS outlet_hybrid_configs_outlet_id_fkey;
ALTER TABLE outlet_hybrid_configs ADD CONSTRAINT outlet_hybrid_configs_outlet_id_fkey
    FOREIGN KEY (outlet_id) REFERENCES outlets(id) ON DELETE CASCADE;

ALTER TABLE hybrid_gateway_enrollments DROP CONSTRAINT IF EXISTS hybrid_gateway_enrollments_outlet_id_fkey;
ALTER TABLE hybrid_gateway_enrollments ADD CONSTRAINT hybrid_gateway_enrollments_outlet_id_fkey
    FOREIGN KEY (outlet_id) REFERENCES outlets(id) ON DELETE CASCADE;

ALTER TABLE sync_outbox DROP CONSTRAINT IF EXISTS sync_outbox_outlet_id_fkey;
ALTER TABLE sync_outbox ADD CONSTRAINT sync_outbox_outlet_id_fkey
    FOREIGN KEY (outlet_id) REFERENCES outlets(id) ON DELETE RESTRICT;

ALTER TABLE sync_applied_operations DROP CONSTRAINT IF EXISTS sync_applied_operations_outlet_id_fkey;
ALTER TABLE sync_applied_operations ADD CONSTRAINT sync_applied_operations_outlet_id_fkey
    FOREIGN KEY (outlet_id) REFERENCES outlets(id) ON DELETE RESTRICT;

ALTER TABLE sync_checkpoints DROP CONSTRAINT IF EXISTS sync_checkpoints_outlet_id_fkey;
ALTER TABLE sync_checkpoints ADD CONSTRAINT sync_checkpoints_outlet_id_fkey
    FOREIGN KEY (outlet_id) REFERENCES outlets(id) ON DELETE CASCADE;

ALTER TABLE sync_conflicts DROP CONSTRAINT IF EXISTS sync_conflicts_outlet_id_fkey;
ALTER TABLE sync_conflicts ADD CONSTRAINT sync_conflicts_outlet_id_fkey
    FOREIGN KEY (outlet_id) REFERENCES outlets(id) ON DELETE CASCADE;

ALTER TABLE offline_staff_authorizations DROP CONSTRAINT IF EXISTS offline_staff_authorizations_outlet_id_fkey;
ALTER TABLE offline_staff_authorizations ADD CONSTRAINT offline_staff_authorizations_outlet_id_fkey
    FOREIGN KEY (outlet_id) REFERENCES outlets(id) ON DELETE CASCADE;

-- Provisioning snapshot audit & checksum tracking
CREATE TABLE IF NOT EXISTS provisioning_snapshots (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    outlet_id UUID NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
    gateway_id UUID REFERENCES hybrid_gateways(id) ON DELETE SET NULL,
    config_version BIGINT NOT NULL,
    schema_version VARCHAR(32) NOT NULL,
    snapshot_sha256 VARCHAR(64) NOT NULL,
    record_counts JSONB NOT NULL DEFAULT '{}'::jsonb,
    status VARCHAR(20) NOT NULL DEFAULT 'STARTED'
        CHECK (status IN ('STARTED', 'COMPLETED', 'FAILED')),
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    completed_at TIMESTAMPTZ
);

-- Local gateway runtime state (populated only on local gateway databases)
CREATE TABLE IF NOT EXISTS local_gateway_state (
    id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    gateway_id UUID NOT NULL,
    company_id UUID NOT NULL,
    outlet_id UUID NOT NULL,
    gateway_name VARCHAR(120) NOT NULL,
    cloud_base_url TEXT NOT NULL,
    authority_generation BIGINT NOT NULL DEFAULT 1,
    invoice_series_prefix VARCHAR(16),
    last_config_version BIGINT NOT NULL DEFAULT 0,
    last_applied_snapshot_sha256 VARCHAR(64),
    last_provisioned_at TIMESTAMPTZ,
    last_sync_at TIMESTAMPTZ,
    last_backup_at TIMESTAMPTZ,
    last_backup_path TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

COMMIT;
