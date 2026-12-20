package com.eightitcafe.printagent.service

import com.eightitcafe.printagent.data.ClaimedPrintJob
import com.eightitcafe.printagent.network.ApiClient
import com.eightitcafe.printagent.network.SessionResult
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Coordinates independent per-printer execution workers (`KITCHEN_KOT` and `COUNTER_RECEIPT`)
 * with a single shared idle polling timer so idle HTTP traffic never doubles across workers,
 * while busy workers drain their own printer queues continuously with zero artificial delay.
 */
class PrintQueueDispatcher(
    private val scope: CoroutineScope,
    private val isWaiterDevice: Boolean,
    private val isNetworkOnline: () -> Boolean,
    private val isWsConnected: () -> Boolean,
    private val pollIntervalMsProvider: () -> Long,
    private val wsSafetyPollMs: Long = 20_000L,
    private val claimBatch: suspend (printerRole: String?, limit: Int, leaseSeconds: Int) -> SessionResult<ApiClient.ClaimedBatch>,
    private val processJob: suspend (ClaimedPrintJob) -> Boolean,
    private val onCredentialsRejected: (String) -> Unit,
    private val onLog: (String) -> Unit
) {
    private val kitchenWakeup = Channel<Unit>(Channel.CONFLATED)
    private val cashierWakeup = Channel<Unit>(Channel.CONFLATED)
    private val kitchenQueue = Channel<ClaimedPrintJob>(Channel.UNLIMITED)
    private val cashierQueue = Channel<ClaimedPrintJob>(Channel.UNLIMITED)

    @Volatile var isKitchenBusy: Boolean = false
        private set
    @Volatile var isCashierBusy: Boolean = false
        private set
    @Volatile private var running: Boolean = false

    private var kitchenJob: Job? = null
    private var cashierJob: Job? = null
    private var sharedIdleJob: Job? = null

    fun start() {
        if (running) return
        running = true
        kitchenJob = scope.launch { runRoleWorker("KITCHEN_KOT", kitchenWakeup, kitchenQueue) { isKitchenBusy = it } }
        if (!isWaiterDevice) {
            cashierJob = scope.launch { runRoleWorker("COUNTER_RECEIPT", cashierWakeup, cashierQueue) { isCashierBusy = it } }
        }
        sharedIdleJob = scope.launch { runSharedIdleCoordinator() }
    }

    fun stop() {
        running = false
        sharedIdleJob?.cancel()
        sharedIdleJob = null
        kitchenJob?.cancel()
        kitchenJob = null
        cashierJob?.cancel()
        cashierJob = null
    }

    fun wakeRole(roleHint: String?) {
        when (roleHint) {
            "KITCHEN_KOT" -> kitchenWakeup.trySend(Unit)
            "COUNTER_RECEIPT" -> if (!isWaiterDevice) cashierWakeup.trySend(Unit)
            else -> {
                kitchenWakeup.trySend(Unit)
                if (!isWaiterDevice) cashierWakeup.trySend(Unit)
            }
        }
    }

    private fun routePrefetchedJobs(jobs: List<ClaimedPrintJob>) {
        for (job in jobs) {
            val isKitchen = job.jobType == "KOT" || job.jobType == "KOT_CANCELLATION" ||
                job.printer?.printerRole == "KITCHEN_KOT"
            if (isKitchen || isWaiterDevice) {
                kitchenQueue.trySend(job)
                kitchenWakeup.trySend(Unit)
            } else {
                cashierQueue.trySend(job)
                cashierWakeup.trySend(Unit)
            }
        }
    }

    /**
     * Single shared idle coordinator:
     * When both workers are idle, issues ONE shared claim poll per idle interval
     * (1.5s fallback when WS down, 20s safety check when WS healthy) instead of 2x polling.
     */
    private suspend fun runSharedIdleCoordinator() {
        var consecutiveErrors = 0
        while (scope.isActive && running) {
            val waitMs = if (isWsConnected()) wsSafetyPollMs else pollIntervalMsProvider()
            delay(waitMs)
            if (!running || !isNetworkOnline()) continue

            // If both workers are already busy draining, don't issue an extra idle poll
            if (isKitchenBusy && (isWaiterDevice || isCashierBusy)) continue

            // If one worker is busy (e.g. kitchen printing 100 KOTs) and cashier is idle,
            // only poll for the idle role so we don't accidentally block behind kitchen!
            val targetRole: String? = when {
                !isKitchenBusy && !isWaiterDevice && !isCashierBusy -> null // shared unfiltered poll!
                !isKitchenBusy -> "KITCHEN_KOT"
                !isWaiterDevice && !isCashierBusy -> "COUNTER_RECEIPT"
                else -> continue
            }

            try {
                when (val poll = claimBatch(targetRole, 3, 60)) {
                    is SessionResult.Ok -> {
                        consecutiveErrors = 0
                        if (poll.value.jobs.isNotEmpty()) {
                            routePrefetchedJobs(poll.value.jobs)
                        }
                    }
                    is SessionResult.CredentialsRejected -> {
                        onCredentialsRejected(poll.message)
                        return
                    }
                    is SessionResult.Unavailable -> {
                        consecutiveErrors++
                        val backoff = (1000L shl (consecutiveErrors - 1).coerceAtMost(5)).coerceAtMost(30_000L)
                        onLog("Shared idle poll warning: ${poll.message} (backoff ${backoff / 1000}s)")
                        delay(backoff)
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                onLog("Shared idle coordinator error: ${e.javaClass.simpleName}")
            }
        }
    }

    private suspend fun runRoleWorker(
        printerRole: String,
        wakeupChannel: Channel<Unit>,
        prefetchedQueue: Channel<ClaimedPrintJob>,
        setBusy: (Boolean) -> Unit
    ) {
        val batchLimit = 3
        var consecutiveErrors = 0

        // Initial startup drain
        wakeupChannel.trySend(Unit)

        while (scope.isActive && running) {
            withTimeoutOrNull(60_000L) {
                wakeupChannel.receive()
            }
            if (!running) break
            if (!isNetworkOnline()) {
                delay(1000L)
                continue
            }

            setBusy(true)
            try {
                // 1. Drain any jobs prefetched by the shared idle coordinator
                while (scope.isActive && running) {
                    val prefetched = prefetchedQueue.tryReceive().getOrNull() ?: break
                    if (!processJob(prefetched)) return
                }

                // 2. Continuously claim & drain this role's remaining queue with ZERO artificial delay
                while (scope.isActive && running && isNetworkOnline()) {
                    when (val poll = claimBatch(printerRole, batchLimit, 60)) {
                        is SessionResult.Ok -> {
                            consecutiveErrors = 0
                            val batch = poll.value
                            if (batch.jobs.isEmpty()) break
                            for (job in batch.jobs) {
                                if (!processJob(job)) return
                            }
                            if (!batch.hasMore && batch.jobs.size < batchLimit) {
                                break
                            }
                        }
                        is SessionResult.CredentialsRejected -> {
                            onCredentialsRejected(poll.message)
                            return
                        }
                        is SessionResult.Unavailable -> {
                            consecutiveErrors++
                            val backoff = maxOf(poll.retryAfterMs ?: 0L, (1000L shl (consecutiveErrors - 1).coerceAtMost(5)).coerceAtMost(30_000L))
                            onLog("[$printerRole] Claim backoff ${backoff / 1000}s: ${poll.message}")
                            delay(backoff)
                            break
                        }
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                onLog("[$printerRole] Worker error: ${e.javaClass.simpleName}")
            } finally {
                setBusy(false)
            }
        }
    }
}
