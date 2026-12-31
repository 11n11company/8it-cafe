-- Migration 063: Online-First Authority Modes (CLOUD_PRIMARY / LOCAL_FAILOVER),
-- Expiring Exclusive-Writer Leases, and Durable Incremental Operational Replication

BEGIN;

ALTER TABLE outlet_hybrid_configs
  DROP CONSTRAINT IF EXISTS outlet_hybrid_configs_authority_mode_check;

ALTER TABLE outlet_hybrid_configs
  ADD CONSTRAINT outlet_hybrid_configs_authority_mode_check
  CHECK (authority_mode IN (
    'CLOUD_ONLY',
    'CLOUD_PRIMARY',
    'PROVISIONING',
    'LOCAL_FAILOVER',
    'HYBRID_ACTIVE',
    'SUSPENDED',
    'RECOVERY_REQUIRED'
  ));

ALTER TABLE outlet_hybrid_configs
  ADD COLUMN IF NOT EXISTS failover_lease_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS failover_lease_seconds INT NOT NULL DEFAULT 180
    CHECK (failover_lease_seconds BETWEEN 60 AND 900),
  ADD COLUMN IF NOT EXISTS cloud_writer_lease_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_replica_seq BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_replica_acked_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS hybrid_replica_changes (
  replica_seq BIGSERIAL PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  outlet_id UUID REFERENCES stock_locations(id) ON DELETE CASCADE,
  entity_type VARCHAR(48) NOT NULL,
  entity_id TEXT NOT NULL,
  op VARCHAR(16) NOT NULL DEFAULT 'UPSERT' CHECK (op IN ('UPSERT', 'DELETE')),
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_tx_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_hybrid_replica_changes_company_seq
  ON hybrid_replica_changes (company_id, replica_seq ASC);

CREATE INDEX IF NOT EXISTS idx_hybrid_replica_changes_entity
  ON hybrid_replica_changes (company_id, entity_type, entity_id);

COMMIT;
