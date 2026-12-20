-- Rollback Migration: 044_multi_session_table_billing

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM table_sessions ts
        JOIN table_billing_groups g ON g.id = ts.billing_group_id
        WHERE g.group_index > 1
    ) THEN
        RAISE EXCEPTION 'Cannot rollback migration 044: multi-group table sessions exist.';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM table_sessions
        WHERE closed_at IS NULL
        GROUP BY table_id
        HAVING COUNT(*) > 1
    ) THEN
        RAISE EXCEPTION 'Cannot rollback migration 044: multiple active sessions exist on a single physical table.';
    END IF;
END $$;

DROP TRIGGER IF EXISTS trg_table_sessions_default_group ON table_sessions;
DROP FUNCTION IF EXISTS fn_table_sessions_default_group();

DROP TRIGGER IF EXISTS trg_restaurant_tables_default_group ON restaurant_tables;
DROP FUNCTION IF EXISTS fn_restaurant_tables_ensure_default_group();

DROP INDEX IF EXISTS uq_active_billing_group_session;

CREATE UNIQUE INDEX IF NOT EXISTS uq_active_table_session
  ON table_sessions (table_id)
  WHERE closed_at IS NULL;

DROP INDEX IF EXISTS idx_table_sessions_billing_group;

ALTER TABLE table_sessions
  DROP COLUMN IF EXISTS group_label_snapshot,
  DROP COLUMN IF EXISTS billing_group_id;

DROP INDEX IF EXISTS idx_table_billing_groups_company_table;
DROP TABLE IF EXISTS table_billing_groups;

ALTER TABLE restaurant_tables
  DROP COLUMN IF EXISTS billing_group_count;
