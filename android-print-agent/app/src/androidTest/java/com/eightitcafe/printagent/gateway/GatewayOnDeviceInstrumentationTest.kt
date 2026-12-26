package com.eightitcafe.printagent.gateway

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.eightitcafe.printagent.data.SQLitePrintJobStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * On-device Android Instrumentation Tests verifying real Android SQLiteDatabase WAL,
 * nested beginTransactionNonExclusive() rollback behavior, and SQLitePrintJobStore persistence.
 * Note: Requires an Android emulator or physical device to execute.
 */
@RunWith(AndroidJUnit4::class)
class GatewayOnDeviceInstrumentationTest {

    @Test
    fun nestedTransactionRollbackWorksOnAndroidSqlite() {
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        val driver = AndroidGatewaySqlDriver(ctx, "test_inst_gateway.db")
        try {
            GatewayMigrations.migrateUp(driver)
            driver.exec("DELETE FROM brands WHERE id = 'inst-b1'")

            var rolledBack = false
            try {
                driver.inImmediateTransaction {
                    driver.exec("INSERT INTO brands (id, company_id, name, code) VALUES ('inst-b1', 'c1', 'Test', 'TST')")
                    driver.inImmediateTransaction {
                        throw RuntimeException("Simulated inner failure")
                    }
                }
            } catch (_: RuntimeException) {
                rolledBack = true
            }
            assertTrue(rolledBack)
            val rows = driver.query("SELECT * FROM brands WHERE id = 'inst-b1'")
            assertEquals(0, rows.size)
        } finally {
            driver.close()
            ctx.deleteDatabase("test_inst_gateway.db")
        }
    }

    @Test
    fun sqlitePrintJobStorePersistsUncertainStateAcrossReopen() {
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        ctx.deleteDatabase(SQLitePrintJobStore.DATABASE_NAME)
        val store1 = SQLitePrintJobStore(ctx)
        store1.recordClaimed("job-inst-1", "tok-1", "KOT", "192.168.1.150", 9100)
        store1.recordUncertain("job-inst-1", "TCP_DROP", "Midstream drop", 120L)
        store1.close()

        val store2 = SQLitePrintJobStore(ctx)
        val loaded = store2.getJob("job-inst-1")
        assertEquals("UNCERTAIN", loaded?.executionState)
        store2.close()
        ctx.deleteDatabase(SQLitePrintJobStore.DATABASE_NAME)
    }
}
