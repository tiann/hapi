package app.hapi.companion.ui.markdown

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import org.junit.Test

/**
 * The queued pipeline a composed row pulls documents through ([Markdown]'s
 * producer): the bounds it puts on on-demand parsing.
 *
 * Before it existed every visible miss dispatched its own parse to
 * `Dispatchers.Default` — the same source could be parsed twice (two rows, or
 * the live→settled flip restarting the producer), the number of simultaneous
 * parses was whatever the window happened to compose, and a row leaving
 * composition left its dead work behind. These tests pin the bounds: one
 * flight per source, capped concurrency, a bounded outstanding set, a
 * cancellable wait, the failure split (recoverable/cancelled/fatal), and the
 * publication semantics the settled/live split already promised.
 *
 * Workers park on gates in several tests; every gate is bounded (5 s) and
 * counted down in `finally`, so a failing assertion releases its worker
 * instead of leaking a Default thread into the rest of the run.
 */
class MarkdownRenderCacheQueuedTest {

    @Test
    fun `two waiters for the same source share one parse`() = runTest {
        val cache = MarkdownRenderCache(parseDispatcher = StandardTestDispatcher(testScheduler))
        val first = async { cache.documentQueued("# Same") }
        val second = async { cache.documentQueued("# Same") }
        advanceUntilIdle()
        assertSame(first.await(), second.await())
        assertEquals(1, cache.stats().parses)
        assertNotNull(cache.cached("# Same"))
        assertEquals(0, cache.stats().pending)
    }

    @Test
    fun `a settle request upgrades the live flight instead of parsing twice`() = runBlocking {
        val parseStarted = CountDownLatch(1)
        val gate = CountDownLatch(1)
        val cache = MarkdownRenderCache(
            parseDispatcher = Dispatchers.Default,
            parseDocument = gatedParse(parseStarted, gate),
        )
        try {
            val live = async { cache.documentQueued("# Tail", publish = false) }
            awaitParseStarted(parseStarted)
            val settled = async { cache.documentQueued("# Tail") }
            // The settled waiter joins (and upgrades) the live flight before
            // the gate opens — that is the single-flight claim under test.
            yield()
            gate.countDown()
            assertSame(live.await(), settled.await())
            assertEquals(1, cache.stats().parses, "the settle flip must not parse the same text again")
            assertNotNull(cache.cached("# Tail"))
            assertEquals(0, cache.stats().pending)
        } finally {
            gate.countDown()
        }
    }

    @Test
    fun `a row that stops waiting before its parse starts costs no parse`() = runBlocking {
        val parseStarted = CountDownLatch(1)
        val gate = CountDownLatch(1)
        val cache = MarkdownRenderCache(
            parseConcurrency = 1,
            parseDispatcher = Dispatchers.Default,
            parseDocument = gatedParse(parseStarted, gate),
        )
        try {
            val running = async { cache.documentQueued("# Running") }
            awaitParseStarted(parseStarted)
            val queued = launch { cache.documentQueued("# Queued") }
            awaitCondition { cache.stats().pending == 2 }
            queued.cancel()
            awaitCondition { cache.stats().pending == 1 }
            assertEquals(1, cache.stats().pending, "only the running flight stays outstanding")
            gate.countDown()
            running.await()
            assertEquals(1, cache.stats().parses, "the cancelled source was never parsed")
            assertEquals(0, cache.stats().pending)
            assertNull(cache.cached("# Queued"))
        } finally {
            gate.countDown()
        }
    }

    @Test
    fun `a started settled parse publishes even if its row stops waiting`() = runBlocking {
        val parseStarted = CountDownLatch(1)
        val gate = CountDownLatch(1)
        val cache = MarkdownRenderCache(
            parseDispatcher = Dispatchers.Default,
            parseDocument = gatedParse(parseStarted, gate),
        )
        try {
            val requester = async { cache.documentQueued("# Settled") }
            awaitParseStarted(parseStarted)
            requester.cancel()
            gate.countDown()
            awaitCondition { cache.cached("# Settled") != null }
            assertEquals(1, cache.stats().parses)
            assertEquals(0, cache.stats().pending)
        } finally {
            gate.countDown()
        }
    }

    @Test
    fun `the outstanding set is bounded and drops the oldest waiting source`() = runBlocking {
        val parseStarted = CountDownLatch(1)
        val gate = CountDownLatch(1)
        val cache = MarkdownRenderCache(
            maxQueuedParses = 2,
            parseConcurrency = 1,
            parseDispatcher = Dispatchers.Default,
            parseDocument = gatedParse(parseStarted, gate),
        )
        try {
            val running = async { cache.documentQueued("running source") }
            awaitParseStarted(parseStarted)
            val first = async { cache.documentQueued("first queued source") }
            awaitCondition { cache.stats().pending == 2 }
            val second = async { cache.documentQueued("second queued source") }
            // Admitting the third outstanding source drops the oldest waiting
            // flight; its waiter answers null — the row's own text — instead
            // of queueing behind a budget the window never promised.
            awaitCondition { first.isCompleted }
            assertNull(first.await())
            gate.countDown()
            val secondDoc = second.await()
            assertNotNull(secondDoc)
            running.await()
            assertEquals(2, cache.stats().parses, "the dropped source was never parsed")
            assertNull(cache.cached("first queued source"))
            assertNotNull(cache.cached("second queued source"))
            assertEquals(0, cache.stats().pending)
        } finally {
            gate.countDown()
        }
    }

    @Test
    fun `a budget below the worker count rejects the new source instead of overflowing`() = runBlocking {
        val parseStarted = CountDownLatch(1)
        val gate = CountDownLatch(1)
        val cache = MarkdownRenderCache(
            maxQueuedParses = 1,
            parseConcurrency = 2,
            parseDispatcher = Dispatchers.Default,
            parseDocument = gatedParse(parseStarted, gate),
        )
        try {
            val running = async { cache.documentQueued("# Running") }
            awaitParseStarted(parseStarted)
            // The one running flight is the whole budget and cannot be
            // dropped, so the new request answers null — the row's own text —
            // rather than an admission the budget never promised.
            val rejected = async { cache.documentQueued("# Second") }
            awaitCondition { rejected.isCompleted }
            assertNull(rejected.await())
            assertEquals(1, cache.stats().pending)
            gate.countDown()
            running.await()
            assertEquals(1, cache.stats().parses)
            assertEquals(0, cache.stats().pending)
        } finally {
            gate.countDown()
        }
    }

    @Test
    fun `at most parseConcurrency parses run at the same time`() = runBlocking {
        val inParse = AtomicInteger(0)
        val peak = AtomicInteger(0)
        val cache = MarkdownRenderCache(
            parseConcurrency = 2,
            parseDispatcher = Dispatchers.Default,
            parseDocument = { source ->
                val now = inParse.incrementAndGet()
                peak.updateAndGet { maxOf(it, now) }
                Thread.sleep(200)
                inParse.decrementAndGet()
                prepareDocument(source)
            },
        )
        val docs = (0 until 6).map { index -> async { cache.documentQueued("# Doc $index") } }
        docs.awaitAll()
        assertEquals(2, peak.get(), "the parse budget is two workers")
        assertEquals(6, cache.stats().parses)
        assertEquals(0, cache.stats().pending)
    }

    @Test
    fun `an immediate dispatcher running the worker inline still answers`() = runBlocking {
        // The flight is registered before its job is launched, so a dispatcher
        // that runs the worker inline (inside the admission, on this thread)
        // finds the flight under its key, parses it, and completes it — the
        // waiter answers instead of hanging on a launch that outran its
        // registration.
        val cache = MarkdownRenderCache(parseDispatcher = Dispatchers.Unconfined)
        val doc = async { cache.documentQueued("# Immediate") }
        assertNotNull(doc.await())
        assertEquals(1, cache.stats().parses)
        assertNotNull(cache.cached("# Immediate"))
        assertEquals(0, cache.stats().pending)
    }

    @Test
    fun `a recoverable parse failure answers the row's own text and frees the slot`() = runTest {
        val cache = MarkdownRenderCache(
            parseDispatcher = StandardTestDispatcher(testScheduler),
            parseDocument = { throw IllegalStateException("the parser choked") },
        )
        assertNull(cache.documentQueued("# Broken"), "a recoverable failure is the raw fallback, not a crash")
        assertEquals(0, cache.stats().parses)
        assertEquals(0, cache.stats().pending)
        assertNull(cache.cached("# Broken"))
        // A row that returns asks again: the failure left no dead flight to join.
        assertNull(cache.documentQueued("# Broken"))
        assertEquals(0, cache.stats().pending)
    }

    @Test
    fun `cancellation from the parse stays cancellation`() = runTest {
        val cache = MarkdownRenderCache(
            parseDispatcher = StandardTestDispatcher(testScheduler),
            parseDocument = { throw CancellationException("the worker was cancelled") },
        )
        // The waiter itself was not cancelled, so it still answers — with its
        // own text — while the worker ends cancelled rather than "failed".
        assertNull(cache.documentQueued("# Cancelled"))
        assertEquals(0, cache.stats().pending)
    }

    @Test
    fun `a fatal parse error is not masked as the raw fallback`() = runTest {
        val cache = MarkdownRenderCache(
            parseDispatcher = StandardTestDispatcher(testScheduler),
            parseDocument = { throw AssertionError("fatal") },
        )
        val failure = runCatching { cache.documentQueued("# Fatal") }
        assertTrue(failure.isFailure, "an Error must reach the waiter, not become raw text")
        assertTrue(failure.exceptionOrNull() is AssertionError)
        assertEquals(0, cache.stats().pending, "the fatal flight still freed its slot")
    }

    @Test
    fun `a source past the parse budget answers null and is never parsed`() = runTest {
        val cache = MarkdownRenderCache(
            maxParseChars = 8,
            parseDispatcher = StandardTestDispatcher(testScheduler),
        )
        val source = "a source longer than the budget"
        assertNull(cache.documentQueued(source))
        advanceUntilIdle()
        assertEquals(0, cache.stats().parses)
        assertEquals(0, cache.stats().pending)
        assertNull(cache.cached(source))
    }

    @Test
    fun `a live revision is parsed but takes no slot`() = runTest {
        val cache = MarkdownRenderCache(parseDispatcher = StandardTestDispatcher(testScheduler))
        val live = async { cache.documentQueued("# Live", publish = false) }
        advanceUntilIdle()
        assertNotNull(live.await())
        assertNull(cache.cached("# Live"))
        assertEquals(0, cache.stats().entries)
        assertEquals(1, cache.stats().parses)
        assertEquals(0, cache.stats().pending)
    }

    /**
     * A parse that parks its worker on [gate] until the test opens it —
     * bounded, so a failing assertion cannot leak the worker past 5 seconds.
     */
    private fun gatedParse(parseStarted: CountDownLatch, gate: CountDownLatch): (String) -> ParsedMarkdown =
        { source ->
            parseStarted.countDown()
            check(gate.await(5, TimeUnit.SECONDS)) { "the test never opened the gate" }
            prepareDocument(source)
        }

    /** Waits for the gated parse to have started, off the event-loop thread so the waiters can run. */
    private suspend fun awaitParseStarted(latch: CountDownLatch) {
        withContext(Dispatchers.Default) {
            assertTrue(latch.await(5, TimeUnit.SECONDS), "the parse never started")
        }
    }

    /** Polls on real time (runBlocking) until [condition] holds. */
    private suspend fun awaitCondition(timeoutMillis: Long = 5_000, condition: () -> Boolean) {
        withTimeout(timeoutMillis) { while (!condition()) delay(10) }
    }
}
