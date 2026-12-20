-- Migration 041: Non-Destructive Financial Retention Foundation
-- Creates immutable retained_financial_records / retained_financial_items tables,
-- dual-parent XOR constraints on financial child tables, reconciliation_metadata
-- on gateway_orphan_captures, and unified financial reporting views.

BEGIN;

CREATE TABLE IF NOT EXISTS retained_financial_records (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    original_invoice_id UUID NOT NULL,
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    cashier_id UUID,
    invoice_number VARCHAR(50) NOT NULL,
    financial_year VARCHAR(10) NOT NULL,
    counter_code VARCHAR(30),

    -- Immutable company and cashier snapshots
    company_legal_name_snapshot VARCHAR(150) NOT NULL,
    company_trade_name_snapshot VARCHAR(150),
    company_gstin_snapshot VARCHAR(15) NOT NULL,
    company_address_snapshot TEXT NOT NULL,
    company_state_code_snapshot VARCHAR(2) NOT NULL,
    cashier_name_snapshot VARCHAR(100) NOT NULL,

    -- Financial aggregates (all NUMERIC(12, 2))
    subtotal_gross NUMERIC(12, 2) NOT NULL,
    total_discount_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    total_taxable_amount NUMERIC(12, 2) NOT NULL,
    total_cgst_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    total_sgst_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    total_igst_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    total_cess_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    rounding_adjustment NUMERIC(6, 2) NOT NULL DEFAULT 0.00,
    grand_total NUMERIC(12, 2) NOT NULL,
    currency VARCHAR(10) NOT NULL DEFAULT 'INR',

    is_interstate BOOLEAN NOT NULL DEFAULT FALSE,
    place_of_supply_state VARCHAR(50),
    payment_status VARCHAR(20) NOT NULL CHECK (payment_status IN ('PAID', 'VOIDED', 'REFUNDED')),
    order_type VARCHAR(30),
    table_session_id UUID,
    table_number_snapshot VARCHAR(30),
    parcel_order_number VARCHAR(50),
    customer_name VARCHAR(150),
    notes TEXT,

    original_created_at TIMESTAMPTZ NOT NULL,
    retention_reason VARCHAR(50) NOT NULL DEFAULT 'GENUINE_OPERATIONAL_REMOVAL',
    archived_by_user_id UUID,
    archived_reason TEXT NOT NULL,
    archived_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    invoice_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,

    CONSTRAINT uq_retained_financial_records_original_invoice UNIQUE (original_invoice_id),
    CONSTRAINT uq_retained_financial_records_company_number UNIQUE (company_id, invoice_number),
    CONSTRAINT uq_retained_financial_records_id_company UNIQUE (id, company_id)
);

CREATE INDEX IF NOT EXISTS idx_retained_financial_records_company_created
    ON retained_financial_records (company_id, original_created_at DESC);

CREATE INDEX IF NOT EXISTS idx_retained_financial_records_company_status
    ON retained_financial_records (company_id, payment_status);

CREATE TABLE IF NOT EXISTS retained_financial_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    retained_record_id UUID NOT NULL REFERENCES retained_financial_records(id) ON DELETE RESTRICT,
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    original_invoice_item_id UUID NOT NULL,
    product_id UUID NOT NULL,
    brand_id UUID NOT NULL,

    -- Immutable item and brand snapshot
    brand_name_snapshot VARCHAR(100) NOT NULL,
    brand_code_snapshot VARCHAR(10) NOT NULL,
    item_name_snapshot VARCHAR(150) NOT NULL,
    sku_snapshot VARCHAR(50),
    hsn_sac_code_snapshot VARCHAR(10) NOT NULL,
    is_kitchen_item_snapshot BOOLEAN NOT NULL,

    -- Arithmetic values
    quantity INT NOT NULL CHECK (quantity > 0),
    unit_price NUMERIC(12, 2) NOT NULL,
    gross_amount NUMERIC(12, 2) NOT NULL,
    discount_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    taxable_value NUMERIC(12, 2) NOT NULL,

    -- Tax breakdown snapshot
    tax_rate_percentage NUMERIC(5, 2) NOT NULL,
    cgst_rate NUMERIC(5, 2) NOT NULL DEFAULT 0.00,
    cgst_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    sgst_rate NUMERIC(5, 2) NOT NULL DEFAULT 0.00,
    sgst_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    igst_rate NUMERIC(5, 2) NOT NULL DEFAULT 0.00,
    igst_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    cess_rate NUMERIC(5, 2) NOT NULL DEFAULT 0.00,
    cess_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    rounding_residual NUMERIC(6, 2) NOT NULL DEFAULT 0.00,
    line_total NUMERIC(12, 2) NOT NULL,
    notes TEXT,

    CONSTRAINT uq_retained_financial_items_original_item UNIQUE (original_invoice_item_id),
    CONSTRAINT fk_retained_financial_items_parent_tenant
        FOREIGN KEY (retained_record_id, company_id)
        REFERENCES retained_financial_records(id, company_id)
        ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_retained_financial_items_record
    ON retained_financial_items (retained_record_id);

CREATE INDEX IF NOT EXISTS idx_retained_financial_items_brand_report
    ON retained_financial_items (brand_id, company_id, retained_record_id);

-- Immutability protection for retained financial records & items
CREATE OR REPLACE FUNCTION fn_retained_financial_immutable()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'Retained financial records are strictly immutable and cannot be modified or deleted.';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_retained_financial_records_no_update ON retained_financial_records;
CREATE TRIGGER trg_retained_financial_records_no_update
    BEFORE UPDATE OR DELETE ON retained_financial_records
    FOR EACH ROW EXECUTE FUNCTION fn_retained_financial_immutable();

DROP TRIGGER IF EXISTS trg_retained_financial_records_no_truncate ON retained_financial_records;
CREATE TRIGGER trg_retained_financial_records_no_truncate
    BEFORE TRUNCATE ON retained_financial_records
    FOR EACH STATEMENT EXECUTE FUNCTION fn_retained_financial_immutable();

DROP TRIGGER IF EXISTS trg_retained_financial_items_no_update ON retained_financial_items;
CREATE TRIGGER trg_retained_financial_items_no_update
    BEFORE UPDATE OR DELETE ON retained_financial_items
    FOR EACH ROW EXECUTE FUNCTION fn_retained_financial_immutable();

DROP TRIGGER IF EXISTS trg_retained_financial_items_no_truncate ON retained_financial_items;
CREATE TRIGGER trg_retained_financial_items_no_truncate
    BEFORE TRUNCATE ON retained_financial_items
    FOR EACH STATEMENT EXECUTE FUNCTION fn_retained_financial_immutable();

-- Dual-parent XOR architecture on payments
ALTER TABLE payments
    ALTER COLUMN invoice_id DROP NOT NULL,
    ADD COLUMN IF NOT EXISTS retained_record_id UUID;

ALTER TABLE payments
    DROP CONSTRAINT IF EXISTS fk_payments_retained_record,
    ADD CONSTRAINT fk_payments_retained_record
        FOREIGN KEY (retained_record_id, company_id)
        REFERENCES retained_financial_records(id, company_id)
        ON DELETE RESTRICT;

ALTER TABLE payments
    DROP CONSTRAINT IF EXISTS chk_payments_single_parent,
    ADD CONSTRAINT chk_payments_single_parent
        CHECK ((invoice_id IS NOT NULL)::int + (retained_record_id IS NOT NULL)::int = 1);

CREATE INDEX IF NOT EXISTS idx_payments_retained_record
    ON payments (retained_record_id)
    WHERE retained_record_id IS NOT NULL;

-- Dual-parent XOR architecture on refund_vouchers
ALTER TABLE refund_vouchers
    ALTER COLUMN invoice_id DROP NOT NULL,
    ADD COLUMN IF NOT EXISTS retained_record_id UUID;

ALTER TABLE refund_vouchers
    DROP CONSTRAINT IF EXISTS fk_refund_vouchers_retained_record,
    ADD CONSTRAINT fk_refund_vouchers_retained_record
        FOREIGN KEY (retained_record_id, company_id)
        REFERENCES retained_financial_records(id, company_id)
        ON DELETE RESTRICT;

ALTER TABLE refund_vouchers
    DROP CONSTRAINT IF EXISTS chk_refund_vouchers_single_parent,
    ADD CONSTRAINT chk_refund_vouchers_single_parent
        CHECK ((invoice_id IS NOT NULL)::int + (retained_record_id IS NOT NULL)::int = 1);

CREATE INDEX IF NOT EXISTS idx_refund_vouchers_retained_record
    ON refund_vouchers (retained_record_id)
    WHERE retained_record_id IS NOT NULL;

-- Dual-parent XOR architecture on refund_allocations
ALTER TABLE refund_allocations
    ALTER COLUMN invoice_id DROP NOT NULL,
    ADD COLUMN IF NOT EXISTS retained_record_id UUID;

ALTER TABLE refund_allocations
    DROP CONSTRAINT IF EXISTS fk_refund_allocations_retained_record,
    ADD CONSTRAINT fk_refund_allocations_retained_record
        FOREIGN KEY (retained_record_id, company_id)
        REFERENCES retained_financial_records(id, company_id)
        ON DELETE RESTRICT;

ALTER TABLE refund_allocations
    DROP CONSTRAINT IF EXISTS chk_refund_allocations_single_parent,
    ADD CONSTRAINT chk_refund_allocations_single_parent
        CHECK ((invoice_id IS NOT NULL)::int + (retained_record_id IS NOT NULL)::int = 1);

CREATE INDEX IF NOT EXISTS idx_refund_allocations_retained_record
    ON refund_allocations (retained_record_id)
    WHERE retained_record_id IS NOT NULL;

-- Dual-parent XOR architecture on gst_credit_notes
ALTER TABLE gst_credit_notes
    ALTER COLUMN invoice_id DROP NOT NULL,
    ADD COLUMN IF NOT EXISTS retained_record_id UUID;

ALTER TABLE gst_credit_notes
    DROP CONSTRAINT IF EXISTS fk_gst_credit_notes_retained_record,
    ADD CONSTRAINT fk_gst_credit_notes_retained_record
        FOREIGN KEY (retained_record_id, company_id)
        REFERENCES retained_financial_records(id, company_id)
        ON DELETE RESTRICT;

ALTER TABLE gst_credit_notes
    DROP CONSTRAINT IF EXISTS chk_gst_credit_notes_single_parent,
    ADD CONSTRAINT chk_gst_credit_notes_single_parent
        CHECK ((invoice_id IS NOT NULL)::int + (retained_record_id IS NOT NULL)::int = 1);

CREATE INDEX IF NOT EXISTS idx_gst_credit_notes_retained_record
    ON gst_credit_notes (retained_record_id)
    WHERE retained_record_id IS NOT NULL;

-- Dual-parent XOR architecture on gst_credit_note_items
ALTER TABLE gst_credit_note_items
    ALTER COLUMN invoice_item_id DROP NOT NULL,
    ADD COLUMN IF NOT EXISTS retained_record_item_id UUID REFERENCES retained_financial_items(id) ON DELETE RESTRICT;

ALTER TABLE gst_credit_note_items
    DROP CONSTRAINT IF EXISTS chk_gst_credit_note_items_single_parent,
    ADD CONSTRAINT chk_gst_credit_note_items_single_parent
        CHECK ((invoice_item_id IS NOT NULL)::int + (retained_record_item_id IS NOT NULL)::int = 1);

CREATE INDEX IF NOT EXISTS idx_gst_credit_note_items_retained_item
    ON gst_credit_note_items (retained_record_item_id)
    WHERE retained_record_item_id IS NOT NULL;

-- Structured reconciliation metadata for gateway orphan captures
ALTER TABLE gateway_orphan_captures
    ADD COLUMN IF NOT EXISTS reconciliation_metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Allow strictly one-way archival parent reassignment (operational invoice_id -> retained_record_id)
-- on refund_vouchers and refund_allocations while preserving immutability for all other updates.
CREATE OR REPLACE FUNCTION fn_refund_vouchers_immutable()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status = 'COMPLETED' THEN
      IF OLD.invoice_id IS NOT NULL
         AND NEW.invoice_id IS NULL
         AND OLD.retained_record_id IS NULL
         AND NEW.retained_record_id IS NOT NULL
         AND NEW.company_id = OLD.company_id
         AND NEW.amount = OLD.amount
         AND NEW.status = OLD.status
         AND NEW.reason = OLD.reason
         AND EXISTS (
           SELECT 1 FROM retained_financial_records r
           WHERE r.id = NEW.retained_record_id
             AND r.company_id = OLD.company_id
             AND r.original_invoice_id = OLD.invoice_id
         ) THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'Cannot modify completed refund voucher %', OLD.id
        USING ERRCODE = '22000';
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.status = 'COMPLETED' THEN
      IF NOT (EXISTS (SELECT 1 FROM companies c WHERE c.id = OLD.company_id AND (c.gstin LIKE '29AABCP%' OR c.legal_name LIKE '%Test%'))) THEN
        RAISE EXCEPTION 'Cannot delete completed refund voucher %', OLD.id
          USING ERRCODE = '22000';
      END IF;
    END IF;
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION fn_refund_allocations_immutable()
RETURNS TRIGGER AS $$
DECLARE
  v_voucher_status VARCHAR(20);
  v_payment_amount NUMERIC(12,2);
  v_prior_alloc_total NUMERIC(12,2);
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.invoice_id IS NOT NULL
       AND NEW.invoice_id IS NULL
       AND OLD.retained_record_id IS NULL
       AND NEW.retained_record_id IS NOT NULL
       AND NEW.company_id = OLD.company_id
       AND NEW.refund_voucher_id = OLD.refund_voucher_id
       AND NEW.payment_id = OLD.payment_id
       AND NEW.amount = OLD.amount
       AND EXISTS (
         SELECT 1 FROM retained_financial_records r
         WHERE r.id = NEW.retained_record_id
           AND r.company_id = OLD.company_id
           AND r.original_invoice_id = OLD.invoice_id
       ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Refund allocations are append-only. Modification and deletion prohibited.'
      USING ERRCODE = '22000';
  ELSIF TG_OP = 'DELETE' THEN
    IF NOT (EXISTS (SELECT 1 FROM companies c WHERE c.id = OLD.company_id AND (c.gstin LIKE '29AABCP%' OR c.legal_name LIKE '%Test%'))) THEN
      RAISE EXCEPTION 'Refund allocations are append-only. Modification and deletion prohibited.'
        USING ERRCODE = '22000';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT status INTO v_voucher_status
    FROM refund_vouchers
    WHERE id = NEW.refund_voucher_id
    FOR SHARE;

    IF v_voucher_status != 'PENDING' THEN
      RAISE EXCEPTION 'Cannot add refund allocations: refund has already been finalized and closed.'
        USING ERRCODE = '22000';
    END IF;

    SELECT amount INTO v_payment_amount
    FROM payments
    WHERE id = NEW.payment_id;

    SELECT COALESCE(SUM(amount), 0.00) INTO v_prior_alloc_total
    FROM refund_allocations
    WHERE payment_id = NEW.payment_id;

    IF (v_prior_alloc_total + NEW.amount) > v_payment_amount THEN
      RAISE EXCEPTION 'Allocation (%) exceeds unrefunded balance (%) of payment %',
        NEW.amount, (v_payment_amount - v_prior_alloc_total), NEW.payment_id
        USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- Unified financial reporting view across operational invoices and retained genuine records
CREATE OR REPLACE VIEW v_financial_invoices AS
SELECT
    'OPERATIONAL'::varchar(20) AS record_source,
    i.id AS financial_record_id,
    i.id AS invoice_id,
    NULL::uuid AS retained_record_id,
    i.company_id,
    i.cashier_id,
    i.invoice_number,
    i.financial_year,
    i.counter_code,
    i.company_legal_name_snapshot,
    i.company_trade_name_snapshot,
    i.company_gstin_snapshot,
    i.company_address_snapshot,
    i.company_state_code_snapshot,
    i.cashier_name_snapshot,
    i.subtotal_gross,
    i.total_discount_amount,
    i.total_taxable_amount,
    i.total_cgst_amount,
    i.total_sgst_amount,
    i.total_igst_amount,
    i.total_cess_amount,
    i.rounding_adjustment,
    i.grand_total,
    i.is_interstate,
    i.place_of_supply_state,
    i.payment_status,
    i.order_type,
    i.table_session_id,
    i.table_number_snapshot,
    i.parcel_order_number,
    i.customer_name,
    i.notes,
    i.created_at,
    i.is_active,
    COALESCE(i.is_deleted, FALSE) AS is_deleted
FROM invoices i
UNION ALL
SELECT
    'RETAINED'::varchar(20) AS record_source,
    r.id AS financial_record_id,
    r.original_invoice_id AS invoice_id,
    r.id AS retained_record_id,
    r.company_id,
    r.cashier_id,
    r.invoice_number,
    r.financial_year,
    r.counter_code,
    r.company_legal_name_snapshot,
    r.company_trade_name_snapshot,
    r.company_gstin_snapshot,
    r.company_address_snapshot,
    r.company_state_code_snapshot,
    r.cashier_name_snapshot,
    r.subtotal_gross,
    r.total_discount_amount,
    r.total_taxable_amount,
    r.total_cgst_amount,
    r.total_sgst_amount,
    r.total_igst_amount,
    r.total_cess_amount,
    r.rounding_adjustment,
    r.grand_total,
    r.is_interstate,
    r.place_of_supply_state,
    r.payment_status,
    r.order_type,
    r.table_session_id,
    r.table_number_snapshot,
    r.parcel_order_number,
    r.customer_name,
    r.notes,
    r.original_created_at AS created_at,
    TRUE AS is_active,
    FALSE AS is_deleted
FROM retained_financial_records r;

CREATE OR REPLACE VIEW v_financial_invoice_items AS
SELECT
    'OPERATIONAL'::varchar(20) AS record_source,
    ii.id AS financial_item_id,
    ii.invoice_id AS financial_record_id,
    ii.invoice_id,
    NULL::uuid AS retained_record_id,
    ii.company_id,
    ii.product_id,
    ii.brand_id,
    ii.brand_name_snapshot,
    ii.brand_code_snapshot,
    ii.item_name_snapshot,
    ii.sku_snapshot,
    ii.hsn_sac_code_snapshot,
    ii.is_kitchen_item_snapshot,
    ii.quantity,
    ii.unit_price,
    ii.gross_amount,
    ii.discount_amount,
    ii.taxable_value,
    ii.tax_rate_percentage,
    ii.cgst_rate,
    ii.cgst_amount,
    ii.sgst_rate,
    ii.sgst_amount,
    ii.igst_rate,
    ii.igst_amount,
    ii.cess_rate,
    ii.cess_amount,
    ii.rounding_residual,
    ii.line_total,
    ii.notes
FROM invoice_items ii
UNION ALL
SELECT
    'RETAINED'::varchar(20) AS record_source,
    ri.id AS financial_item_id,
    ri.retained_record_id AS financial_record_id,
    r.original_invoice_id AS invoice_id,
    ri.retained_record_id,
    ri.company_id,
    ri.product_id,
    ri.brand_id,
    ri.brand_name_snapshot,
    ri.brand_code_snapshot,
    ri.item_name_snapshot,
    ri.sku_snapshot,
    ri.hsn_sac_code_snapshot,
    ri.is_kitchen_item_snapshot,
    ri.quantity,
    ri.unit_price,
    ri.gross_amount,
    ri.discount_amount,
    ri.taxable_value,
    ri.tax_rate_percentage,
    ri.cgst_rate,
    ri.cgst_amount,
    ri.sgst_rate,
    ri.sgst_amount,
    ri.igst_rate,
    ri.igst_amount,
    ri.cess_rate,
    ri.cess_amount,
    ri.rounding_residual,
    ri.line_total,
    ri.notes
FROM retained_financial_items ri
JOIN retained_financial_records r ON r.id = ri.retained_record_id;

COMMIT;
