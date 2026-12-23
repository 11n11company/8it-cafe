-- Migration 056: Disable automatic renumbering of previously issued invoices
-- Ensures no invoice deletion can mutate issued invoice numbers of unrelated
-- transactions or reuse archived/issued invoice references.

BEGIN;

DROP TRIGGER IF EXISTS trg_invoices_continuous_renumber ON invoices;

COMMIT;
