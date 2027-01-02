-- Rollback Migration 067: Restore 60..900s failover lease bounds

BEGIN;

ALTER TABLE outlet_hybrid_configs
  DROP CONSTRAINT IF EXISTS outlet_hybrid_configs_failover_lease_seconds_check;

ALTER TABLE outlet_hybrid_configs
  ADD CONSTRAINT outlet_hybrid_configs_failover_lease_seconds_check
  CHECK (failover_lease_seconds BETWEEN 60 AND 900) NOT VALID;

COMMIT;
