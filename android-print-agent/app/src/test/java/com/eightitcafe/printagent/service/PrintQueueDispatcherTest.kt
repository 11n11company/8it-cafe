package com.eightitcafe.printagent.service

import com.eightitcafe.printagent.data.ClaimedPrintJob
import com.eightitcafe.printagent.data.PrintJobPayload
import com.eightitcafe.printagent.data.PrinterConfig
import com.eightitcafe.printagent.network.ApiClient
import com.eightitcafe.printagent.network.SessionResult
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class PrintQueueDispatcherTest {

    private fun makeJob(id: String, role: String): ClaimedPrintJob {
        val jobType = if (role == "COUNTER_RECEIPT") "RECEIPT" else "KOT"
        return ClaimedPrintJob(
            id = id,
            companyId = "comp-1",
            printerId = if (role == "COUNTER_RECEIPT") "prn-cashier" else "prn-kitchen",
            jobType = jobType,
            payload = PrintJobPayload(title = "$jobType $id", header = "8itcafe & Seri's Hub"),
            printer = PrinterConfig(id = if (role == "COUNTER_RECEIPT") "prn-cashier" else "prn-kitchen", printerRole = role)
        )
    }

    @Test
    fun `cashier receipt executes independently while kitchen worker is busy`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val kitchenQueue = ConcurrentLinkedQueue<ClaimedPrintJob>().apply {
            repeat(10) { add(makeJob("kot-$it", "KITCHEN_KOT")) }
        }
        val cashierQueue = ConcurrentLinkedQueue<ClaimedPrintJob>().apply {
            add(makeJob("rcpt-1", "COUNTER_RECEIPT"))
        }
        val completedOrder = ConcurrentLinkedQueue<String>()

        val dispatcher = PrintQueueDispatcher(
            scope = scope,
            isWaiterDevice = false,
            isNetworkOnline = { true },
            isWsConnected = { true },
            pollIntervalMsProvider = { 1500L },
            wsSafetyPollMs = 20_000L,
            claimBatch = { role, limit, _ ->
                val list = mutableListOf<ClaimedPrintJob>()
                val src = when (role) {
                    "KITCHEN_KOT" -> kitchenQueue
                    "COUNTER_RECEIPT" -> cashierQueue
                    else -> if (!kitchenQueue.isEmpty()) kitchenQueue else cashierQueue
                }
                while (list.size < limit) {
                    val j = src.poll() ?: break
                    list.add(j)
                }
                SessionResult.Ok(ApiClient.ClaimedBatch(list, hasMore = !src.isEmpty()))
            },
            processJob = { job ->
                if (job.jobType == "KOT") {
                    delay(40L) // slow kitchen print
                } else {
                    delay(5L) // fast cashier receipt
                }
                completedOrder.add(job.id)
                true
            },
            onCredentialsRejected = {},
            onLog = {}
        )

        dispatcher.start()
        delay(250L)
        dispatcher.stop()
        scope.cancel()

        assertTrue("Cashier receipt must complete without waiting for all 10 KOTs", completedOrder.contains("rcpt-1"))
        val receiptIndex = completedOrder.indexOf("rcpt-1")
        assertTrue("Receipt should finish early (index=$receiptIndex)", receiptIndex <= 3)
    }

    @Test
    fun `continuous draining processes multiple batches without artificial pollInterval delay`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val kitchenQueue = ConcurrentLinkedQueue<ClaimedPrintJob>().apply {
            repeat(9) { add(makeJob("kot-$it", "KITCHEN_KOT")) }
        }
        val completed = AtomicInteger(0)

        val dispatcher = PrintQueueDispatcher(
            scope = scope,
            isWaiterDevice = true,
            isNetworkOnline = { true },
            isWsConnected = { false },
            pollIntervalMsProvider = { 5000L }, // huge poll interval proves continuous drain doesn't wait
            claimBatch = { _, limit, _ ->
                val list = mutableListOf<ClaimedPrintJob>()
                while (list.size < limit) {
                    val j = kitchenQueue.poll() ?: break
                    list.add(j)
                }
                SessionResult.Ok(ApiClient.ClaimedBatch(list, hasMore = !kitchenQueue.isEmpty()))
            },
            processJob = {
                completed.incrementAndGet()
                true
            },
            onCredentialsRejected = {},
            onLog = {}
        )

        val startMs = System.currentTimeMillis()
        dispatcher.start()
        while (completed.get() < 9 && System.currentTimeMillis() - startMs < 2000L) {
            delay(20L)
        }
        val elapsedMs = System.currentTimeMillis() - startMs
        dispatcher.stop()
        scope.cancel()

        assertEquals(9, completed.get())
        assertTrue("Draining 9 jobs must not wait for 5000ms poll interval (elapsed=${elapsedMs}ms)", elapsedMs < 1500L)
    }

    @Test
    fun `shared idle coordinator uses single combined poll per interval and coalesces busy wakeups`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val totalPolls = AtomicInteger(0)
        val processedIds = ConcurrentLinkedQueue<String>()
        val kitchenQueue = ConcurrentLinkedQueue<ClaimedPrintJob>()

        val dispatcher = PrintQueueDispatcher(
            scope = scope,
            isWaiterDevice = false,
            isNetworkOnline = { true },
            isWsConnected = { false },
            pollIntervalMsProvider = { 100L },
            claimBatch = { role, limit, _ ->
                totalPolls.incrementAndGet()
                val list = mutableListOf<ClaimedPrintJob>()
                if (role == null || role == "KITCHEN_KOT") {
                    while (list.size < limit) {
                        val j = kitchenQueue.poll() ?: break
                        list.add(j)
                    }
                }
                SessionResult.Ok(ApiClient.ClaimedBatch(list, hasMore = !kitchenQueue.isEmpty()))
            },
            processJob = { job ->
                delay(50L)
                processedIds.add(job.id)
                true
            },
            onCredentialsRejected = {},
            onLog = {}
        )

        dispatcher.start()
        delay(350L) // ~3 idle ticks -> should be ~3 shared polls (+2 initial startup), not 6+
        val pollsWhileIdle = totalPolls.get()
        assertTrue("Idle shared polls should stay bounded (got $pollsWhileIdle)", pollsWhileIdle <= 6)

        // Enqueue job and send duplicate wakeups while worker may be busy
        kitchenQueue.add(makeJob("wake-1", "KITCHEN_KOT"))
        dispatcher.wakeRole("KITCHEN_KOT")
        dispatcher.wakeRole("KITCHEN_KOT")
        dispatcher.wakeRole("KITCHEN_KOT")
        delay(150L)
        dispatcher.stop()
        scope.cancel()

        assertTrue(processedIds.contains("wake-1"))
    }

    @Test
    fun `credential rejection halts dispatcher cleanly`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val halted = AtomicBoolean(false)

        val dispatcher = PrintQueueDispatcher(
            scope = scope,
            isWaiterDevice = true,
            isNetworkOnline = { true },
            isWsConnected = { true },
            pollIntervalMsProvider = { 1500L },
            claimBatch = { _, _, _ -> SessionResult.CredentialsRejected("Revoked") },
            processJob = { true },
            onCredentialsRejected = { halted.set(true) },
            onLog = {}
        )

        dispatcher.start()
        delay(150L)
        dispatcher.stop()
        scope.cancel()

        assertTrue(halted.get())
    }
}
