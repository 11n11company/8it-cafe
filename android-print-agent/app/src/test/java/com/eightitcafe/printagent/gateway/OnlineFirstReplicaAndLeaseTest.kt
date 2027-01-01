package com.eightitcafe.printagent.gateway

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.sql.Connection
import java.sql.DriverManager
import java.time.Instant

class OnlineFirstReplicaAndLeaseTest {

    private class JdbcDriver(private val conn: Connection, private val path: String) : GatewaySqlDriver {
        override fun exec(sql: String, args: Array<Any?>) {
            conn.prepareStatement(sql).use { st ->
                args.forEachIndexed { idx, v -> st.setObject(idx + 1, v) }
                st.executeUpdate()
            }
        }

        override fun query(sql: String, args: Array<Any?>): List<Map<String, Any?>> {
            conn.prepareStatement(sql).use { st ->
                args.forEachIndexed { idx, v -> st.setObject(idx + 1, v) }
                st.executeQuery().use { rs ->
                    val meta = rs.metaData
                    val out = mutableListOf<Map<String, Any?>>()
                    while (rs.next()) {
                        val row = linkedMapOf<String, Any?>()
                        for (i in 1..meta.columnCount) {
                            row[meta.getColumnName(i)] = rs.getObject(i)
                        }
                        out.add(row)
                    }
                    return out
                }
            }
        }

        private var txDepth = 0
        override fun <T> inImmediateTransaction(block: () -> T): T {
            val isOuter = txDepth == 0
            val prev = conn.autoCommit
            if (isOuter) conn.autoCommit = false
            txDepth++
            return try {
                val res = block()
                if (isOuter) conn.commit()
                res
            } catch (t: Throwable) {
                if (isOuter) conn.rollback()
                throw t
            } finally {
                txDepth--
                if (isOuter) conn.autoCommit = prev
            }
        }

        override fun checkpointWal() {}
        override fun databasePath(): String = path
        override fun close() { conn.close() }
    }

    private fun newDriver(): Pair<JdbcDriver, File> {
        val dbFile = File.createTempFile("online_first_test_", ".db").apply { deleteOnExit() }
        val conn = DriverManager.getConnection("jdbc:sqlite:${dbFile.absolutePath}")
        val driver = JdbcDriver(conn, dbFile.absolutePath)
        GatewayMigrations.migrateUp(driver)
        return driver to dbFile
    }

    private fun seedGatewayState(
        driver: JdbcDriver,
        mode: String = "CLOUD_PRIMARY",
        leaseEnabled: Int = 1,
        leaseUntilIso: String? = Instant.now().plusSeconds(120).toString(),
        clockOffsetMs: Long = 0L
    ) {
        val now = Instant.now().toString()
        driver.exec(
            """
            INSERT INTO gateway_state (
                id, gateway_id, company_id, outlet_id, gateway_name, gateway_series,
                cloud_base_url, authority_generation, config_version, authority_mode,
                last_replica_seq, failover_lease_enabled, cloud_writer_lease_until, clock_offset_ms, updated_at
            ) VALUES (1, 'gw-1', 'comp-1', 'out-1', '8ITCAFETAB', 'G1', 'https://example.test', 2, 5, ?, 0, ?, ?, ?, ?)
            """.trimIndent(),
            arrayOf(mode, leaseEnabled, leaseUntilIso, clockOffsetMs, now)
        )
    }

    @Test
    fun `requireGatewayAuthority blocks writes in CLOUD_PRIMARY and RECOVERY_REQUIRED`() {
        val (driver, dbFile) = newDriver()
        try {
            seedGatewayState(driver, mode = "CLOUD_PRIMARY")
            val exCloud = runCatching {
                AndroidPosSupport.requireGatewayAuthority(driver, "comp-1")
            }.exceptionOrNull() as? GatewaySecurityException
            assertEquals("CLOUD_AUTHORITY_ACTIVE", exCloud?.code)
            assertEquals(409, exCloud?.httpStatus)

            driver.exec("UPDATE gateway_state SET authority_mode = 'RECOVERY_REQUIRED' WHERE id = 1")
            val exRec = runCatching {
                AndroidPosSupport.requireGatewayAuthority(driver, "comp-1")
            }.exceptionOrNull() as? GatewaySecurityException
            assertEquals("RECOVERY_REQUIRED", exRec?.code)
            assertEquals(409, exRec?.httpStatus)

            driver.exec("UPDATE gateway_state SET authority_mode = 'LOCAL_FAILOVER' WHERE id = 1")
            val ctx = AndroidPosSupport.requireGatewayAuthority(driver, "comp-1")
            assertEquals("gw-1", ctx.gatewayId)
            assertEquals(2L, ctx.authorityGeneration)
        } finally {
            driver.close()
            dbFile.delete()
        }
    }

    @Test
    fun `lease failover is blocked while cloud lease active or disabled and allowed only after expiry`() {
        val (driver, dbFile) = newDriver()
        try {
            seedGatewayState(driver, mode = "CLOUD_PRIMARY", leaseEnabled = 0, leaseUntilIso = Instant.now().minusSeconds(60).toString())
            val (okDisabled, reasonDisabled) = AndroidPosSupport.activateLocalFailoverIfLeaseExpired(driver)
            assertFalse(okDisabled)
            assertEquals("FAILOVER_LEASE_DISABLED", reasonDisabled)

            driver.exec(
                "UPDATE gateway_state SET failover_lease_enabled = 1, cloud_writer_lease_until = ? WHERE id = 1",
                arrayOf(Instant.now().plusSeconds(90).toString())
            )
            val (okActive, reasonActive) = AndroidPosSupport.activateLocalFailoverIfLeaseExpired(driver)
            assertFalse(okActive)
            assertEquals("CLOUD_LEASE_STILL_ACTIVE", reasonActive)

            driver.exec(
                "UPDATE gateway_state SET cloud_writer_lease_until = ? WHERE id = 1",
                arrayOf(Instant.now().minusSeconds(15).toString())
            )
            val (okExpired, reasonExpired) = AndroidPosSupport.activateLocalFailoverIfLeaseExpired(driver)
            assertTrue(okExpired)
            assertEquals("LEASE_EXPIRED", reasonExpired)

            val modeAfter = driver.query("SELECT authority_mode FROM gateway_state WHERE id = 1").first()["authority_mode"]
            assertEquals("LOCAL_FAILOVER", modeAfter)
        } finally {
            driver.close()
            dbFile.delete()
        }
    }

    @Test
    fun `replica deltas advance sequence HWM without creating outbox or print jobs and 50 offline bills continue seamlessly`() = runBlocking {
        val (driver, dbFile) = newDriver()
        try {
            seedGatewayState(driver, mode = "CLOUD_PRIMARY")
            val importer = CloudBootstrapImporter(driver)
            val dateKey = "20261231"
            val deltas = JSONArray().apply {
                put(JSONObject().apply {
                    put("replica_seq", 10L)
                    put("entity_type", "KOT")
                    put("payload_json", JSONObject().apply {
                        put("kot", JSONObject().apply {
                            put("id", "kot-cloud-1")
                            put("kot_number", "KOT-P-$dateKey-00007")
                            put("order_type", "PARCEL")
                            put("parcel_order_number", "PCL-$dateKey-0004")
                            put("status", "PRINTED")
                        })
                        put("items", JSONArray())
                    })
                })
                put(JSONObject().apply {
                    put("replica_seq", 11L)
                    put("entity_type", "INVOICE_BUNDLE")
                    put("payload_json", JSONObject().apply {
                        put("invoice", JSONObject().apply {
                            put("id", "inv-cloud-1")
                            put("invoice_number", "INV-$dateKey-00012")
                            put("parcel_reference", "PCL-$dateKey-0004")
                            put("grand_total_paise", 25000L)
                            put("payment_status", "PAID")
                            put("order_type", "PARCEL")
                        })
                        put("items", JSONArray())
                        put("payments", JSONArray())
                    })
                })
            }

            val appliedSeq = importer.applyReplicaDeltas("comp-1", "out-1", deltas)
            assertEquals(11L, appliedSeq)

            val outboxCnt = (driver.query("SELECT COUNT(*) AS c FROM sync_outbox").first()["c"] as Number).toInt()
            val printCnt = (driver.query("SELECT COUNT(*) AS c FROM print_jobs").first()["c"] as Number).toInt()
            assertEquals(0, outboxCnt)
            assertEquals(0, printCnt)

            val alloc = GatewaySequenceAllocator(driver)
            val firstOfflineInv = alloc.allocateNextInvoiceNumber("comp-1", "G1", dateKey)
            val firstOfflinePcl = alloc.allocateNextParcelNumber("comp-1", dateKey)
            assertEquals("INV-$dateKey-00013", firstOfflineInv)
            assertEquals("PCL-$dateKey-0005", firstOfflinePcl)

            var lastInv = firstOfflineInv
            for (i in 2..50) {
                lastInv = alloc.allocateNextInvoiceNumber("comp-1", "G1", dateKey)
            }
            assertEquals("INV-$dateKey-00062", lastInv)
        } finally {
            driver.close()
            dbFile.delete()
        }
    }

    @Test
    fun `lost lease-renewal response blocks early failover and tablet restart preserves LOCAL_FAILOVER state`() {
        val dbFile = File.createTempFile("online_first_restart_", ".db").apply { deleteOnExit() }
        var driver = JdbcDriver(DriverManager.getConnection("jdbc:sqlite:${dbFile.absolutePath}"), dbFile.absolutePath)
        try {
            GatewayMigrations.migrateUp(driver)
            val nowMs = System.currentTimeMillis()
            // Old known lease expired 20s ago, BUT a heartbeat was sent 10s ago whose response was lost!
            seedGatewayState(driver, mode = "CLOUD_PRIMARY", leaseEnabled = 1, leaseUntilIso = Instant.ofEpochMilli(nowMs - 20_000L).toString())
            val lostHeartbeatSentMs = nowMs - 10_000L
            val (blocked, blockReason) = AndroidPosSupport.activateLocalFailoverIfLeaseExpired(
                driver,
                nowMs = nowMs,
                lastUncertainHeartbeatSentMs = lostHeartbeatSentMs,
                failoverLeaseSeconds = 90L
            )
            assertFalse(blocked)
            assertEquals("UNCERTAIN_HEARTBEAT_LEASE_FLOOR_ACTIVE", blockReason)

            // Once full lease window (90s + 5s) passes after the lost heartbeat, failover is safe
            val (allowed, allowReason) = AndroidPosSupport.activateLocalFailoverIfLeaseExpired(
                driver,
                nowMs = lostHeartbeatSentMs + 96_000L,
                lastUncertainHeartbeatSentMs = lostHeartbeatSentMs,
                failoverLeaseSeconds = 90L
            )
            assertTrue(allowed)
            assertEquals("LEASE_EXPIRED", allowReason)

            // Simulate tablet restart: close SQLite and reopen from disk
            driver.close()
            driver = JdbcDriver(DriverManager.getConnection("jdbc:sqlite:${dbFile.absolutePath}"), dbFile.absolutePath)
            GatewayMigrations.migrateUp(driver)
            val ctx = AndroidPosSupport.requireGatewayAuthority(driver, "comp-1")
            assertEquals("gw-1", ctx.gatewayId)
            val mode = driver.query("SELECT authority_mode FROM gateway_state WHERE id = 1").first()["authority_mode"]
            assertEquals("LOCAL_FAILOVER", mode)

            // Verify evaluateLeaseFailover reports positive remainingWaitSeconds while lease active
            driver.exec(
                "UPDATE gateway_state SET authority_mode = 'CLOUD_PRIMARY', cloud_writer_lease_until = ? WHERE id = 1",
                arrayOf(Instant.ofEpochMilli(nowMs + 40_000L).toString())
            )
            val eval = AndroidPosSupport.evaluateLeaseFailover(driver, nowMs = nowMs)
            assertFalse(eval.allowed)
            assertEquals("CLOUD_LEASE_STILL_ACTIVE", eval.reason)
            assertTrue(eval.remainingWaitSeconds in 40L..46L)
        } finally {
            driver.close()
            dbFile.delete()
        }
    }
}
