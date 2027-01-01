-- Performance indexes for growing operational tables (250+ bills/day)

CREATE INDEX IF NOT EXISTS idx_kots_company_created
  ON kots (company_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payments_company_created
  ON payments (company_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_print_jobs_company_status_created
  ON print_jobs (company_id, status, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_revoked_tokens_expires
  ON revoked_tokens (expires_at);

CREATE INDEX IF NOT EXISTS idx_table_order_items_session_kot
  ON table_order_items (session_id, kot_status);
