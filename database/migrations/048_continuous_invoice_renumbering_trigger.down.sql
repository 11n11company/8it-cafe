-- Rollback Migration: 048_continuous_invoice_renumbering_trigger

DROP TRIGGER IF EXISTS trg_invoices_continuous_renumber ON invoices;
DROP FUNCTION IF EXISTS fn_trg_invoices_continuous_renumber();
DROP FUNCTION IF EXISTS fn_renumber_invoice_series(UUID, TEXT);
