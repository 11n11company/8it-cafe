-- Migration: 048_continuous_invoice_renumbering_trigger
-- Description: Continuous daily/series invoice renumbering on DELETE via statement-level trigger

CREATE OR REPLACE FUNCTION fn_renumber_invoice_series(
  p_company_id UUID,
  p_prefix TEXT
) RETURNS VOID AS $$
DECLARE
  v_period_key TEXT;
  v_count INT := 0;
  v_rec RECORD;
  v_new_number VARCHAR(50);
  v_pad_len INT := 5;
BEGIN
  IF p_company_id IS NULL OR p_prefix IS NULL OR p_prefix !~ '^INV-[0-9]+-$' THEN
    RETURN;
  END IF;

  v_period_key := substring(p_prefix FROM '^INV-([0-9]+)-$');

  -- Rename any soft-deleted rows holding a number in this series so they never collide with active renumbering
  UPDATE invoices
  SET invoice_number = 'DEL-' || LEFT(id::text, 8) || '-' || invoice_number
  WHERE company_id = p_company_id
    AND invoice_number LIKE p_prefix || '%'
    AND COALESCE(is_deleted, FALSE) = TRUE;

  -- Lock active rows for this company + date/period prefix
  PERFORM id
  FROM invoices
  WHERE company_id = p_company_id
    AND invoice_number LIKE p_prefix || '%'
    AND COALESCE(is_deleted, FALSE) = FALSE
  ORDER BY LENGTH(invoice_number) ASC, invoice_number ASC, created_at ASC, id ASC
  FOR UPDATE;

  -- Two-pass renumbering avoids transient uq_invoices_company_number collisions
  CREATE TEMP TABLE IF NOT EXISTS _tmp_invoice_renum (
    inv_id UUID PRIMARY KEY,
    old_number VARCHAR(50) NOT NULL,
    new_number VARCHAR(50) NOT NULL
  ) ON COMMIT DROP;
  TRUNCATE _tmp_invoice_renum;

  FOR v_rec IN
    SELECT id, invoice_number
    FROM invoices
    WHERE company_id = p_company_id
      AND invoice_number LIKE p_prefix || '%'
      AND COALESCE(is_deleted, FALSE) = FALSE
    ORDER BY LENGTH(invoice_number) ASC, invoice_number ASC, created_at ASC, id ASC
  LOOP
    v_count := v_count + 1;
    v_new_number := p_prefix || LPAD(v_count::text, v_pad_len, '0');
    IF v_rec.invoice_number <> v_new_number THEN
      INSERT INTO _tmp_invoice_renum (inv_id, old_number, new_number)
      VALUES (v_rec.id, v_rec.invoice_number, v_new_number);
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM _tmp_invoice_renum) THEN
    -- Pass 1: Move affected rows to temporary unique numbers
    UPDATE invoices i
    SET invoice_number = 'R-' || LEFT(i.id::text, 36)
    FROM _tmp_invoice_renum t
    WHERE i.id = t.inv_id;

    -- Pass 2: Assign continuous final numbers
    UPDATE invoices i
    SET invoice_number = t.new_number,
        updated_at = CURRENT_TIMESTAMP
    FROM _tmp_invoice_renum t
    WHERE i.id = t.inv_id;

    -- Update linked operational references
    UPDATE gst_credit_notes g
    SET original_invoice_number = t.new_number
    FROM _tmp_invoice_renum t
    WHERE g.invoice_id = t.inv_id
      AND g.original_invoice_number <> t.new_number;

    UPDATE print_jobs pj
    SET payload = jsonb_set(pj.payload, '{invoiceNumber}', to_jsonb(t.new_number))
    FROM _tmp_invoice_renum t
    WHERE pj.invoice_id = t.inv_id
      AND pj.payload ? 'invoiceNumber';
  END IF;

  -- Synchronize invoice_sequences so the next generated invoice continues without gaps
  INSERT INTO invoice_sequences (id, company_id, financial_year, prefix, current_number)
  VALUES (gen_random_uuid(), p_company_id, v_period_key, 'INV', v_count)
  ON CONFLICT (company_id, financial_year, prefix)
  DO UPDATE SET
    current_number = EXCLUDED.current_number,
    updated_at = clock_timestamp();
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION fn_trg_invoices_continuous_renumber()
RETURNS TRIGGER AS $$
DECLARE
  v_series RECORD;
BEGIN
  FOR v_series IN
    SELECT DISTINCT
      company_id,
      substring(invoice_number FROM '^(INV-[0-9]+-)') AS prefix
    FROM deleted_rows
    WHERE COALESCE(is_deleted, FALSE) = FALSE
      AND invoice_number ~ '^INV-[0-9]+-[0-9]+$'
  LOOP
    PERFORM fn_renumber_invoice_series(v_series.company_id, v_series.prefix);
  END LOOP;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_invoices_continuous_renumber ON invoices;
CREATE TRIGGER trg_invoices_continuous_renumber
  AFTER DELETE ON invoices
  REFERENCING OLD TABLE AS deleted_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION fn_trg_invoices_continuous_renumber();

-- Reconcile any existing gaps in current invoice series
DO $$
DECLARE
  v_series RECORD;
BEGIN
  FOR v_series IN
    SELECT DISTINCT
      company_id,
      substring(invoice_number FROM '^(INV-[0-9]+-)') AS prefix
    FROM invoices
    WHERE COALESCE(is_deleted, FALSE) = FALSE
      AND invoice_number ~ '^INV-[0-9]+-[0-9]+$'
  LOOP
    PERFORM fn_renumber_invoice_series(v_series.company_id, v_series.prefix);
  END LOOP;
END $$;
