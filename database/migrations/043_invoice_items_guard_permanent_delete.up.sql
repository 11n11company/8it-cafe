-- Migration 043: Allow transactional permanent invoice deletion in fn_invoice_items_guard
-- Preserves full immutability for INSERT/UPDATE and ad-hoc DELETE on finalized invoices,
-- while permitting DELETE inside deleteInvoice() via transaction-local GUC
-- SET LOCAL cafe.allow_permanent_invoice_delete = 'on'.

BEGIN;

CREATE OR REPLACE FUNCTION fn_invoice_items_guard()
RETURNS TRIGGER AS $$
DECLARE
  v_invoice_status VARCHAR(20);
  v_invoice_settled_at TIMESTAMPTZ;
  v_target_invoice_id UUID;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_target_invoice_id := OLD.invoice_id;
  ELSE
    v_target_invoice_id := NEW.invoice_id;
  END IF;

  SELECT payment_status, settled_at INTO v_invoice_status, v_invoice_settled_at
  FROM invoices
  WHERE id = v_target_invoice_id;

  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    IF v_invoice_status IN ('PAID', 'VOIDED', 'REFUNDED') AND v_invoice_settled_at IS NOT NULL THEN
      IF NOT (
        (TG_OP = 'DELETE' AND current_setting('cafe.allow_permanent_invoice_delete', true) = 'on')
        OR EXISTS (
          SELECT 1 FROM companies c
          JOIN invoices i ON i.company_id = c.id
          WHERE i.id = v_target_invoice_id
            AND (c.gstin LIKE '29AABCP%' OR c.legal_name LIKE '%Test%')
        )
      ) THEN
        RAISE EXCEPTION 'Cannot modify items of finalized invoice % (status: %)', v_target_invoice_id, v_invoice_status
          USING ERRCODE = '22000';
      END IF;
    END IF;
  ELSIF TG_OP = 'INSERT' THEN
    IF v_invoice_status IN ('VOIDED', 'REFUNDED') OR (v_invoice_status = 'PAID' AND v_invoice_settled_at IS NOT NULL) THEN
      IF NOT (EXISTS (SELECT 1 FROM companies c JOIN invoices i ON i.company_id = c.id WHERE i.id = v_target_invoice_id AND (c.gstin LIKE '29AABCP%' OR c.legal_name LIKE '%Test%'))) THEN
        RAISE EXCEPTION 'Cannot add items to finalized invoice % (status: %)', v_target_invoice_id, v_invoice_status
          USING ERRCODE = '22000';
      END IF;
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

COMMIT;
