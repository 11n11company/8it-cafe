BEGIN;

DROP TABLE IF EXISTS hybrid_replica_changes;

ALTER TABLE outlet_hybrid_configs
  DROP COLUMN IF EXISTS last_replica_acked_at,
  DROP COLUMN IF EXISTS last_replica_seq,
  DROP COLUMN IF EXISTS cloud_writer_lease_until,
  DROP COLUMN IF EXISTS failover_lease_seconds,
  DROP COLUMN IF EXISTS failover_lease_enabled;

ALTER TABLE outlet_hybrid_configs
  DROP CONSTRAINT IF EXISTS outlet_hybrid_configs_authority_mode_check;

ALTER TABLE outlet_hybrid_configs
  ADD CONSTRAINT outlet_hybrid_configs_authority_mode_check
  CHECK (authority_mode IN ('CLOUD_ONLY', 'PROVISIONING', 'HYBRID_ACTIVE', 'SUSPENDED', 'RECOVERY_REQUIRED'));

COMMIT;
