package app.hapi.companion.feature.telemetry

import app.hapi.data.telemetry.TelemetryOutboxStore
import app.hapi.data.telemetry.TelemetryUplink
import app.hapi.protocol.wire.TelemetryBatchMetaWire
import app.hapi.protocol.wire.TelemetryBatchWire
import app.hapi.protocol.wire.TelemetryContract
import app.hapi.protocol.wire.TelemetryDeviceWire
import app.hapi.protocol.wire.TelemetryDomain
import app.hapi.protocol.wire.TelemetryEventWire
import app.hapi.protocol.wire.TelemetryKinds
import app.hapi.protocol.wire.TelemetryLevel
import app.hapi.protocol.wire.HapiJson
import java.util.UUID
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonObject

/**
 * The Android telemetry SDK core — the port of the web's
 * `lib/telemetry/queue.ts` + `negotiate.ts` (minus the browser planes it has
 * no equivalent for: httpObserver, installers, web vitals).
 *
 * Pipeline: [capture] gates on the negotiated [level] (0 = off, sourced from
 * the hub's `/api/features` capability bit + level, live), the kind registry
 * and the whole-event byte ceiling → memory queue (≤500, threshold flush at
 * 32 events / 24 KiB, age flush at 60s on L1 / 30s on L2+) → batched POST
 * (≤64 events / ≤200 KiB) → the disk outbox parks everything undelivered on
 * failure; retryable failures back off 1s→5min; 400/413 drops the batch;
 * 404/410 disables until the level flow re-arms. Every entry point is
 * fail-silent by contract: a telemetry bug must never become an app bug.
 *
 * Wire parity: same envelope, same self-header, same idempotency-key red
 * lines (Bearer header, never a token in the query; no conversation text,
 * titles or search terms ever captured — the kind registry has no such
 * field).
 */
class TelemetryService(
    private val scope: CoroutineScope,
    private val uplink: TelemetryUplink,
    private val outbox: TelemetryOutboxStore,
    private val device: TelemetryDeviceWire,
    private val appVersion: String,
    /** The negotiated level (0 = off / old hub): latest wins, a change re-arms after Gone. */
    private val level: StateFlow<TelemetryLevel>,
    /** Process foreground: background parks the queue into the outbox after one last flush. */
    private val foreground: StateFlow<Boolean> = MutableStateFlow(true),
    private val now: () -> Long = System::currentTimeMillis,
) {

    private data class Queued(val event: TelemetryEventWire, val bytes: Int)

    private val lock = Any()
    private val queue = ArrayDeque<Queued>()
    private var queueBytes = 0L
    private var droppedOldest = 0L
    private var flushFailures = 0L
    private var serverRejected = 0L
    private var serverDroppedByLevel = 0L

    /** Hub answered 404/410 — collection off until the level flow re-arms. */
    private var endpointGone = false

    private val flushing = Mutex()
    private var retryJob: Job? = null
    private var ageJob: Job? = null

    private var seq: Long = 0

    /** Internal observation state for tests/owners: is anything pending? */
    private val mutablePending = MutableStateFlow(false)
    val pending: StateFlow<Boolean> = mutablePending.asStateFlow()

    init {
        // A level change (hub upgrade, settings flip) re-arms a Gone endpoint
        // and re-evaluates capture gating.
        scope.launch {
            var previous: TelemetryLevel? = null
            level.collect { next ->
                if (next != TelemetryLevel.OFF) endpointGone = false
                if (next != previous) {
                    previous = next
                    if (next != TelemetryLevel.OFF) requestFlush()
                }
            }
        }
        // Background: one best-effort flush, then the memory queue parks in
        // the outbox (web pagehide; hub idempotency makes the possibly
        // duplicated delivery harmless). Foreground resumes the drain.
        scope.launch {
            var previous: Boolean? = null
            foreground.collect { isForeground ->
                if (previous != null && isForeground != previous) {
                    if (isForeground) {
                        requestFlush()
                    } else {
                        runCatching { flush("background") }
                        parkQueue()
                    }
                }
                previous = isForeground
            }
        }
    }

    // ---------------------------------------------------------------- capture --

    /**
     * Enqueues one event. Silently ignored while the negotiated level is off,
     * the kind is unknown/mismatched, its minimum level exceeds the
     * negotiated one, the endpoint is Gone, or the serialized event exceeds
     * the whole-event byte ceiling (envelope included).
     */
    fun capture(
        kind: String,
        data: JsonObject = JsonObject(emptyMap()),
        sessionId: String? = null,
        severity: String? = null,
        fingerprint: String? = null,
    ) {
        try {
            if (endpointGone) return
            val negotiated = level.value
            if (negotiated == TelemetryLevel.OFF) return
            val spec = TelemetryKinds.spec(kind) ?: return
            if (spec.minLevel > negotiated.value) return
            val event = TelemetryEventWire(
                id = UUID.randomUUID().toString(),
                ts = now(),
                seq = synchronized(lock) { seq++ },
                domain = spec.domain.wireId,
                kind = kind,
                level = spec.minLevel,
                severity = severity?.takeIf { it in setOf("error", "warn", "info") },
                sessionId = sessionId?.takeIf { it.isNotEmpty() }?.take(128),
                fingerprint = fingerprint?.takeIf { it.isNotEmpty() }?.take(TelemetryContract.MAX_FINGERPRINT),
                data = data,
            )
            val bytes = try {
                HapiJson.encodeToString(TelemetryEventWire.serializer(), event).toByteArray(Charsets.UTF_8).size
            } catch (_: Exception) {
                return
            }
            if (bytes <= 0 || bytes > TelemetryContract.EVENT_TOTAL_BYTES_CEILING) return
            synchronized(lock) {
                queue.addLast(Queued(event, bytes))
                queueBytes += bytes
                while (queue.size > TelemetryContract.MAX_QUEUE_EVENTS) {
                    queue.removeFirstOrNull()?.let { dropped ->
                        queueBytes -= dropped.bytes
                        droppedOldest += 1
                    }
                }
            }
            mutablePending.value = true
            scheduleAgeTimer()
            if (queue.size >= TelemetryContract.FLUSH_COUNT_THRESHOLD ||
                queueBytes >= TelemetryContract.FLUSH_BYTES_THRESHOLD
            ) {
                requestFlush()
            }
        } catch (_: Exception) {
            // fail-silent
        }
    }

    // ------------------------------------------------------------------ flush --

    /** Fire-and-forget drain (thresholds, background, level re-arm). */
    fun requestFlush() {
        scope.launch { runCatching { flush("requested") } }
    }

    /**
     * The drain loop: outbox + memory queue merged (dedup by id, oldest
     * first), delivered in ≤64-event / ≤200 KiB batches. Retryable failures
     * park the remainder in the outbox and reschedule with exponential
     * backoff; terminal 4xx drops the batch; 404/410 disables until the next
     * level re-arm.
     */
    suspend fun flush(reason: String) {
        try {
            if (level.value == TelemetryLevel.OFF || endpointGone) return
            if (!flushing.tryLock()) return
            try {
                var guard = 0
                while (guard++ < 1000) {
                    val pendingEvents = mergedPending()
                    if (pendingEvents.isEmpty()) break
                    val batchEvents = takeBatch(pendingEvents)
                    if (batchEvents.isEmpty()) break
                    val ids = batchEvents.map { it.id }
                    when (val result = uplink.post(buildBatch(batchEvents))) {
                        is TelemetryUplink.Result.Accepted -> {
                            removeFromQueue(ids)
                            runCatching { outbox.remove(ids) }
                            flushFailures = 0
                            serverRejected += result.ingest.rejected
                            serverDroppedByLevel += result.ingest.droppedByLevel
                            cancelRetry()
                        }
                        is TelemetryUplink.Result.Rejected -> {
                            // Terminal: invalid envelope / oversized body —
                            // the batch is never re-sent.
                            removeFromQueue(ids)
                            runCatching { outbox.remove(ids) }
                            flushFailures += 1
                        }
                        is TelemetryUplink.Result.Gone -> {
                            endpointGone = true
                            removeFromQueue(ids)
                            runCatching { outbox.remove(ids) }
                            parkQueue()
                            return
                        }
                        is TelemetryUplink.Result.Retryable -> {
                            parkQueue()
                            scheduleRetryFlush()
                            return
                        }
                    }
                }
            } finally {
                flushing.unlock()
            }
            flushFailures = 0
            scheduleAgeTimer()
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            // fail-silent
            scheduleRetryFlush()
        }
    }

    /** Everything awaiting delivery (outbox ∪ memory queue), deduped by id, seq-ordered. */
    private suspend fun mergedPending(): List<TelemetryEventWire> {
        val byId = LinkedHashMap<String, TelemetryEventWire>()
        val persisted = try {
            outbox.read()
        } catch (_: Exception) {
            emptyList()
        }
        for (event in persisted) byId[event.id] = event
        synchronized(lock) {
            for (queued in queue) byId[queued.event.id] = queued.event
        }
        return byId.values.sortedBy { it.seq }
    }

    private fun takeBatch(pending: List<TelemetryEventWire>): List<TelemetryEventWire> {
        val events = mutableListOf<TelemetryEventWire>()
        var bytes = 0L
        for (event in pending) {
            if (events.size >= TelemetryContract.MAX_EVENTS_PER_BATCH) break
            val eventBytes = estimateBytes(event)
            if (events.isNotEmpty() && bytes + eventBytes > TelemetryContract.BATCH_BYTES_CEILING) break
            events += event
            bytes += eventBytes
        }
        return events
    }

    private fun estimateBytes(event: TelemetryEventWire): Long = try {
        HapiJson.encodeToString(TelemetryEventWire.serializer(), event).toByteArray(Charsets.UTF_8).size.toLong()
    } catch (_: Exception) {
        1024L
    }

    private fun buildBatch(events: List<TelemetryEventWire>): TelemetryBatchWire = TelemetryBatchWire(
        device = device,
        appVersion = appVersion,
        events = events,
        meta = TelemetryBatchMetaWire(
            droppedOldest = droppedOldest.takeIf { it > 0 },
            flushFailures = flushFailures.takeIf { it > 0 },
            serverRejected = serverRejected.takeIf { it > 0 },
            serverDroppedByLevel = serverDroppedByLevel.takeIf { it > 0 },
        ),
    )

    private fun removeFromQueue(ids: List<String>) {
        if (ids.isEmpty()) return
        val drop = ids.toHashSet()
        synchronized(lock) {
            val kept = queue.filterNot { it.event.id in drop }
            queue.clear()
            queue.addAll(kept)
            queueBytes = kept.sumOf { it.bytes.toLong() }
        }
        updatePending()
    }

    /** Retryable failure / background: the memory queue parks in the outbox. */
    private suspend fun parkQueue() {
        val parked = synchronized(lock) {
            val events = queue.map { it.event }
            queue.clear()
            queueBytes = 0
            events
        }
        if (parked.isNotEmpty()) runCatching { outbox.append(parked) }
        updatePending()
    }

    private fun updatePending() {
        val anything = synchronized(lock) { queue.isNotEmpty() }
        mutablePending.value = anything
    }

    // ----------------------------------------------------------------- timers --

    private fun scheduleAgeTimer() {
        val oldest = synchronized(lock) { queue.firstOrNull()?.event?.ts } ?: run {
            ageJob?.cancel()
            ageJob = null
            return
        }
        val ageLimit = if (level.value.value >= 2) {
            TelemetryContract.FLUSH_AGE_MS_L2PLUS
        } else {
            TelemetryContract.FLUSH_AGE_MS_L1
        }
        val dueIn = oldest + ageLimit - now()
        if (dueIn <= 0) {
            requestFlush()
            return
        }
        ageJob?.cancel()
        ageJob = scope.launch {
            delay(dueIn)
            ageJob = null
            requestFlush()
        }
    }

    private fun scheduleRetryFlush() {
        retryJob?.cancel()
        val delayMs = minOf(
            TelemetryContract.BACKOFF_START_MS shl flushFailures.toInt().coerceAtMost(16),
            TelemetryContract.BACKOFF_MAX_MS,
        )
        flushFailures += 1
        retryJob = scope.launch {
            delay(delayMs)
            retryJob = null
            requestFlush()
        }
    }

    private fun cancelRetry() {
        retryJob?.cancel()
        retryJob = null
    }

    /** Test/owner observation: queue depth + honesty counters. */
    internal fun snapshot(): Snapshot {
        synchronized(lock) {
            return Snapshot(
                queued = queue.size,
                queueBytes = queueBytes,
                droppedOldest = droppedOldest,
                flushFailures = flushFailures,
                serverRejected = serverRejected,
                serverDroppedByLevel = serverDroppedByLevel,
                endpointGone = endpointGone,
                seq = seq,
            )
        }
    }

    internal data class Snapshot(
        val queued: Int,
        val queueBytes: Long,
        val droppedOldest: Long,
        val flushFailures: Long,
        val serverRejected: Long,
        val serverDroppedByLevel: Long,
        val endpointGone: Boolean,
        val seq: Long,
    )
}
