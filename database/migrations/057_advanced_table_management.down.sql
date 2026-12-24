-- Rollback Migration 057: Advanced Table Management & Consolidated Billing

BEGIN;

DELETE FROM role_permissions
WHERE permission_id IN (
    SELECT id FROM permissions
    WHERE code IN ('table:merge', 'table:transfer', 'table:combine_bill_request', 'table:combine_checkout')
);

DELETE FROM permissions
WHERE code IN ('table:merge', 'table:transfer', 'table:combine_bill_request', 'table:combine_checkout');

DROP TABLE IF EXISTS table_operation_history;
DROP TABLE IF EXISTS consolidated_invoice_sessions;

ALTER TABLE invoices
    DROP COLUMN IF EXISTS consolidated_label,
    DROP COLUMN IF EXISTS is_consolidated;

DROP TABLE IF EXISTS combined_bill_requests;

DROP INDEX IF EXISTS idx_table_sessions_dining_group;
ALTER TABLE table_sessions DROP COLUMN IF EXISTS dining_group_id;

DROP TABLE IF EXISTS table_dining_group_members;
DROP TABLE IF EXISTS table_dining_groups;

COMMIT;
