package app.hapi.data.sse

import app.hapi.data.api.ApiError
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout

/**
 * `POST /api/visibility` reporting (B-M3ab / OPT-17): tracks the hub-minted
 * subscription id of the live SSE pipes and reports foreground/background flips
 * so the hub can suppress redundant push notifications while the app is visibly
 * connected and start the `hold=true` teardown timer when backgrounded.
 *
 * Dual-subscription slot model: at any moment at most **two** subscriptions are
 * tracked — [Slot.Global] (`all=true`) and [Slot.Session] (the active chat's
 * `sessionId=<id>`). A newer handshake in the same slot atomically overwrites
 * the previous subscription id, and [onClose] / [onUnsubscribe] clear closed or
 * unsubscribed pipes immediately so historical sessions never accumulate.
 *
 * Connect-time visibility already rides the SSE URL (`SseEngine` includes
 * `visibility=visible|hidden`), so only *transitions after connect* need a
 * POST. `hidden` reports use a short per-attempt timeout ([requestTimeoutMs])
 * with bounded fast retries ([hiddenRetryDelaysMs]) on transient failures
 * (timeout, network error, 408/429/5xx) so backgrounding does not silently lose
 * `hold=true` teardown or FCM push delivery. `404`/`401` mean the subscription
 * is dead/invalid server-side — the entry is removed immediately without retry.
 */
class VisibilityReporter(
    private val setVisibility: suspend (subscriptionId: String, visibility: String) -> Unit,
    private val scope: CoroutineScope,
    private val requestTimeoutMs: Long = DEFAULT_REQUEST_TIMEOUT_MS,
    private val hiddenRetryDelaysMs: List<Long> = DEFAULT_HIDDEN_RETRY_DELAYS_MS,
) {
    private enum class Slot {
        Global,
        Session,
    }

    private data class TrackedSubscription(
        val key: SseSubscriptionKey,
        val subscriptionId: String,
    )

    private val lock = Any()
    private val slots = mutableMapOf<Slot, TrackedSubscription>()
    private val inFlightReports = mutableMapOf<Slot, Job>()
    private var foreground = true

    /**
     * Handshake hook (`SyncTargets.onHandshake`): remember [subscriptionId] in
     * its fixed slot ([Slot.Global] or [Slot.Session]), replacing any previous
     * subscription in that slot. If the app already went to background while
     * this connection was opening (its URL carried `visibility=visible`),
     * report `hidden` right away so the hub's `hold` countdown starts for it.
     */
    fun onHandshake(key: SseSubscriptionKey, subscriptionId: String?) {
        if (subscriptionId == null) return
        val slot = key.toSlot()
        val entry = TrackedSubscription(key, subscriptionId)
        var cancelledJob: Job? = null
        var nextJob: Job? = null
        synchronized(lock) {
            slots[slot] = entry
            cancelledJob = inFlightReports.remove(slot)
            if (!foreground) {
                nextJob = createReportJobLocked(slot, entry, VISIBILITY_HIDDEN)
            }
        }
        cancelledJob?.cancel()
        nextJob?.start()
    }

    /**
     * Connection-closed hook (`SseEngine`): drop [subscriptionId] once its SSE
     * attempt ends (EOF, error, cancellation, or replacement) so dead server
     * ids are never reported on future foreground/background flips.
     */
    fun onClose(subscriptionId: String?) {
        if (subscriptionId == null) return
        val cancelledJobs = synchronized(lock) {
            val matchedSlots = slots.entries
                .filter { it.value.subscriptionId == subscriptionId }
                .map { it.key }
            matchedSlots.mapNotNull { slot ->
                slots.remove(slot)
                inFlightReports.remove(slot)
            }
        }
        cancelledJobs.forEach { it.cancel() }
    }

    /**
     * Unsubscribe hook (`SseEngine.unsubscribe`): drop [key]'s tracked
     * subscription immediately if it is still the active entry in its slot. A
     * newer session that has already replaced [Slot.Session] is left untouched.
     */
    fun onUnsubscribe(key: SseSubscriptionKey) {
        val cancelledJob = synchronized(lock) {
            val slot = key.toSlot()
            if (slots[slot]?.key != key) return
            slots.remove(slot)
            inFlightReports.remove(slot)
        }
        cancelledJob?.cancel()
    }

    /** Lifecycle input: report the flip concurrently to every tracked live slot (≤ 2). */
    fun setForeground(isForeground: Boolean) {
        val visibility = if (isForeground) VISIBILITY_VISIBLE else VISIBILITY_HIDDEN
        val cancelledJobs = mutableListOf<Job>()
        val nextJobs = mutableListOf<Job>()
        synchronized(lock) {
            if (foreground == isForeground) return
            foreground = isForeground
            // Cancel any previous in-flight reports (e.g. a hidden retry backoff)
            // even for slots that have since closed, so a stale flip can never
            // outrace this newer visibility state.
            cancelledJobs += inFlightReports.values
            inFlightReports.clear()
            for ((slot, entry) in slots.entries.toList()) {
                nextJobs += createReportJobLocked(slot, entry, visibility)
            }
        }
        cancelledJobs.forEach { it.cancel() }
        nextJobs.forEach { it.start() }
    }

    /** Snapshot of currently tracked subscription ids (at most 2); exposed for tests. */
    internal fun activeSubscriptionIds(): Set<String> = synchronized(lock) {
        slots.values.mapTo(mutableSetOf()) { it.subscriptionId }
    }

    private fun createReportJobLocked(
        slot: Slot,
        entry: TrackedSubscription,
        visibility: String,
    ): Job {
        var jobRef: Job? = null
        val job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                reportOne(slot, entry, visibility)
            } finally {
                synchronized(lock) {
                    if (inFlightReports[slot] === jobRef) {
                        inFlightReports.remove(slot)
                    }
                }
            }
        }
        jobRef = job
        inFlightReports[slot] = job
        return job
    }

    private suspend fun reportOne(slot: Slot, entry: TrackedSubscription, visibility: String) {
        val isHidden = visibility == VISIBILITY_HIDDEN
        val retryDelays = if (isHidden) hiddenRetryDelaysMs else emptyList()
        var attempt = 0
        while (true) {
            if (!isStillTracked(slot, entry.subscriptionId, expectedForeground = !isHidden)) return

            val shouldRetry = try {
                withTimeout(requestTimeoutMs) {
                    setVisibility(entry.subscriptionId, visibility)
                }
                return
            } catch (_: TimeoutCancellationException) {
                currentCoroutineContext().ensureActive()
                isHidden
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: ApiError) {
                if (error.status == 404 || error.status == 401) {
                    removeIfMatches(slot, entry.subscriptionId)
                    false
                } else {
                    isHidden && isRetryableStatus(error.status)
                }
            } catch (_: Exception) {
                // Offline / transient transport error: retryable for hidden.
                isHidden
            }

            if (!shouldRetry || attempt >= retryDelays.size) return
            delay(retryDelays[attempt])
            attempt += 1
        }
    }

    private fun isStillTracked(
        slot: Slot,
        subscriptionId: String,
        expectedForeground: Boolean,
    ): Boolean = synchronized(lock) {
        foreground == expectedForeground && slots[slot]?.subscriptionId == subscriptionId
    }

    private fun removeIfMatches(slot: Slot, subscriptionId: String) {
        synchronized(lock) {
            if (slots[slot]?.subscriptionId == subscriptionId) {
                slots.remove(slot)
            }
        }
    }

    private fun SseSubscriptionKey.toSlot(): Slot = when (this) {
        is SseSubscriptionKey.Global -> Slot.Global
        is SseSubscriptionKey.Session -> Slot.Session
    }

    private fun isRetryableStatus(status: Int): Boolean =
        status == 408 || status == 429 || status in 500..599

    companion object {
        const val DEFAULT_REQUEST_TIMEOUT_MS: Long = 5_000L
        val DEFAULT_HIDDEN_RETRY_DELAYS_MS: List<Long> = listOf(400L, 1_200L)

        private const val VISIBILITY_VISIBLE = "visible"
        private const val VISIBILITY_HIDDEN = "hidden"
    }
}
