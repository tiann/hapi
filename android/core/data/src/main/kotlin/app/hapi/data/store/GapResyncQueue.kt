package app.hapi.data.store

import java.util.PriorityQueue
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Priority order for SSE gap-resync work (lowest ordinal runs first):
 *
 * 1. [MESSAGES]: current open session's message window catch-up & queued-state reconciliation.
 * 2. [DETAIL]: current open session's detail (`GET /api/sessions/:id`).
 * 3. [NORMAL]: session list (`GET /api/sessions`), machines (`GET /api/machines`), active session tasks.
 * 4. [BACKGROUND]: non-active cached task lists refreshed after a global gap.
 */
enum class GapResyncPriority {
    MESSAGES,
    DETAIL,
    NORMAL,
    BACKGROUND,
}

data class GapResyncTask(
    val key: String,
    val priority: GapResyncPriority = GapResyncPriority.NORMAL,
    val run: suspend () -> Unit,
)

data class GapResyncStats(
    val inFlight: Int,
    val queued: Int,
)

/**
 * Concurrency-bounded, priority-ordered, key-deduplicating queue for SSE gap
 * recovery (web `createGapResyncQueue`, #19).
 *
 * - At most [maxConcurrency] (default 3) tasks run concurrently so a recovering
 *   weak network is never flooded with simultaneous full-resync GETs.
 * - Duplicate keys (e.g. Global SSE and Session SSE both reporting a gap at
 *   once) share the same in-flight or queued [Deferred] instead of consuming
 *   another slot or firing duplicate HTTP requests.
 * - Each running step is bounded by [stepTimeoutMs] so a wedged request cannot
 *   permanently hold a slot.
 */
class GapResyncQueue(
    private val scope: CoroutineScope,
    private val maxConcurrency: Int = DEFAULT_MAX_CONCURRENCY,
    private val stepTimeoutMs: Long = DEFAULT_STEP_TIMEOUT_MS,
) {
    init {
        require(maxConcurrency > 0) { "maxConcurrency must be positive" }
        require(stepTimeoutMs > 0L) { "stepTimeoutMs must be positive" }
    }

    private class WaitingEntry(
        val key: String,
        var priority: GapResyncPriority,
        val seq: Long,
        val run: suspend () -> Unit,
        val deferred: CompletableDeferred<Unit> = CompletableDeferred(),
    )

    private val lock = Any()
    private val sequence = AtomicLong(0L)
    private val waiting = PriorityQueue<WaitingEntry>(
        compareBy<WaitingEntry> { it.priority.ordinal }.thenBy { it.seq },
    )
    private val waitingByKey = HashMap<String, WaitingEntry>()
    private val inFlightByKey = HashMap<String, CompletableDeferred<Unit>>()
    private var inFlightCount = 0

    fun enqueue(task: GapResyncTask): Deferred<Unit> = enqueueBatch(listOf(task)).single()

    /**
     * Enqueues every task in [tasks] before starting any slot so higher-priority
     * items in the batch always claim slots ahead of lower-priority ones.
     */
    fun enqueueBatch(tasks: List<GapResyncTask>): List<Deferred<Unit>> {
        if (tasks.isEmpty()) return emptyList()
        val deferreds = ArrayList<Deferred<Unit>>(tasks.size)
        val toStart = ArrayList<WaitingEntry>()
        synchronized(lock) {
            for (task in tasks) {
                val running = inFlightByKey[task.key]
                if (running != null) {
                    deferreds += running
                    continue
                }
                val alreadyQueued = waitingByKey[task.key]
                if (alreadyQueued != null) {
                    if (task.priority.ordinal < alreadyQueued.priority.ordinal) {
                        waiting.remove(alreadyQueued)
                        alreadyQueued.priority = task.priority
                        waiting.add(alreadyQueued)
                    }
                    deferreds += alreadyQueued.deferred
                    continue
                }
                val entry = WaitingEntry(
                    key = task.key,
                    priority = task.priority,
                    seq = sequence.incrementAndGet(),
                    run = task.run,
                )
                waiting.add(entry)
                waitingByKey[task.key] = entry
                deferreds += entry.deferred
            }
            drainReadyLocked(toStart)
        }
        toStart.forEach(::launchEntry)
        return deferreds
    }

    fun stats(): GapResyncStats = synchronized(lock) {
        GapResyncStats(inFlight = inFlightCount, queued = waiting.size)
    }

    private fun drainReadyLocked(out: MutableList<WaitingEntry>) {
        while (inFlightCount < maxConcurrency) {
            val next = waiting.poll() ?: break
            waitingByKey.remove(next.key)
            inFlightCount += 1
            inFlightByKey[next.key] = next.deferred
            out += next
        }
    }

    private fun launchEntry(entry: WaitingEntry) {
        scope.launch {
            try {
                withTimeoutOrNull(stepTimeoutMs) {
                    entry.run()
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // Step failures surface through their owning store's error/warning state.
            } finally {
                val nextBatch = ArrayList<WaitingEntry>()
                synchronized(lock) {
                    if (inFlightByKey[entry.key] === entry.deferred) {
                        inFlightByKey.remove(entry.key)
                    }
                    inFlightCount -= 1
                    drainReadyLocked(nextBatch)
                }
                entry.deferred.complete(Unit)
                nextBatch.forEach(::launchEntry)
            }
        }
    }

    companion object {
        const val DEFAULT_MAX_CONCURRENCY: Int = 3
        const val DEFAULT_STEP_TIMEOUT_MS: Long = 30_000L
    }
}
