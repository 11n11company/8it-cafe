-- Rollback Migration 055: Restore Migration 048 fn_renumber_invoice_series
-- Note: Migration 048 function is preserved on rollback if needed; no schema objects dropped.
BEGIN;
SELECT 1;
COMMIT;
