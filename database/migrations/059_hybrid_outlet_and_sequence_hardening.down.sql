-- Migration 059 Down: Revert outlets separation and local gateway state tables

BEGIN;

DROP TABLE IF EXISTS local_gateway_state;
DROP TABLE IF EXISTS provisioning_snapshots;

ALTER TABLE offline_staff_authorizations DROP CONSTRAINT IF EXISTS offline_staff_authorizations_outlet_id_fkey;
ALTER TABLE offline_staff_authorizations ADD CONSTRAINT offline_staff_authorizations_outlet_id_fkey
    FOREIGN KEY (outlet_id) REFERENCES stock_locations(id) ON DELETE CASCADE;

ALTER TABLE sync_conflicts DROP CONSTRAINT IF EXISTS sync_conflicts_outlet_id_fkey;
ALTER TABLE sync_conflicts ADD CONSTRAINT sync_conflicts_outlet_id_fkey
    FOREIGN KEY (outlet_id) REFERENCES stock_locations(id) ON DELETE CASCADE;

ALTER TABLE sync_checkpoints DROP CONSTRAINT IF EXISTS sync_checkpoints_outlet_id_fkey;
ALTER TABLE sync_checkpoints ADD CONSTRAINT sync_checkpoints_outlet_id_fkey
    FOREIGN KEY (outlet_id) REFERENCES stock_locations(id) ON DELETE CASCADE;

ALTER TABLE sync_applied_operations DROP CONSTRAINT IF EXISTS sync_applied_operations_outlet_id_fkey;
ALTER TABLE sync_applied_operations ADD CONSTRAINT sync_applied_operations_outlet_id_fkey
    FOREIGN KEY (outlet_id) REFERENCES stock_locations(id) ON DELETE RESTRICT;

ALTER TABLE sync_outbox DROP CONSTRAINT IF EXISTS sync_outbox_outlet_id_fkey;
ALTER TABLE sync_outbox ADD CONSTRAINT sync_outbox_outlet_id_fkey
    FOREIGN KEY (outlet_id) REFERENCES stock_locations(id) ON DELETE RESTRICT;

ALTER TABLE hybrid_gateway_enrollments DROP CONSTRAINT IF EXISTS hybrid_gateway_enrollments_outlet_id_fkey;
ALTER TABLE hybrid_gateway_enrollments ADD CONSTRAINT hybrid_gateway_enrollments_outlet_id_fkey
    FOREIGN KEY (outlet_id) REFERENCES stock_locations(id) ON DELETE CASCADE;

ALTER TABLE outlet_hybrid_configs DROP CONSTRAINT IF EXISTS outlet_hybrid_configs_outlet_id_fkey;
ALTER TABLE outlet_hybrid_configs ADD CONSTRAINT outlet_hybrid_configs_outlet_id_fkey
    FOREIGN KEY (outlet_id) REFERENCES stock_locations(id) ON DELETE CASCADE;

ALTER TABLE hybrid_gateways DROP CONSTRAINT IF EXISTS hybrid_gateways_outlet_id_fkey;
ALTER TABLE hybrid_gateways ADD CONSTRAINT hybrid_gateways_outlet_id_fkey
    FOREIGN KEY (outlet_id) REFERENCES stock_locations(id) ON DELETE CASCADE;

ALTER TABLE stock_locations DROP COLUMN IF EXISTS outlet_id;
DROP INDEX IF EXISTS idx_outlets_company;
DROP TABLE IF EXISTS outlets;

COMMIT;
