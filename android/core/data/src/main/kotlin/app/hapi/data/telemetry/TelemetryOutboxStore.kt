package app.hapi.data.telemetry

import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.TelemetryContract
import app.hapi.protocol.wire.TelemetryEventListSerializer
import app.hapi.protocol.wire.TelemetryEventWire
import java.io.File
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/**
 * The disk outbox of the Android telemetry SDK (web `lib/telemetry/outbox.ts`
 * — the localStorage twin): events park here when a flush fails or the
 * process dies, and the next successful negotiation drains them (hub-side
 * `INSERT OR IGNORE` idempotency keys make re-delivery harmless).
 *
 * Persistence is write-through with atomic tmp+rename (the `ShareInbox`
 * journal's contract); a corrupt file degrades to an empty outbox. The hard
 * byte cap ([TelemetryContract.OUTBOX_MAX_BYTES]) drops the oldest events.
 */
class TelemetryOutboxStore(
    private val file: File,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
) {
    private val mutex = Mutex()

    /** Serialized bytes of the current outbox (bookkeeping for the byte cap). */
    private fun serializedBytes(events: List<TelemetryEventWire>): Long =
        events.sumOf { estimateBytes(it) }

    private fun estimateBytes(event: TelemetryEventWire): Long = try {
        HapiJson.encodeToString(TelemetryEventWire.serializer(), event).toByteArray(Charsets.UTF_8).size.toLong()
    } catch (_: Exception) {
        1024L
    }

    /** Loads the persisted events (oldest first); a corrupt journal degrades to empty. */
    suspend fun read(): List<TelemetryEventWire> = withContext(ioDispatcher) {
        mutex.withLock { readLocked() }
    }

    private fun readLocked(): List<TelemetryEventWire> {
        val text = try {
            if (!file.isFile) return emptyList()
            file.readText()
        } catch (_: Exception) {
            return emptyList()
        }
        return try {
            HapiJson.decodeFromString(TelemetryEventListSerializer, text)
        } catch (_: Exception) {
            emptyList()
        }
    }

    /** Appends [events] (dedup by id against what is already there), enforcing the byte cap. */
    suspend fun append(events: List<TelemetryEventWire>) = withContext(ioDispatcher) {
        if (events.isEmpty()) return@withContext
        mutex.withLock {
            val existing = readLocked().associateBy { it.id }
            val merged = (existing.values + events.associateBy { it.id }.values)
                .sortedBy { it.seq }
            writeLocked(capOldest(merged))
        }
    }

    /** Removes the delivered ids; a missing id is a no-op. */
    suspend fun remove(ids: List<String>) = withContext(ioDispatcher) {
        if (ids.isEmpty()) return@withContext
        mutex.withLock {
            val drop = ids.toHashSet()
            writeLocked(readLocked().filterNot { it.id in drop })
        }
    }

    /** Replaces the outbox wholesale (flush-failure parking). */
    suspend fun replace(events: List<TelemetryEventWire>) = withContext(ioDispatcher) {
        mutex.withLock { writeLocked(capOldest(events.sortedBy { it.seq })) }
    }

    /** Drops the oldest events past the byte cap. */
    private fun capOldest(events: List<TelemetryEventWire>): List<TelemetryEventWire> {
        var bytes = serializedBytes(events)
        if (bytes <= TelemetryContract.OUTBOX_MAX_BYTES) return events
        val kept = events.toMutableList()
        while (kept.isNotEmpty() && bytes > TelemetryContract.OUTBOX_MAX_BYTES) {
            val oldest = kept.removeAt(0)
            bytes -= estimateBytes(oldest)
        }
        return kept
    }

    private fun writeLocked(events: List<TelemetryEventWire>) {
        try {
            file.parentFile?.mkdirs()
            val tmp = File(file.parentFile, file.name + ".tmp")
            tmp.writeText(HapiJson.encodeToString(TelemetryEventListSerializer, events))
            if (!tmp.renameTo(file)) {
                file.delete()
                tmp.renameTo(file)
            }
        } catch (_: Exception) {
            // A failed outbox write only costs the next drain.
        }
    }
}
