-- Rollback Migration 056: Re-attach continuous invoice renumbering trigger
BEGIN;

DROP TRIGGER IF EXISTS trg_invoices_continuous_renumber ON invoices;
CREATE TRIGGER trg_invoices_continuous_renumber
  AFTER DELETE ON invoices
  REFERENCING OLD TABLE AS deleted_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION fn_trg_invoices_continuous_renumber();

COMMIT;
