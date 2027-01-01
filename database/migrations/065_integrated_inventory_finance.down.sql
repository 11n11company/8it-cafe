DROP INDEX IF EXISTS idx_supplier_payments_company_supplier_date;
DROP INDEX IF EXISTS idx_stock_purchases_company_payment_status;

ALTER TABLE expenses
  DROP COLUMN IF EXISTS due_date;

ALTER TABLE supplier_payments
  DROP COLUMN IF EXISTS payment_source;

ALTER TABLE stock_purchases
  DROP COLUMN IF EXISTS attachment_path,
  DROP COLUMN IF EXISTS payment_source,
  DROP COLUMN IF EXISTS due_date;
