package app.hapi.data.store

import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

@OptIn(ExperimentalCoroutinesApi::class)
class GapResyncQueueTest {

    @Test
    fun `caps concurrent in-flight tasks at 3 and preserves priority order`() = runTest {
        val queue = GapResyncQueue(backgroundScope, maxConcurrency = 3)
        val active = AtomicInteger(0)
        val peak = AtomicInteger(0)
        val startedOrder = mutableListOf<String>()
        val gates = (1..7).associate { "k$it" to CompletableDeferred<Unit>() }

        fun task(key: String, priority: GapResyncPriority) = GapResyncTask(key, priority) {
            val now = active.incrementAndGet()
            peak.updateAndGet { maxOf(it, now) }
            startedOrder += key
            try {
                gates.getValue(key).await()
            } finally {
                active.decrementAndGet()
            }
        }

        // Enqueue mixed priorities in reverse order as one batch.
        val deferreds = queue.enqueueBatch(
            listOf(
                task("k1", GapResyncPriority.BACKGROUND),
                task("k2", GapResyncPriority.NORMAL),
                task("k3", GapResyncPriority.NORMAL),
                task("k4", GapResyncPriority.DETAIL),
                task("k5", GapResyncPriority.MESSAGES),
                task("k6", GapResyncPriority.MESSAGES),
                task("k7", GapResyncPriority.BACKGROUND),
            ),
        )
        runCurrent()

        // First 3 slots must go to MESSAGES (k5, k6) + DETAIL (k4).
        assertEquals(3, active.get())
        assertEquals(3, peak.get())
        assertEquals(listOf("k5", "k6", "k4"), startedOrder)
        assertEquals(GapResyncStats(inFlight = 3, queued = 4), queue.stats())

        // Release k5 -> NORMAL (k2) takes its slot.
        gates.getValue("k5").complete(Unit)
        runCurrent()
        assertEquals(listOf("k5", "k6", "k4", "k2"), startedOrder)
        assertEquals(3, peak.get())

        // Release remaining gates.
        gates.values.forEach { it.complete(Unit) }
        deferreds.awaitAll()
        assertEquals(3, peak.get(), "concurrency must never exceed 3")
        assertEquals(listOf("k5", "k6", "k4", "k2", "k3", "k1", "k7"), startedOrder)
        assertEquals(GapResyncStats(inFlight = 0, queued = 0), queue.stats())
    }

    @Test
    fun `deduplicates identical keys while in-flight or waiting and upgrades waiting priority`() = runTest {
        val queue = GapResyncQueue(backgroundScope, maxConcurrency = 1)
        val gate1 = CompletableDeferred<Unit>()
        val runs = mutableListOf<String>()

        val first = queue.enqueue(GapResyncTask("slot-holder", GapResyncPriority.MESSAGES) {
            runs += "slot-holder"
            gate1.await()
        })
        runCurrent()

        // Enqueue duplicate in-flight key -> must share deferred and not run twice.
        val dupInFlight = queue.enqueue(GapResyncTask("slot-holder", GapResyncPriority.MESSAGES) {
            runs += "slot-holder-dup"
        })
        assertTrue(first === dupInFlight)

        // Enqueue a NORMAL task, then a BACKGROUND task, then re-enqueue the BACKGROUND key at DETAIL ->
        // it must dedupe AND jump ahead of NORMAL.
        val normal = queue.enqueue(GapResyncTask("normal", GapResyncPriority.NORMAL) {
            runs += "normal"
        })
        val promoted1 = queue.enqueue(GapResyncTask("shared", GapResyncPriority.BACKGROUND) {
            runs += "shared"
        })
        val promoted2 = queue.enqueue(GapResyncTask("shared", GapResyncPriority.DETAIL) {
            runs += "shared-dup"
        })
        assertTrue(promoted1 === promoted2)

        gate1.complete(Unit)
        listOf(first, normal, promoted1).awaitAll()
        assertEquals(listOf("slot-holder", "shared", "normal"), runs)
    }

    @Test
    fun `step timeout releases a wedged slot so queued tasks proceed`() = runTest {
        val queue = GapResyncQueue(backgroundScope, maxConcurrency = 1, stepTimeoutMs = 1_000L)
        val completed = mutableListOf<String>()

        val wedged = queue.enqueue(GapResyncTask("wedged", GapResyncPriority.MESSAGES) {
            delay(60_000L)
            completed += "wedged"
        })
        val next = queue.enqueue(GapResyncTask("next", GapResyncPriority.NORMAL) {
            completed += "next"
        })
        runCurrent()
        assertEquals(GapResyncStats(inFlight = 1, queued = 1), queue.stats())

        advanceTimeBy(1_001L)
        advanceUntilIdle()
        listOf(wedged, next).awaitAll()

        assertEquals(listOf("next"), completed)
        assertEquals(GapResyncStats(inFlight = 0, queued = 0), queue.stats())
    }
}
