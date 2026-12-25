-- Migration 060 Down: Revert Hybrid Attachment Sync Queue & Reconciliation Tracking

BEGIN;

DROP TABLE IF EXISTS sync_reconciliation_runs;
ALTER TABLE expenses DROP COLUMN IF EXISTS attachment_sync_status;
DROP INDEX IF EXISTS idx_expense_att_sync_pending;
DROP TABLE IF EXISTS expense_attachment_sync_queue;

COMMIT;
