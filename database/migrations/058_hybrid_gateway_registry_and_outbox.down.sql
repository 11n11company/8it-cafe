-- Migration 058 Down: Revert Hybrid Gateway Registry, Outbox & Sync Foundation

BEGIN;

DROP INDEX IF EXISTS idx_print_jobs_ownership;
ALTER TABLE print_jobs
    DROP COLUMN IF EXISTS manual_reprint_of_job_id,
    DROP COLUMN IF EXISTS local_status,
    DROP COLUMN IF EXISTS ownership_mode,
    DROP COLUMN IF EXISTS local_print_job_id,
    DROP COLUMN IF EXISTS origin_gateway_id;

DROP TABLE IF EXISTS offline_staff_authorizations;
DROP TABLE IF EXISTS sync_conflicts;
DROP TABLE IF EXISTS sync_checkpoints;
DROP TABLE IF EXISTS sync_applied_operations;
DROP TABLE IF EXISTS sync_outbox;
DROP TABLE IF EXISTS hybrid_gateway_enrollments;
DROP TABLE IF EXISTS outlet_hybrid_configs;
DROP INDEX IF EXISTS uq_hybrid_gateways_one_active_per_outlet;
DROP INDEX IF EXISTS idx_hybrid_gateways_company_outlet;
DROP TABLE IF EXISTS hybrid_gateways;

COMMIT;
