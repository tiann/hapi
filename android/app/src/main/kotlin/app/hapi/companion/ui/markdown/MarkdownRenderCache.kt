package app.hapi.companion.ui.markdown

import androidx.compose.runtime.staticCompositionLocalOf
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit

internal val LocalMarkdownRenderCache = staticCompositionLocalOf<MarkdownRenderCache?> { null }

/** Local to a mounted text surface; not an additional cache of live revisions. */
internal data class PreparedMarkdownRevision(val source: String, val document: ParsedMarkdown)

/**
 * The queued path parses sources up to this many characters. The tool and
 * question views already page anything past 20 000 characters into plain
 * content, so real rich documents sit well below that; this is an order of
 * magnitude past the real need and the point where one parse stops being
 * background noise. A longer source is not parsed by rows — it renders as its
 * original, unshortened text.
 */
private const val MAX_PARSE_CHARS = 262_144

/** Parses the queued pipeline may run at the same time. Raise only with device evidence. */
private const val PARSE_CONCURRENCY = 2

/** Sources the queued pipeline may owe at once, waiting or running. */
private const val MAX_QUEUED_PARSES = 64

/**
 * Per-chat LRU of parsed documents, and the bounded pipeline composed rows
 * pull them through. Trees are normalized before publication, then read-only.
 * [cached] is a synchronous ready hit; [document] parses on the caller's
 * thread (tests, [prepare]); a composed row asks [documentQueued], which never
 * parses on the caller's thread.
 *
 * **Settled text is what it holds.** A message the agent is still writing is
 * re-parsed on every token, and every revision is a document of its own: an
 * entry per revision would (a) cost a copy of the growing message each time and
 * (b) evict every settled message the reader has scrolled past, so the long
 * conversation's rows come back as cache misses and are parsed again once per
 * return. A live revision is therefore parsed *without* being published
 * ([document]'s `publish = false`, which [Markdown] asks for while
 * [MarkdownStreaming.isStreaming] says the text is still arriving): the parse
 * still happens off the main thread and still replaces what is on screen, it
 * just does not survive as a revision of its own.
 *
 * **What a composed row may cost.** Rows enter composition faster than the
 * parser keeps up — a cold window composes dozens of misses at once, and a
 * streaming tail replaces its source before the previous parse lands — so the
 * queued pipeline is bounded before it works: one flight per distinct source
 * (a second row asking for text already being parsed waits on that task
 * instead of parsing it again, and a settle request upgrades a live flight's
 * publication instead of racing it with a second parse), at most
 * `parseConcurrency` parses running at a time, at most [maxQueuedParses]
 * sources outstanding — an admission that cannot make room inside the budget
 * is rejected, and the row keeps its own text — and a source longer than
 * [maxParseChars] is not parsed at all, also keeping the original words as
 * plain text: the one degradation that cannot lie about the message. Waiting
 * is cancellable: a row leaving composition drops a flight nobody else awaits
 * before it starts. A parse that already started runs to completion (CommonMark
 * is not cooperative, and a settled source's rows come back to a hit). A parse
 * that fails recoverably frees its slot and answers null — the row keeps its
 * own words instead of taking the composition down, and a row that returns
 * asks again; cancellation from the worker stays cancellation; a fatal [Error]
 * reaches its waiters unmasked, never as the raw-text fallback. A result can
 * only land on the flight still registered for that exact source, and waiters
 * are resumed outside the cache's monitor.
 */
internal class MarkdownRenderCache(
    private val maxCost: Long = 8L * 1024 * 1024,
    private val maxParseChars: Int = MAX_PARSE_CHARS,
    parseConcurrency: Int = PARSE_CONCURRENCY,
    private val maxQueuedParses: Int = MAX_QUEUED_PARSES,
    private val parseDispatcher: CoroutineDispatcher = Dispatchers.Default,
    private val parseDocument: (String) -> ParsedMarkdown = ::prepareDocument,
) {
    private val entries = LinkedHashMap<String, ParsedMarkdown>(16, 0.75f, true)
    private var cost = 0L

    /** Parses actually run — a published document and a live one alike. */
    private var parses = 0L

    /** Look-ups that found a document without parsing it. */
    private var hits = 0L

    /** Publications that pushed an older entry out to stay inside the budget. */
    private var evictions = 0L

    /** The pipeline's outstanding work: one flight per distinct source, queued or running. */
    private val flights = LinkedHashMap<String, ParseFlight>()

    /** The scheduling budget: how many flights may be inside [parseDocument] at once. */
    private val workers = Semaphore(parseConcurrency.coerceAtLeast(1))

    /**
     * Owns the flights, not the waiters: a row leaving composition cancels its
     * wait, never the parse other rows may still want. The scope holds no work
     * once every flight completes, so it costs nothing between parses.
     */
    private val pipeline = CoroutineScope(SupervisorJob() + parseDispatcher)

    private inner class ParseFlight(val source: String) {
        /** Compositions still waiting on this flight's result. */
        var waiters = 0

        /** Whether a waiter asked to keep the result: settled text is worth a slot. */
        var publish = false

        /** Set when the parse begins; a started flight runs to completion. */
        var started = false

        /**
         * Null until the flight is launched — [removeFlightLocked] may be
         * reached while an immediate dispatcher is still inside the launch.
         */
        var job: Job? = null

        val result = CompletableDeferred<ParsedMarkdown?>()
    }

    @Synchronized fun cached(text: String): ParsedMarkdown? = entries[text].also { if (it != null) hits++ }

    /**
     * [text]'s document, parsing it when this cache does not hold it. With
     * [publish] false the parse is used but not kept: a live revision is worth
     * one frame, not a slot and not an eviction of the settled text around it.
     */
    fun document(text: String, publish: Boolean = true): ParsedMarkdown {
        cached(text)?.let { return it }
        val parsed = parseDocument(text)
        synchronized(this) { parses += 1 }
        if (!publish) return parsed
        return synchronized(this) { publishLocked(text, parsed) }
    }

    /**
     * [text]'s document the way a composed row asks for it: a ready hit
     * answers synchronously, a miss joins the bounded pipeline — one flight
     * per source, `parseConcurrency` parses at a time, [maxQueuedParses]
     * sources outstanding — and the wait ends when the row does. Returns null
     * for a source longer than [maxParseChars], an admission that cannot make
     * room inside the budget, or a recoverable parse failure: the row keeps
     * rendering the original text, unshortened. A fatal [Error] is rethrown
     * to the waiter instead.
     */
    suspend fun documentQueued(text: String, publish: Boolean = true): ParsedMarkdown? {
        cached(text)?.let { return it }
        // Set when the admission lock finds the source already published: a
        // publication that raced this row's miss wins over a duplicate parse.
        var settled: ParsedMarkdown? = null
        // Flights dropped to make room; their waiters are resumed after the lock.
        var displaced: List<ParseFlight> = emptyList()
        val flight = synchronized(this) {
            val ready = entries[text]
            if (ready != null) {
                hits += 1
                settled = ready
                return@synchronized null
            }
            flights[text]?.let { existing ->
                // Single flight: this row waits on the parse already running
                // for the same source. A settled requester upgrades a live
                // flight's publication instead of racing a second parse.
                if (publish) existing.publish = true
                existing.waiters += 1
                return@synchronized existing
            }
            if (text.length > maxParseChars) return null
            val dropped = admitWithinQueueBudgetLocked()
            if (dropped == null) return null
            displaced = dropped
            ParseFlight(text).also { created ->
                created.publish = publish
                created.waiters = 1
                // Registered before the launch: an immediate dispatcher may
                // run the worker inline, and the flight must already be the
                // one its key holds.
                flights[text] = created
                created.job = pipeline.launch { workers.withPermit { runFlight(created) } }
            }
        }
        displaced.forEach { it.result.complete(null) }
        if (flight == null) return settled
        try {
            return flight.result.await()
        } finally {
            val abandoned = synchronized(this) {
                flight.waiters -= 1
                // The last waiter left: a flight that has not started working
                // is dropped, not parsed — a live tail's superseded revisions
                // cost nothing. A started one runs to completion, because its
                // settled source is what a returning row wants to hit.
                flight.waiters == 0 && !flight.started && removeFlightLocked(flight)
            }
            if (abandoned) flight.result.complete(null)
        }
    }

    /** Retain a document already produced for this exact source by the same row and cache. */
    @Synchronized fun retainPrepared(revision: PreparedMarkdownRevision): ParsedMarkdown =
        publishLocked(revision.source, revision.document)

    fun prepare(sources: Set<String>) {
        for (text in sources) {
            if (costOf(text) <= maxCost) document(text)
        }
    }

    /** One flight's work, on a worker. */
    private fun runFlight(flight: ParseFlight) {
        // The last waiter may have left while this flight waited for a worker:
        // work nobody awaits and will not keep is dropped, not parsed.
        var abandoned = false
        val parseNow = synchronized(this) {
            if (flights[flight.source] !== flight) {
                false
            } else if (flight.waiters == 0 && !flight.publish) {
                removeFlightLocked(flight)
                abandoned = true
                false
            } else {
                flight.started = true
                true
            }
        }
        if (abandoned) {
            flight.result.complete(null)
            return
        }
        if (!parseNow) return
        val parsed = try {
            parseDocument(flight.source)
        } catch (cancelled: CancellationException) {
            // Cancellation stays cancellation: the worker ends cancelled, and
            // a waiter still holding this flight answers null (its own text)
            // instead of hanging — a dropped flight has already answered.
            synchronized(this) { removeFlightLocked(flight) }
            flight.result.complete(null)
            throw cancelled
        } catch (error: Error) {
            // A fatal error is not a parse failure and is not masked as the
            // raw-text fallback: every live waiter rethrows it. The slot is
            // still freed, so the budget is not poisoned.
            synchronized(this) { removeFlightLocked(flight) }
            flight.result.completeExceptionally(error)
            return
        } catch (exception: Exception) {
            // A recoverable parse failure is the row's problem, not the
            // composition's: the slot is freed so a row that returns asks
            // again, and the waiter answers null — its own words, never a
            // blank and never a crash.
            synchronized(this) { removeFlightLocked(flight) }
            flight.result.complete(null)
            return
        }
        val answer = synchronized(this) {
            parses += 1
            // Version guard: completion and publication land only on the
            // flight still registered for this exact source — a superseded
            // registration cannot be written through.
            if (flights[flight.source] === flight) {
                flights.remove(flight.source)
                if (flight.publish) publishLocked(flight.source, parsed) else parsed
            } else {
                parsed
            }
        }
        // Resumed outside the lock: completing a waiter never runs its
        // continuation under the cache's monitor.
        flight.result.complete(answer)
    }

    /**
     * Makes room for one more source inside [maxQueuedParses]. Returns the
     * flights removed to make room — their waiters answer null and render
     * their original text — or null when the budget cannot be honored because
     * every outstanding flight is already running (a bound below the worker
     * count): the new request is then rejected with the plain fallback
     * instead of overflowing the budget.
     */
    private fun admitWithinQueueBudgetLocked(): List<ParseFlight>? {
        var dropped: MutableList<ParseFlight>? = null
        while (flights.size >= maxQueuedParses.coerceAtLeast(1)) {
            val oldest = flights.values.firstOrNull { !it.started } ?: return null
            if (removeFlightLocked(oldest)) {
                (dropped ?: mutableListOf<ParseFlight>().also { dropped = it }).add(oldest)
            }
        }
        return dropped ?: emptyList()
    }

    /**
     * Removes the flight from the outstanding set and stops its worker. The
     * caller completes the flight's result — outside the lock, so a resumed
     * waiter never runs under this monitor.
     */
    private fun removeFlightLocked(flight: ParseFlight): Boolean {
        if (flights[flight.source] !== flight) return false
        flights.remove(flight.source)
        flight.job?.cancel()
        return true
    }

    /** The entry that holds [text] after publication: a concurrent winner, or [parsed]. */
    private fun publishLocked(text: String, parsed: ParsedMarkdown): ParsedMarkdown {
        entries[text]?.let { return it }
        val size = costOf(text)
        if (size <= maxCost) {
            entries[text] = parsed
            cost += size
            while (cost > maxCost || entries.size > 800) {
                val iterator = entries.iterator()
                val oldest = iterator.next()
                cost -= costOf(oldest.key)
                iterator.remove()
                evictions += 1
            }
        }
        return parsed
    }

    // Approximate AST + source cost, not a heap-size guarantee.
    private fun costOf(text: String): Long = maxOf(1, text.length.toLong() * 8)

    /**
     * Test seam: `(entries, parses, hits, evictions, pending)` — so a test can
     * say what a stream of revisions costs the settled text it shares a cache
     * with, and how much work the queue still owes.
     */
    @Synchronized
    fun stats(): MarkdownCacheStats =
        MarkdownCacheStats(
            entries = entries.size,
            parses = parses,
            hits = hits,
            evictions = evictions,
            pending = flights.size,
        )

    /** Test seam: forgets every entry, every counter, and every pending flight. */
    fun clear() {
        val dropped = synchronized(this) {
            val toDrop = flights.values.toList()
            toDrop.forEach { removeFlightLocked(it) }
            entries.clear()
            cost = 0
            parses = 0
            hits = 0
            evictions = 0
            toDrop
        }
        dropped.forEach { it.result.complete(null) }
    }
}

/** What [MarkdownRenderCache.stats] reports (see the test seam there). */
internal data class MarkdownCacheStats(
    val entries: Int,
    val parses: Long,
    val hits: Long,
    val evictions: Long,
    /** Sources the queued pipeline still owes a parse (waiting or running). */
    val pending: Int = 0,
)
