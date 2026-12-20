-- Migration 041 Down: Non-Destructive Financial Retention Rollback
-- Aborts rollback if any retained_financial_records exist so views, reconciliation
-- metadata, and dual-parent financial relationships are never removed while retained data exists.

BEGIN;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM retained_financial_records LIMIT 1) THEN
        RAISE EXCEPTION 'Cannot roll back migration 041 while retained_financial_records contains data.';
    END IF;
END $$;

DROP VIEW IF EXISTS v_financial_invoice_items;
DROP VIEW IF EXISTS v_financial_invoices;

ALTER TABLE gateway_orphan_captures
    DROP COLUMN IF EXISTS reconciliation_metadata;

ALTER TABLE gst_credit_note_items
    DROP CONSTRAINT IF EXISTS chk_gst_credit_note_items_single_parent,
    DROP COLUMN IF EXISTS retained_record_item_id;
ALTER TABLE gst_credit_note_items
    ALTER COLUMN invoice_item_id SET NOT NULL;

ALTER TABLE gst_credit_notes
    DROP CONSTRAINT IF EXISTS chk_gst_credit_notes_single_parent,
    DROP CONSTRAINT IF EXISTS fk_gst_credit_notes_retained_record,
    DROP COLUMN IF EXISTS retained_record_id;
ALTER TABLE gst_credit_notes
    ALTER COLUMN invoice_id SET NOT NULL;

ALTER TABLE refund_allocations
    DROP CONSTRAINT IF EXISTS chk_refund_allocations_single_parent,
    DROP CONSTRAINT IF EXISTS fk_refund_allocations_retained_record,
    DROP COLUMN IF EXISTS retained_record_id;
ALTER TABLE refund_allocations
    ALTER COLUMN invoice_id SET NOT NULL;

ALTER TABLE refund_vouchers
    DROP CONSTRAINT IF EXISTS chk_refund_vouchers_single_parent,
    DROP CONSTRAINT IF EXISTS fk_refund_vouchers_retained_record,
    DROP COLUMN IF EXISTS retained_record_id;
ALTER TABLE refund_vouchers
    ALTER COLUMN invoice_id SET NOT NULL;

ALTER TABLE payments
    DROP CONSTRAINT IF EXISTS chk_payments_single_parent,
    DROP CONSTRAINT IF EXISTS fk_payments_retained_record,
    DROP COLUMN IF EXISTS retained_record_id;
ALTER TABLE payments
    ALTER COLUMN invoice_id SET NOT NULL;

DROP TRIGGER IF EXISTS trg_retained_financial_items_no_truncate ON retained_financial_items;
DROP TRIGGER IF EXISTS trg_retained_financial_items_no_update ON retained_financial_items;
DROP TRIGGER IF EXISTS trg_retained_financial_records_no_truncate ON retained_financial_records;
DROP TRIGGER IF EXISTS trg_retained_financial_records_no_update ON retained_financial_records;
DROP FUNCTION IF EXISTS fn_retained_financial_immutable();

DROP TABLE IF EXISTS retained_financial_items;
DROP TABLE IF EXISTS retained_financial_records;

COMMIT;
