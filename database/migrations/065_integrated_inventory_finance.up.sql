-- Migration 065: Integrated Inventory, Stock Purchases, Supplier Credit & Expense Parity
-- Adds due_date, payment_source, and attachment_path to stock_purchases,
-- payment_source to supplier_payments, and due_date to expenses.

ALTER TABLE stock_purchases
  ADD COLUMN IF NOT EXISTS due_date DATE,
  ADD COLUMN IF NOT EXISTS payment_source VARCHAR(40),
  ADD COLUMN IF NOT EXISTS attachment_path TEXT;

ALTER TABLE supplier_payments
  ADD COLUMN IF NOT EXISTS payment_source VARCHAR(40);

ALTER TABLE expenses
  ADD COLUMN IF NOT EXISTS due_date DATE;

CREATE INDEX IF NOT EXISTS idx_stock_purchases_company_payment_status
  ON stock_purchases (company_id, payment_status, due_date);

CREATE INDEX IF NOT EXISTS idx_supplier_payments_company_supplier_date
  ON supplier_payments (company_id, supplier_id, payment_date);
