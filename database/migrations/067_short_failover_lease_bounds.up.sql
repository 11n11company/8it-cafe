-- Migration 067: Allow 20-second bounded failover leases (20..900s)
-- Does NOT retroactively alter existing outlet failover_lease_seconds or active cloud_writer_lease_until.

BEGIN;

DO $$
DECLARE
  c_name text;
BEGIN
  FOR c_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'outlet_hybrid_configs'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%failover_lease_seconds%'
  LOOP
    EXECUTE format('ALTER TABLE outlet_hybrid_configs DROP CONSTRAINT %I', c_name);
  END LOOP;
END $$;

ALTER TABLE outlet_hybrid_configs
  ADD CONSTRAINT outlet_hybrid_configs_failover_lease_seconds_check
  CHECK (failover_lease_seconds BETWEEN 20 AND 900);

COMMIT;
