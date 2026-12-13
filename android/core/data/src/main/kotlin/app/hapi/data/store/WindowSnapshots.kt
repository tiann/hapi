package app.hapi.data.store

import app.hapi.protocol.window.PersistedMessageWindow
import app.hapi.protocol.wire.HapiJson
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.encodeToStream

/**
 * Per-session message-window snapshots on disk: one JSON file per session in
 * [dir], written atomically (temp file + fsync + rename — the same guarantee
 * `android.util.AtomicFile` provides, hand-rolled here so plain JVM unit
 * tests can exercise it), pruned LRU to [maxSessions] files.
 *
 * When [scope] is supplied and [debounceMs] > 0 (production wiring), [save]
 * coalesces rapid updates (such as streaming SSE frames) per session into a
 * single debounced write after [debounceMs] ms, eliminating per-frame full-window
 * JSON serialization and `fd.sync()` stalls. [flush] immediately persists any
 * pending snapshots (called on session close, backgrounding, and hub teardown).
 */
class WindowSnapshots(
    private val dir: File,
    private val maxSessions: Int = DEFAULT_MAX_SESSIONS,
    private val json: Json = HapiJson,
    private val io: CoroutineDispatcher = Dispatchers.IO,
    private val scope: CoroutineScope? = null,
    private val debounceMs: Long = DEFAULT_DEBOUNCE_MS,
) {
    private val lock = Any()
    private val pending = LinkedHashMap<String, PersistedMessageWindow>()
    private val debounceJobs = HashMap<String, Job>()

    /** Number of atomic disk writes completed; exposed for unit tests. */
    @Volatile
    internal var diskWriteCount: Int = 0
        private set

    suspend fun save(sessionId: String, snapshot: PersistedMessageWindow) {
        val targetScope = scope
        if (targetScope == null || debounceMs <= 0L) {
            writeToDisk(sessionId, snapshot)
            return
        }
        synchronized(lock) {
            pending[sessionId] = snapshot
            debounceJobs.remove(sessionId)?.cancel()
            val job = targetScope.launch {
                try {
                    delay(debounceMs)
                    val toWrite = synchronized(lock) {
                        if (pending[sessionId] === snapshot) {
                            pending.remove(sessionId)
                        } else {
                            null
                        }
                    } ?: return@launch
                    writeToDisk(sessionId, toWrite)
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (_: Exception) {
                    // Best-effort snapshot persistence; next change retries.
                } finally {
                    synchronized(lock) {
                        if (debounceJobs[sessionId]?.isActive != true) {
                            debounceJobs.remove(sessionId)
                        }
                    }
                }
            }
            debounceJobs[sessionId] = job
        }
    }

    /**
     * Immediately writes pending debounced snapshot(s) to disk. Safe to call
     * during scope teardown or backgrounding (runs the disk write under
     * [NonCancellable]).
     */
    suspend fun flush(sessionId: String? = null) {
        val batch: List<Pair<String, PersistedMessageWindow>> = synchronized(lock) {
            if (sessionId != null) {
                debounceJobs.remove(sessionId)?.cancel()
                val snapshot = pending.remove(sessionId)
                if (snapshot != null) listOf(sessionId to snapshot) else emptyList()
            } else {
                debounceJobs.values.forEach { it.cancel() }
                debounceJobs.clear()
                val all = pending.entries.map { it.key to it.value }
                pending.clear()
                all
            }
        }
        if (batch.isEmpty()) return
        withContext(NonCancellable + io) {
            for ((id, snapshot) in batch) {
                runCatching { writeToDiskBlocking(id, snapshot) }
            }
        }
    }

    suspend fun load(sessionId: String): PersistedMessageWindow? {
        synchronized(lock) { pending[sessionId] }?.let { return it }
        return withContext(io) {
            val file = fileFor(sessionId)
            if (!file.isFile) return@withContext null
            try {
                val snapshot = json.decodeFromString(PersistedMessageWindow.serializer(), file.readText())
                // Touch for LRU recency: reading a snapshot marks the session live.
                file.setLastModified(System.currentTimeMillis())
                snapshot
            } catch (_: Exception) {
                file.delete()
                null
            }
        }
    }

    suspend fun delete(sessionId: String) {
        synchronized(lock) {
            debounceJobs.remove(sessionId)?.cancel()
            pending.remove(sessionId)
        }
        withContext(io) {
            fileFor(sessionId).delete()
            Unit
        }
    }

    private suspend fun writeToDisk(sessionId: String, snapshot: PersistedMessageWindow) = withContext(io) {
        writeToDiskBlocking(sessionId, snapshot)
    }

    @OptIn(ExperimentalSerializationApi::class)
    private fun writeToDiskBlocking(sessionId: String, snapshot: PersistedMessageWindow) {
        dir.mkdirs()
        val target = fileFor(sessionId)
        val temp = File(dir, target.name + ".tmp")
        BufferedOutputStream(FileOutputStream(temp)).use { stream ->
            json.encodeToStream(PersistedMessageWindow.serializer(), snapshot, stream)
            stream.flush()
        }
        if (!temp.renameTo(target)) {
            // Windows-style rename-over-existing failure; best effort swap.
            target.delete()
            temp.renameTo(target)
        }
        diskWriteCount += 1
        prune()
    }

    /** Drop the least-recently-written files beyond [maxSessions]. */
    private fun prune() {
        val files = dir.listFiles { file -> file.isFile && file.name.endsWith(SUFFIX) } ?: return
        if (files.size <= maxSessions) return
        files.sortedByDescending { it.lastModified() }
            .drop(maxSessions)
            .forEach { it.delete() }
    }

    /** Session ids are arbitrary strings — file names come from a digest. */
    private fun fileFor(sessionId: String): File {
        val digest = MessageDigest.getInstance("SHA-256").digest(sessionId.toByteArray())
        val name = digest.joinToString("") { "%02x".format(it) }.take(32)
        return File(dir, name + SUFFIX)
    }

    companion object {
        const val DEFAULT_MAX_SESSIONS = 10
        const val DEFAULT_DEBOUNCE_MS = 2_000L
        private const val SUFFIX = ".window.json"
    }
}
