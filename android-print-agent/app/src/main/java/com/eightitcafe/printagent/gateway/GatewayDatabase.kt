package com.eightitcafe.printagent.gateway

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.io.File

/**
 * Portable SQLite abstraction allowing the exact same schema, migrations,
 * transactional outbox, sequence allocator, and backup logic to run on
 * Android SQLiteOpenHelper (API 29+) and real SQLite JDBC in automated tests.
 */
interface GatewaySqlDriver {
    fun exec(sql: String, args: Array<Any?> = emptyArray())
    fun query(sql: String, args: Array<Any?> = emptyArray()): List<Map<String, Any?>>
    fun <T> inImmediateTransaction(block: () -> T): T
    fun checkpointWal()
    fun databasePath(): String
    fun close()
}

/**
 * SQLite 3.22-compatible (Android 10 / API 29) transactional upsert helper.
 * Avoids `ON CONFLICT ... DO UPDATE` (added in SQLite 3.24.0) and avoids
 * `INSERT OR REPLACE` (which deletes rows and breaks ON DELETE RESTRICT FKs).
 */
fun GatewaySqlDriver.upsert(
    table: String,
    whereClause: String,
    whereArgs: Array<Any?>,
    insertSql: String,
    insertArgs: Array<Any?>,
    updateSql: String? = null,
    updateArgs: Array<Any?> = emptyArray()
) {
    val exists = query("SELECT 1 FROM $table WHERE $whereClause LIMIT 1", whereArgs).isNotEmpty()
    if (exists) {
        if (updateSql != null) {
            exec(updateSql, updateArgs)
        }
    } else {
        exec(insertSql, insertArgs)
    }
}

class AndroidGatewaySqlDriver(context: Context, dbName: String = "eightit_gateway.db") :
    SQLiteOpenHelper(context, dbName, null, 1), GatewaySqlDriver {

    private val dbFile: File = context.getDatabasePath(dbName)

    override fun onConfigure(db: SQLiteDatabase) {
        super.onConfigure(db)
        db.enableWriteAheadLogging()
        db.setForeignKeyConstraintsEnabled(true)
        db.rawQuery("PRAGMA synchronous=FULL", null).close()
        db.rawQuery("PRAGMA busy_timeout=5000", null).close()
    }

    override fun onCreate(db: SQLiteDatabase) {
        // Managed deterministically by GatewayMigrations
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        // Managed deterministically by GatewayMigrations
    }

    override fun exec(sql: String, args: Array<Any?>) {
        val db = writableDatabase
        if (args.isEmpty()) {
            db.execSQL(sql)
        } else {
            db.execSQL(sql, args)
        }
    }

    override fun query(sql: String, args: Array<Any?>): List<Map<String, Any?>> {
        val db = readableDatabase
        val strArgs = args.map { it?.toString() }.toTypedArray()
        val rows = mutableListOf<Map<String, Any?>>()
        db.rawQuery(sql, strArgs).use { cursor ->
            val cols = cursor.columnNames
            while (cursor.moveToNext()) {
                val row = linkedMapOf<String, Any?>()
                for (i in cols.indices) {
                    row[cols[i]] = when (cursor.getType(i)) {
                        android.database.Cursor.FIELD_TYPE_NULL -> null
                        android.database.Cursor.FIELD_TYPE_INTEGER -> cursor.getLong(i)
                        android.database.Cursor.FIELD_TYPE_FLOAT -> cursor.getDouble(i)
                        android.database.Cursor.FIELD_TYPE_BLOB -> cursor.getBlob(i)
                        else -> cursor.getString(i)
                    }
                }
                rows.add(row)
            }
        }
        return rows
    }

    override fun <T> inImmediateTransaction(block: () -> T): T {
        val db = writableDatabase
        db.beginTransactionNonExclusive()
        return try {
            val res = block()
            db.setTransactionSuccessful()
            res
        } finally {
            db.endTransaction()
        }
    }

    override fun checkpointWal() {
        readableDatabase.rawQuery("PRAGMA wal_checkpoint(TRUNCATE)", null).close()
    }

    override fun databasePath(): String = dbFile.absolutePath
}

data class GatewayMigration(
    val version: Int,
    val name: String,
    val statements: List<String>
)

object GatewayMigrations {
    val ALL: List<GatewayMigration> = listOf(
        GatewayMigration(
            version = 1,
            name = "001_gateway_core_and_pos",
            statements = listOf(
                """
                CREATE TABLE IF NOT EXISTS gateway_schema_migrations (
                    version INTEGER PRIMARY KEY,
                    name TEXT NOT NULL,
                    applied_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS gateway_state (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    gateway_id TEXT NOT NULL,
                    company_id TEXT NOT NULL,
                    outlet_id TEXT NOT NULL,
                    gateway_name TEXT NOT NULL,
                    gateway_series TEXT NOT NULL DEFAULT 'G1',
                    cloud_base_url TEXT NOT NULL,
                    authority_generation INTEGER NOT NULL DEFAULT 1,
                    config_version INTEGER NOT NULL DEFAULT 0,
                    authority_mode TEXT NOT NULL DEFAULT 'CLOUD_ONLY',
                    last_sync_at TEXT,
                    updated_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS staff_offline_auth (
                    user_id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    outlet_id TEXT NOT NULL,
                    username TEXT NOT NULL UNIQUE,
                    full_name TEXT NOT NULL,
                    role_code TEXT NOT NULL,
                    token_version INTEGER NOT NULL DEFAULT 1,
                    pin_hash_scoped TEXT NOT NULL,
                    max_offline_until TEXT NOT NULL,
                    is_revoked INTEGER NOT NULL DEFAULT 0,
                    updated_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS brands (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    code TEXT NOT NULL,
                    is_active INTEGER NOT NULL DEFAULT 1
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS categories (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    brand_id TEXT NOT NULL REFERENCES brands(id) ON DELETE RESTRICT,
                    name TEXT NOT NULL,
                    is_active INTEGER NOT NULL DEFAULT 1
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS tax_rates (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    rate_bps INTEGER NOT NULL,
                    is_inclusive INTEGER NOT NULL DEFAULT 0,
                    is_active INTEGER NOT NULL DEFAULT 1
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS products (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    brand_id TEXT NOT NULL REFERENCES brands(id) ON DELETE RESTRICT,
                    category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
                    tax_rate_id TEXT REFERENCES tax_rates(id) ON DELETE RESTRICT,
                    sku TEXT,
                    name TEXT NOT NULL,
                    base_price_paise INTEGER NOT NULL,
                    is_kot_eligible INTEGER NOT NULL DEFAULT 1,
                    is_active INTEGER NOT NULL DEFAULT 1
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS restaurant_tables (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    table_number INTEGER NOT NULL,
                    name TEXT,
                    billing_group_count INTEGER NOT NULL DEFAULT 1,
                    is_active INTEGER NOT NULL DEFAULT 1,
                    UNIQUE(company_id, table_number)
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS table_billing_groups (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    table_id TEXT NOT NULL REFERENCES restaurant_tables(id) ON DELETE RESTRICT,
                    group_index INTEGER NOT NULL,
                    group_suffix TEXT NOT NULL DEFAULT '',
                    display_label TEXT NOT NULL,
                    is_active INTEGER NOT NULL DEFAULT 1,
                    UNIQUE(table_id, group_index)
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS table_sessions (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    table_id TEXT NOT NULL REFERENCES restaurant_tables(id) ON DELETE RESTRICT,
                    billing_group_id TEXT REFERENCES table_billing_groups(id) ON DELETE RESTRICT,
                    dining_group_id TEXT,
                    waiter_id TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'OCCUPIED',
                    customer_name TEXT,
                    group_label_snapshot TEXT,
                    started_at TEXT NOT NULL,
                    closed_at TEXT,
                    updated_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS table_session_items (
                    id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL REFERENCES table_sessions(id) ON DELETE CASCADE,
                    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
                    product_name TEXT NOT NULL,
                    quantity INTEGER NOT NULL,
                    sent_quantity INTEGER NOT NULL DEFAULT 0,
                    cancelled_quantity INTEGER NOT NULL DEFAULT 0,
                    unit_price_paise INTEGER NOT NULL,
                    notes TEXT,
                    updated_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS table_dining_groups (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    primary_table_id TEXT NOT NULL,
                    primary_billing_group_id TEXT,
                    table_session_id TEXT,
                    display_label TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'ACTIVE',
                    created_at TEXT NOT NULL,
                    closed_at TEXT
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS table_dining_group_members (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    dining_group_id TEXT NOT NULL REFERENCES table_dining_groups(id) ON DELETE CASCADE,
                    table_id TEXT NOT NULL,
                    billing_group_id TEXT NOT NULL,
                    is_primary INTEGER NOT NULL DEFAULT 0,
                    added_at TEXT NOT NULL,
                    released_at TEXT
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS combined_bill_requests (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    requested_by TEXT,
                    status TEXT NOT NULL DEFAULT 'PENDING',
                    session_ids_json TEXT NOT NULL,
                    summary_snapshot_json TEXT NOT NULL,
                    requested_total_paise INTEGER NOT NULL DEFAULT 0,
                    invoice_id TEXT,
                    created_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS table_operation_history (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    operation_type TEXT NOT NULL,
                    source_table_ids_json TEXT,
                    destination_table_ids_json TEXT,
                    affected_session_ids_json TEXT,
                    dining_group_id TEXT,
                    invoice_id TEXT,
                    performed_by TEXT,
                    reason TEXT,
                    details_json TEXT,
                    created_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS printers (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    printer_code TEXT NOT NULL,
                    printer_name TEXT NOT NULL,
                    printer_role TEXT NOT NULL,
                    connection_type TEXT NOT NULL DEFAULT 'TCP_IP',
                    ip_address TEXT NOT NULL,
                    port INTEGER NOT NULL DEFAULT 9100,
                    is_active INTEGER NOT NULL DEFAULT 1
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS kots (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    kot_number TEXT NOT NULL,
                    cashier_id TEXT NOT NULL,
                    invoice_id TEXT,
                    table_session_id TEXT,
                    is_reprint INTEGER NOT NULL DEFAULT 0,
                    reprint_of_kot_id TEXT,
                    created_at TEXT NOT NULL,
                    UNIQUE(company_id, kot_number)
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS kot_items (
                    id TEXT PRIMARY KEY,
                    kot_id TEXT NOT NULL REFERENCES kots(id) ON DELETE CASCADE,
                    invoice_item_id TEXT,
                    brand_id TEXT NOT NULL,
                    brand_name_snapshot TEXT NOT NULL,
                    item_name_snapshot TEXT NOT NULL,
                    quantity INTEGER NOT NULL,
                    preparation_notes TEXT
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS print_jobs (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    kot_id TEXT REFERENCES kots(id) ON DELETE RESTRICT,
                    invoice_id TEXT,
                    printer_id TEXT NOT NULL REFERENCES printers(id) ON DELETE RESTRICT,
                    payload_json TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'PENDING',
                    ownership_mode TEXT NOT NULL DEFAULT 'LOCAL_GATEWAY',
                    local_status TEXT NOT NULL DEFAULT 'PENDING',
                    manual_reprint_of_job_id TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS invoices (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    invoice_number TEXT NOT NULL,
                    financial_year TEXT NOT NULL,
                    counter_code TEXT NOT NULL DEFAULT 'COUNTER-01',
                    cashier_id TEXT NOT NULL,
                    subtotal_gross_paise INTEGER NOT NULL,
                    total_discount_paise INTEGER NOT NULL DEFAULT 0,
                    total_taxable_paise INTEGER NOT NULL,
                    total_cgst_paise INTEGER NOT NULL DEFAULT 0,
                    total_sgst_paise INTEGER NOT NULL DEFAULT 0,
                    total_igst_paise INTEGER NOT NULL DEFAULT 0,
                    rounding_adjustment_paise INTEGER NOT NULL DEFAULT 0,
                    grand_total_paise INTEGER NOT NULL,
                    payment_status TEXT NOT NULL DEFAULT 'PAID',
                    order_type TEXT NOT NULL DEFAULT 'DINE_IN',
                    table_session_id TEXT,
                    customer_name TEXT,
                    is_consolidated INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    UNIQUE(company_id, invoice_number)
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS invoice_items (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
                    product_id TEXT NOT NULL,
                    brand_id TEXT NOT NULL,
                    item_name_snapshot TEXT NOT NULL,
                    quantity INTEGER NOT NULL,
                    unit_price_paise INTEGER NOT NULL,
                    taxable_paise INTEGER NOT NULL,
                    cgst_paise INTEGER NOT NULL DEFAULT 0,
                    sgst_paise INTEGER NOT NULL DEFAULT 0,
                    igst_paise INTEGER NOT NULL DEFAULT 0,
                    total_paise INTEGER NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS payments (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
                    payment_method TEXT NOT NULL,
                    amount_paise INTEGER NOT NULL,
                    tendered_amount_paise INTEGER NOT NULL,
                    change_returned_paise INTEGER NOT NULL DEFAULT 0,
                    status TEXT NOT NULL DEFAULT 'SUCCESS',
                    created_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS refund_vouchers (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
                    voucher_number TEXT NOT NULL UNIQUE,
                    refund_amount_paise INTEGER NOT NULL,
                    refund_method TEXT NOT NULL,
                    reason TEXT NOT NULL,
                    refunded_by TEXT NOT NULL,
                    created_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS cashier_shifts (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    cashier_id TEXT NOT NULL,
                    opening_float_paise INTEGER NOT NULL DEFAULT 0,
                    expected_cash_paise INTEGER NOT NULL DEFAULT 0,
                    actual_cash_paise INTEGER,
                    variance_paise INTEGER,
                    status TEXT NOT NULL DEFAULT 'OPEN',
                    opened_at TEXT NOT NULL,
                    closed_at TEXT
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS cash_drawer_movements (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    shift_id TEXT NOT NULL REFERENCES cashier_shifts(id) ON DELETE RESTRICT,
                    movement_type TEXT NOT NULL,
                    amount_paise INTEGER NOT NULL,
                    source_type TEXT,
                    source_id TEXT,
                    notes TEXT,
                    recorded_by TEXT NOT NULL,
                    created_at TEXT NOT NULL
                )
                """.trimIndent()
            )
        ),
        GatewayMigration(
            version = 2,
            name = "002_inventory_recipes_cogs_suppliers_expenses",
            statements = listOf(
                """
                CREATE TABLE IF NOT EXISTS stock_locations (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    outlet_id TEXT NOT NULL,
                    code TEXT NOT NULL,
                    name TEXT NOT NULL,
                    is_default INTEGER NOT NULL DEFAULT 0,
                    is_active INTEGER NOT NULL DEFAULT 1
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS inventory_items (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    sku TEXT NOT NULL,
                    name TEXT NOT NULL,
                    item_type TEXT NOT NULL,
                    current_cost_micros INTEGER NOT NULL DEFAULT 0,
                    minimum_stock_millis INTEGER NOT NULL DEFAULT 0,
                    is_active INTEGER NOT NULL DEFAULT 1
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS stock_balances (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    inventory_item_id TEXT NOT NULL REFERENCES inventory_items(id) ON DELETE RESTRICT,
                    location_id TEXT NOT NULL REFERENCES stock_locations(id) ON DELETE RESTRICT,
                    quantity_on_hand_millis INTEGER NOT NULL DEFAULT 0,
                    reserved_quantity_millis INTEGER NOT NULL DEFAULT 0,
                    average_cost_micros INTEGER NOT NULL DEFAULT 0,
                    updated_at TEXT NOT NULL,
                    UNIQUE(company_id, inventory_item_id, location_id)
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS stock_reservations (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    table_session_id TEXT NOT NULL,
                    inventory_item_id TEXT NOT NULL,
                    location_id TEXT NOT NULL,
                    quantity_millis INTEGER NOT NULL,
                    status TEXT NOT NULL DEFAULT 'ACTIVE',
                    created_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS product_recipes (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    product_id TEXT NOT NULL,
                    version INTEGER NOT NULL DEFAULT 1,
                    is_active INTEGER NOT NULL DEFAULT 1
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS recipe_components (
                    id TEXT PRIMARY KEY,
                    recipe_id TEXT NOT NULL REFERENCES product_recipes(id) ON DELETE CASCADE,
                    inventory_item_id TEXT NOT NULL REFERENCES inventory_items(id) ON DELETE RESTRICT,
                    quantity_millis INTEGER NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS stock_movement_ledger (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    inventory_item_id TEXT NOT NULL,
                    location_id TEXT NOT NULL,
                    movement_type TEXT NOT NULL,
                    quantity_millis INTEGER NOT NULL,
                    balance_after_millis INTEGER NOT NULL,
                    unit_cost_micros INTEGER NOT NULL DEFAULT 0,
                    total_cost_paise INTEGER NOT NULL DEFAULT 0,
                    source_type TEXT,
                    source_id TEXT,
                    recipe_id TEXT,
                    recipe_version INTEGER,
                    created_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS invoice_item_cogs_snapshots (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
                    invoice_item_id TEXT NOT NULL,
                    product_id TEXT,
                    location_id TEXT,
                    recipe_id TEXT,
                    recipe_version INTEGER,
                    quantity_sold INTEGER NOT NULL,
                    total_cogs_paise INTEGER NOT NULL DEFAULT 0,
                    cost_incomplete INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS suppliers (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    code TEXT NOT NULL,
                    name TEXT NOT NULL,
                    is_active INTEGER NOT NULL DEFAULT 1
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS stock_purchases (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    supplier_id TEXT NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
                    location_id TEXT NOT NULL REFERENCES stock_locations(id) ON DELETE RESTRICT,
                    purchase_number TEXT NOT NULL,
                    total_amount_paise INTEGER NOT NULL DEFAULT 0,
                    paid_amount_paise INTEGER NOT NULL DEFAULT 0,
                    payment_status TEXT NOT NULL DEFAULT 'UNPAID',
                    status TEXT NOT NULL DEFAULT 'RECEIVED',
                    created_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS expense_categories (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    code TEXT NOT NULL,
                    name TEXT NOT NULL,
                    expense_class TEXT NOT NULL DEFAULT 'OPERATING',
                    is_active INTEGER NOT NULL DEFAULT 1
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS expenses (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    location_id TEXT,
                    expense_number TEXT NOT NULL,
                    category_id TEXT NOT NULL REFERENCES expense_categories(id) ON DELETE RESTRICT,
                    description TEXT NOT NULL,
                    amount_paise INTEGER NOT NULL,
                    paid_amount_paise INTEGER NOT NULL DEFAULT 0,
                    approval_status TEXT NOT NULL DEFAULT 'APPROVED',
                    payment_status TEXT NOT NULL DEFAULT 'UNPAID',
                    attachment_sync_status TEXT NOT NULL DEFAULT 'NONE',
                    recorded_by TEXT NOT NULL,
                    created_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS expense_payments (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    expense_id TEXT NOT NULL REFERENCES expenses(id) ON DELETE RESTRICT,
                    amount_paise INTEGER NOT NULL,
                    payment_method TEXT NOT NULL,
                    payment_source TEXT NOT NULL,
                    shift_id TEXT,
                    status TEXT NOT NULL DEFAULT 'POSTED',
                    created_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS expense_attachment_sync_queue (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    outlet_id TEXT NOT NULL,
                    gateway_id TEXT NOT NULL,
                    expense_id TEXT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
                    local_file_path TEXT NOT NULL,
                    mime_type TEXT NOT NULL,
                    file_size_bytes INTEGER NOT NULL,
                    file_sha256 TEXT NOT NULL,
                    upload_status TEXT NOT NULL DEFAULT 'PENDING',
                    attempt_count INTEGER NOT NULL DEFAULT 0,
                    last_error TEXT,
                    created_at TEXT NOT NULL
                )
                """.trimIndent()
            )
        ),
        GatewayMigration(
            version = 3,
            name = "003_sequences_outbox_idempotency_and_immutability",
            statements = listOf(
                """
                CREATE TABLE IF NOT EXISTS gateway_invoice_sequences (
                    company_id TEXT NOT NULL,
                    gateway_series TEXT NOT NULL,
                    date_key TEXT NOT NULL,
                    last_seq INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (company_id, gateway_series, date_key)
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS sync_outbox (
                    operation_seq INTEGER PRIMARY KEY AUTOINCREMENT,
                    operation_id TEXT NOT NULL UNIQUE,
                    gateway_id TEXT NOT NULL,
                    company_id TEXT NOT NULL,
                    outlet_id TEXT NOT NULL,
                    authority_generation INTEGER NOT NULL,
                    aggregate_type TEXT NOT NULL,
                    aggregate_id TEXT NOT NULL,
                    operation_type TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    payload_sha256 TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'PENDING',
                    attempt_count INTEGER NOT NULL DEFAULT 0,
                    last_error TEXT,
                    created_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS sync_checkpoints (
                    gateway_id TEXT PRIMARY KEY,
                    last_acknowledged_seq INTEGER NOT NULL DEFAULT 0,
                    updated_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS idempotency_keys (
                    company_id TEXT NOT NULL,
                    idem_key TEXT NOT NULL,
                    request_path TEXT NOT NULL,
                    response_status INTEGER NOT NULL,
                    response_body TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    PRIMARY KEY (company_id, idem_key)
                )
                """.trimIndent(),
                """
                CREATE TRIGGER IF NOT EXISTS trg_invoices_immutable_delete
                BEFORE DELETE ON invoices
                BEGIN
                    SELECT RAISE(ABORT, 'Finalized local invoices cannot be deleted');
                END
                """.trimIndent(),
                """
                CREATE TRIGGER IF NOT EXISTS trg_invoices_immutable_amount
                BEFORE UPDATE OF grand_total_paise, invoice_number ON invoices
                BEGIN
                    SELECT RAISE(ABORT, 'Finalized invoice number and total are immutable');
                END
                """.trimIndent()
            )
        ),
        GatewayMigration(
            version = 4,
            name = "004_phase_c_full_pos_parity",
            statements = listOf(
                "ALTER TABLE invoices ADD COLUMN is_interstate INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE invoices ADD COLUMN packaging_charge_paise INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE invoices ADD COLUMN notes TEXT",
                "ALTER TABLE invoices ADD COLUMN consolidated_label TEXT",
                """
                CREATE TABLE IF NOT EXISTS consolidated_invoice_sessions (
                    company_id TEXT NOT NULL,
                    invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
                    table_session_id TEXT NOT NULL REFERENCES table_sessions(id) ON DELETE RESTRICT,
                    PRIMARY KEY (invoice_id, table_session_id)
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS refund_allocations (
                    id TEXT PRIMARY KEY,
                    refund_voucher_id TEXT NOT NULL REFERENCES refund_vouchers(id) ON DELETE RESTRICT,
                    payment_id TEXT NOT NULL REFERENCES payments(id) ON DELETE RESTRICT,
                    allocated_amount_paise INTEGER NOT NULL,
                    created_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS gst_credit_notes (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
                    refund_voucher_id TEXT NOT NULL REFERENCES refund_vouchers(id) ON DELETE RESTRICT,
                    credit_note_number TEXT NOT NULL UNIQUE,
                    subtotal_reversed_paise INTEGER NOT NULL,
                    cgst_reversed_paise INTEGER NOT NULL DEFAULT 0,
                    sgst_reversed_paise INTEGER NOT NULL DEFAULT 0,
                    igst_reversed_paise INTEGER NOT NULL DEFAULT 0,
                    total_reversed_paise INTEGER NOT NULL,
                    reason TEXT NOT NULL,
                    issued_by TEXT NOT NULL,
                    created_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS stock_purchase_items (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    purchase_id TEXT NOT NULL REFERENCES stock_purchases(id) ON DELETE CASCADE,
                    inventory_item_id TEXT NOT NULL REFERENCES inventory_items(id) ON DELETE RESTRICT,
                    quantity_ordered_millis INTEGER NOT NULL,
                    quantity_received_millis INTEGER NOT NULL DEFAULT 0,
                    unit_cost_micros INTEGER NOT NULL DEFAULT 0,
                    total_cost_paise INTEGER NOT NULL DEFAULT 0,
                    cost_missing INTEGER NOT NULL DEFAULT 0
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS supplier_payments (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    supplier_id TEXT NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
                    purchase_id TEXT REFERENCES stock_purchases(id) ON DELETE RESTRICT,
                    amount_paise INTEGER NOT NULL,
                    payment_method TEXT NOT NULL,
                    payment_source TEXT NOT NULL DEFAULT 'EXTERNAL',
                    shift_id TEXT,
                    reference_number TEXT,
                    notes TEXT,
                    recorded_by TEXT NOT NULL,
                    created_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS service_calls (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    table_id TEXT NOT NULL REFERENCES restaurant_tables(id) ON DELETE CASCADE,
                    status TEXT NOT NULL DEFAULT 'PENDING',
                    acknowledged_by TEXT,
                    resolved_at TEXT,
                    created_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS audit_logs (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    user_id TEXT,
                    action TEXT NOT NULL,
                    entity_type TEXT NOT NULL,
                    entity_id TEXT,
                    new_values_json TEXT,
                    created_at TEXT NOT NULL
                )
                """.trimIndent()
            )
        ),
        GatewayMigration(
            version = 5,
            name = "005_seamless_password_auth",
            statements = listOf(
                "ALTER TABLE staff_offline_auth ADD COLUMN password_hash TEXT"
            )
        ),
        GatewayMigration(
            version = 6,
            name = "006_remove_cloud_password_hash",
            statements = listOf(
                "UPDATE staff_offline_auth SET password_hash = NULL",
                "ALTER TABLE staff_offline_auth ADD COLUMN local_verifier_hash TEXT"
            )
        ),
        GatewayMigration(
            version = 7,
            name = "007_dynamic_staff_rbac",
            statements = listOf(
                "ALTER TABLE staff_offline_auth ADD COLUMN permissions_json TEXT NOT NULL DEFAULT '[]'"
            )
        ),
        GatewayMigration(
            version = 8,
            name = "008_units_of_measurement",
            statements = listOf(
                """
                CREATE TABLE IF NOT EXISTS units_of_measurement (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    code TEXT NOT NULL,
                    name TEXT NOT NULL,
                    symbol TEXT,
                    category TEXT,
                    is_active INTEGER NOT NULL DEFAULT 1
                )
                """.trimIndent()
            )
        ),
        GatewayMigration(
            version = 9,
            name = "009_company_receipt_metadata",
            statements = listOf(
                "ALTER TABLE gateway_state ADD COLUMN company_gstin TEXT",
                "ALTER TABLE gateway_state ADD COLUMN company_address TEXT",
                "ALTER TABLE invoices ADD COLUMN cashier_name TEXT"
            )
        ),
        GatewayMigration(
            version = 10,
            name = "010_print_jobs_last_error",
            statements = listOf(
                "ALTER TABLE print_jobs ADD COLUMN last_error TEXT"
            )
        ),
        GatewayMigration(
            version = 11,
            name = "011_sequential_parcel_and_kot_sequences",
            statements = listOf(
                "UPDATE gateway_state SET gateway_series = 'G1' WHERE gateway_series IS NULL OR TRIM(gateway_series) = '' OR LOWER(TRIM(gateway_series)) = 'null'",
                "ALTER TABLE invoices ADD COLUMN parcel_order_number TEXT",
                "ALTER TABLE kots ADD COLUMN parcel_order_number TEXT",
                "ALTER TABLE kots ADD COLUMN order_type TEXT",
                """
                CREATE TABLE IF NOT EXISTS gateway_daily_sequences (
                    company_id TEXT NOT NULL,
                    seq_type TEXT NOT NULL,
                    date_key TEXT NOT NULL,
                    last_seq INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (company_id, seq_type, date_key)
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS gateway_kot_sequences (
                    company_id TEXT NOT NULL,
                    kot_prefix TEXT NOT NULL,
                    last_seq INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (company_id, kot_prefix)
                )
                """.trimIndent()
            )
        ),
        GatewayMigration(
            version = 12,
            name = "012_clean_legacy_kot_sequences",
            statements = listOf(
                "DELETE FROM gateway_kot_sequences WHERE last_seq >= 100000"
            )
        ),
        GatewayMigration(
            version = 13,
            name = "013_indexes_and_offline_digital_menu",
            statements = listOf(
                "CREATE INDEX IF NOT EXISTS idx_invoices_company_created ON invoices (company_id, created_at DESC)",
                "CREATE INDEX IF NOT EXISTS idx_print_jobs_company_status ON print_jobs (company_id, status, created_at)",
                "CREATE INDEX IF NOT EXISTS idx_sync_outbox_company_status ON sync_outbox (company_id, status, operation_seq)",
                "CREATE INDEX IF NOT EXISTS idx_table_sessions_lookup ON table_sessions (company_id, table_id, closed_at, status)",
                "ALTER TABLE restaurant_tables ADD COLUMN qr_token TEXT",
                "DROP TRIGGER IF EXISTS trg_invoices_immutable_delete",
                """
                CREATE TRIGGER IF NOT EXISTS trg_invoices_immutable_delete
                BEFORE DELETE ON invoices
                WHEN OLD.payment_status NOT IN ('PENDING', 'DRAFT')
                BEGIN
                    SELECT RAISE(ABORT, 'Finalized local invoices cannot be deleted');
                END
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS digital_menu_orders (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    table_id TEXT NOT NULL,
                    billing_group_id TEXT,
                    table_session_id TEXT,
                    customer_name TEXT,
                    guest_token TEXT,
                    items_json TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
                    notes TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )
                """.trimIndent(),
                """
                CREATE TABLE IF NOT EXISTS digital_menu_service_calls (
                    id TEXT PRIMARY KEY,
                    company_id TEXT NOT NULL,
                    table_id TEXT NOT NULL,
                    table_session_id TEXT,
                    customer_name TEXT,
                    call_type TEXT NOT NULL DEFAULT 'WAITER',
                    status TEXT NOT NULL DEFAULT 'OPEN',
                    created_at TEXT NOT NULL,
                    resolved_at TEXT
                )
                """.trimIndent()
            )
        ),
        GatewayMigration(
            version = 14,
            name = "014_executed_admin_commands",
            statements = listOf(
                """
                CREATE TABLE IF NOT EXISTS executed_admin_commands (
                    command_id TEXT PRIMARY KEY,
                    command_type TEXT NOT NULL,
                    status TEXT NOT NULL,
                    result_json TEXT,
                    error_message TEXT,
                    executed_at TEXT NOT NULL
                )
                """.trimIndent()
            )
        ),
        GatewayMigration(
            version = 15,
            name = "015_phase6_performance_indexes",
            statements = listOf(
                "CREATE INDEX IF NOT EXISTS idx_stock_ledger_company_item ON stock_movement_ledger (company_id, inventory_item_id, created_at DESC)",
                "CREATE INDEX IF NOT EXISTS idx_stock_balances_company_item ON stock_balances (company_id, inventory_item_id)",
                "CREATE INDEX IF NOT EXISTS idx_digital_orders_guest ON digital_menu_orders (table_id, guest_token, created_at DESC)"
            )
        ),
        GatewayMigration(
            version = 16,
            name = "016_product_tax_inclusive",
            statements = listOf(
                "ALTER TABLE products ADD COLUMN is_tax_inclusive INTEGER"
            )
        ),
        GatewayMigration(
            version = 17,
            name = "017_online_first_replica_and_leases",
            statements = listOf(
                "ALTER TABLE gateway_state ADD COLUMN last_replica_seq INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE gateway_state ADD COLUMN last_replica_at TEXT",
                "ALTER TABLE gateway_state ADD COLUMN failover_lease_enabled INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE gateway_state ADD COLUMN cloud_writer_lease_until TEXT",
                "ALTER TABLE gateway_state ADD COLUMN clock_offset_ms INTEGER NOT NULL DEFAULT 0"
            )
        ),
        GatewayMigration(
            version = 18,
            name = "018_bidirectional_failover_state",
            statements = listOf(
                "ALTER TABLE gateway_state ADD COLUMN manual_local_mode INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE gateway_state ADD COLUMN authority_transition_state TEXT NOT NULL DEFAULT 'IDLE'",
                "ALTER TABLE gateway_state ADD COLUMN last_authority_error TEXT"
            )
        ),
        GatewayMigration(
            version = 19,
            name = "019_manual_pending_local_takeover",
            statements = listOf(
                "ALTER TABLE gateway_state ADD COLUMN pending_local_takeover INTEGER NOT NULL DEFAULT 0"
            )
        )
    )

    fun migrateUp(driver: GatewaySqlDriver, targetVersion: Int = ALL.maxOf { it.version }) {
        driver.exec(
            """
            CREATE TABLE IF NOT EXISTS gateway_schema_migrations (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at TEXT NOT NULL
            )
            """.trimIndent()
        )
        val applied = driver.query("SELECT version FROM gateway_schema_migrations")
            .mapNotNull { (it["version"] as? Number)?.toInt() }
            .toSet()

        for (migration in ALL.sortedBy { it.version }) {
            if (migration.version > targetVersion || migration.version in applied) continue
            driver.inImmediateTransaction {
                for (stmt in migration.statements) {
                    driver.exec(stmt)
                }
                driver.exec(
                    "INSERT INTO gateway_schema_migrations (version, name, applied_at) VALUES (?, ?, datetime('now'))",
                    arrayOf(migration.version, migration.name)
                )
            }
        }
    }
}

/**
 * Crash-safe, Mutex + BEGIN IMMEDIATE serialized invoice sequence allocator.
 * Uses cloud-compatible format INV-<GATEWAY_SERIES>-<YYYYMMDD>-<00001> so invoice
 * numbers never collide across gateway replacements or cloud sync retries.
 */
class GatewaySequenceAllocator(private val driver: GatewaySqlDriver) {
    private val writeMutex = Mutex()

    suspend fun allocateNextInvoiceNumber(
        companyId: String,
        gatewaySeries: String,
        dateKey: String
    ): String = writeMutex.withLock {
        val cleanSeries = gatewaySeries.trim().takeIf { it.isNotEmpty() && !it.equals("null", ignoreCase = true) } ?: "G1"
        driver.inImmediateTransaction {
            val seqRows = driver.query(
                "SELECT COALESCE(MAX(last_seq), 0) AS max_seq FROM gateway_invoice_sequences WHERE company_id = ? AND date_key = ?",
                arrayOf(companyId, dateKey)
            )
            var maxSeq = (seqRows.firstOrNull()?.get("max_seq") as? Number)?.toLong() ?: 0L

            val existingInvoices = driver.query(
                "SELECT invoice_number FROM invoices WHERE company_id = ? AND (invoice_number LIKE ? OR invoice_number LIKE ?)",
                arrayOf(companyId, "INV-$dateKey-%", "INV-%-$dateKey-%")
            )
            for (r in existingInvoices) {
                val invNo = (r["invoice_number"] as? String) ?: continue
                val rawSuffix = invNo.substringAfterLast('-', "")
                if (rawSuffix.length !in 1..6 || !rawSuffix.all { it.isDigit() }) continue
                val suffix = rawSuffix.toLongOrNull() ?: continue
                if (suffix > maxSeq) maxSeq = suffix
            }

            val nextSeq = maxSeq + 1L
            driver.upsert(
                table = "gateway_invoice_sequences",
                whereClause = "company_id = ? AND gateway_series = ? AND date_key = ?",
                whereArgs = arrayOf(companyId, cleanSeries, dateKey),
                insertSql = "INSERT INTO gateway_invoice_sequences (company_id, gateway_series, date_key, last_seq) VALUES (?, ?, ?, ?)",
                insertArgs = arrayOf(companyId, cleanSeries, dateKey, nextSeq),
                updateSql = "UPDATE gateway_invoice_sequences SET last_seq = ? WHERE company_id = ? AND gateway_series = ? AND date_key = ?",
                updateArgs = arrayOf(nextSeq, companyId, cleanSeries, dateKey)
            )
            "INV-$dateKey-${nextSeq.toString().padStart(5, '0')}"
        }
    }

    suspend fun allocateNextParcelNumber(
        companyId: String,
        dateKey: String
    ): String = writeMutex.withLock {
        driver.inImmediateTransaction {
            val seqRows = driver.query(
                "SELECT last_seq FROM gateway_daily_sequences WHERE company_id = ? AND seq_type = 'PARCEL' AND date_key = ?",
                arrayOf(companyId, dateKey)
            )
            var maxSeq = (seqRows.firstOrNull()?.get("last_seq") as? Number)?.toLong() ?: 0L

            val invRefs = driver.query(
                "SELECT parcel_order_number AS ref FROM invoices WHERE company_id = ? AND parcel_order_number LIKE ? UNION ALL SELECT parcel_order_number AS ref FROM kots WHERE company_id = ? AND parcel_order_number LIKE ?",
                arrayOf(companyId, "PCL-$dateKey-%", companyId, "PCL-$dateKey-%")
            )
            for (r in invRefs) {
                val ref = (r["ref"] as? String) ?: continue
                val rawSuffix = ref.substringAfterLast('-', "")
                if (rawSuffix.length !in 1..6 || !rawSuffix.all { it.isDigit() }) continue
                val suffix = rawSuffix.toLongOrNull() ?: continue
                if (suffix > maxSeq) maxSeq = suffix
            }

            val nextSeq = maxSeq + 1L
            driver.upsert(
                table = "gateway_daily_sequences",
                whereClause = "company_id = ? AND seq_type = 'PARCEL' AND date_key = ?",
                whereArgs = arrayOf(companyId, dateKey),
                insertSql = "INSERT INTO gateway_daily_sequences (company_id, seq_type, date_key, last_seq) VALUES (?, 'PARCEL', ?, ?)",
                insertArgs = arrayOf(companyId, dateKey, nextSeq),
                updateSql = "UPDATE gateway_daily_sequences SET last_seq = ? WHERE company_id = ? AND seq_type = 'PARCEL' AND date_key = ?",
                updateArgs = arrayOf(nextSeq, companyId, dateKey)
            )
            "PCL-$dateKey-${nextSeq.toString().padStart(4, '0')}"
        }
    }

    suspend fun allocateNextKotNumber(
        companyId: String,
        orderType: String,
        dateKey: String = java.time.format.DateTimeFormatter.ofPattern("yyyyMMdd").withZone(java.time.ZoneId.of("Asia/Kolkata")).format(java.time.Instant.now())
    ): String = writeMutex.withLock {
        val isParcel = orderType.equals("PARCEL", ignoreCase = true)
        val kotPrefix = if (isParcel) "KOT-P-$dateKey" else "KOT-D-$dateKey"
        val seqType = if (isParcel) "KOT_PARCEL" else "KOT_DINE_IN"
        driver.inImmediateTransaction {
            val seqRows = driver.query(
                "SELECT last_seq FROM gateway_daily_sequences WHERE company_id = ? AND seq_type = ? AND date_key = ?",
                arrayOf(companyId, seqType, dateKey)
            )
            var maxSeq = (seqRows.firstOrNull()?.get("last_seq") as? Number)?.toLong() ?: 0L

            val existingKots = driver.query(
                "SELECT kot_number FROM kots WHERE company_id = ? AND kot_number LIKE ?",
                arrayOf(companyId, "$kotPrefix-%")
            )
            for (r in existingKots) {
                val kn = (r["kot_number"] as? String) ?: continue
                val rawSuffix = kn.removePrefix("$kotPrefix-")
                if (rawSuffix.length != 5 || !rawSuffix.all { it.isDigit() }) continue
                val suffix = rawSuffix.toLongOrNull() ?: continue
                if (suffix > maxSeq) maxSeq = suffix
            }

            val nextSeq = maxSeq + 1L
            driver.upsert(
                table = "gateway_daily_sequences",
                whereClause = "company_id = ? AND seq_type = ? AND date_key = ?",
                whereArgs = arrayOf(companyId, seqType, dateKey),
                insertSql = "INSERT INTO gateway_daily_sequences (company_id, seq_type, date_key, last_seq) VALUES (?, ?, ?, ?)",
                insertArgs = arrayOf(companyId, seqType, dateKey, nextSeq),
                updateSql = "UPDATE gateway_daily_sequences SET last_seq = ? WHERE company_id = ? AND seq_type = ? AND date_key = ?",
                updateArgs = arrayOf(nextSeq, companyId, seqType, dateKey)
            )
            "$kotPrefix-${nextSeq.toString().padStart(5, '0')}"
        }
    }
}
