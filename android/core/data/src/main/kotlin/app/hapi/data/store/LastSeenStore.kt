package app.hapi.data.store

import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.SessionReadState
import app.hapi.protocol.wire.SessionReadStateRequest
import app.hapi.protocol.wire.SessionReadStateResponse
import app.hapi.protocol.wire.SessionSummary
import java.io.File
import java.io.FileOutputStream
import java.net.URLEncoder
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable

@Serializable
data class PendingRead(val id: String, val request: SessionReadStateRequest)

/** Revisions and the durable outbox share one atomic file, scoped by hub/namespace. */
@Serializable
data class LastSeenState(
    val lastSeen: Map<String, Long> = emptyMap(),
    val server: Map<String, SessionReadState> = emptyMap(),
    val pending: Map<String, PendingRead> = emptyMap(),
    /** Scope keys whose unread baseline was already seeded (once-per-hub). */
    val baselines: Set<String> = emptySet(),
)

/**
 * Per-hub read-state store with:
 * - **5 s throttle on `PUT /read-state`** (web #11): the first `read` update
 *   for a session fires immediately; subsequent `read` bumps within
 *   [readThrottleMs] coalesce in [LastSeenState.pending] and fire at most once
 *   every [readThrottleMs]. Leaving a chat ([flush]) or backgrounding
 *   ([setForeground]`(false)`) immediately flushes coalesced reads.
 * - **Debounced local snapshot persistence**: rapid streaming `markSeen` /
 *   acknowledgement updates coalesce into at most one atomic `fd.sync()` write
 *   per [persistDebounceMs] window (flushed immediately on background, leave,
 *   namespace switch, [flushPersistence], or [shutdown]).
 */
class LastSeenStore(
    private val scope: CoroutineScope,
    private val snapshotDir: File? = null,
    namespace: String? = "default",
    private val readThrottleMs: Long = DEFAULT_READ_THROTTLE_MS,
    private val persistDebounceMs: Long = DEFAULT_PERSIST_DEBOUNCE_MS,
) {
    @Volatile private var namespace: String? = namespace
    private val mutex = Mutex()
    private val syncLock = Any()
    @Volatile private var send: (suspend (String, SessionReadStateRequest) -> SessionReadState)? = null
    private var syncJob: Job? = null
    private var persistJob: Job? = null
    private var dirty = false
    private val throttledSessions = HashSet<String>()
    private val throttleJobs = HashMap<String, Job>()
    private var backgroundFlushRequested = false
    @Volatile private var foreground = true
    @Volatile private var closed = false
    private val _state = MutableStateFlow(load(namespace))
    val state: StateFlow<LastSeenState> = _state.asStateFlow()

    /** Number of atomic disk writes completed; exposed for unit tests. */
    @Volatile internal var diskWriteCount: Int = 0
        private set

    private fun file(namespace: String?): File? = namespace?.let { ns -> snapshotDir?.let {
        File(it, "read-state-${URLEncoder.encode(ns, "UTF-8")}.json")
    } }

    private fun load(namespace: String?): LastSeenState = runCatching {
        file(namespace)?.takeIf { it.isFile }?.readText()?.let { HapiJson.decodeFromString(LastSeenState.serializer(), it) }
    }.getOrNull() ?: LastSeenState()

    suspend fun configure(namespace: String, sender: suspend (String, SessionReadStateRequest) -> SessionReadState) {
        if (closed) return
        if (this.namespace != namespace) {
            runCatching { flushPersistence() }
        }
        mutex.withLock {
            if (this.namespace != namespace) {
                synchronized(syncLock) {
                    val previous = syncJob
                    syncJob = null
                    clearAllThrottlesLocked()
                    this.namespace = namespace
                    previous?.cancel()
                }
                dirty = false
                _state.value = withContext(Dispatchers.IO) { load(namespace) }
            }
            send = sender
        }
        sync()
    }

    fun setForeground(value: Boolean) {
        if (foreground == value) return
        foreground = value
        if (value) {
            synchronized(syncLock) { backgroundFlushRequested = false }
            sync()
        } else {
            // Backgrounding: flush any coalesced throttled reads once and flush disk snapshot.
            flush(sessionId = null, forBackground = true)
        }
    }

    /**
     * Immediately releases the 5 s throttle window for [sessionId] (or all
     * sessions when null) so coalesced `PUT /read-state` updates and the
     * debounced disk snapshot are flushed when leaving a chat or backgrounding.
     */
    fun flush(sessionId: String? = null) {
        flush(sessionId = sessionId, forBackground = !foreground)
    }

    private fun flush(sessionId: String?, forBackground: Boolean) {
        if (closed) return
        synchronized(syncLock) {
            if (sessionId == null) {
                clearAllThrottlesLocked()
            } else {
                clearThrottleLocked(sessionId)
            }
            if (forBackground && _state.value.pending.isNotEmpty()) {
                backgroundFlushRequested = true
            }
        }
        if (scope.isActive) {
            scope.launch { runCatching { flushPersistence() } }
        }
        sync()
    }

    fun lastSeenAt(sessionId: String): Long = _state.value.lastSeen[sessionId] ?: 0

    fun shutdown() {
        val snapshotToWrite: Pair<File, LastSeenState>?
        synchronized(syncLock) {
            closed = true
            foreground = false
            backgroundFlushRequested = false
            syncJob?.cancel()
            syncJob = null
            persistJob?.cancel()
            persistJob = null
            clearAllThrottlesLocked()
            snapshotToWrite = if (dirty) {
                dirty = false
                file(namespace)?.let { it to _state.value }
            } else {
                null
            }
        }
        if (snapshotToWrite != null) {
            runCatching { writeAtomic(snapshotToWrite.first, snapshotToWrite.second) }
        }
    }

    /** Flushes any debounced in-memory changes to disk durably and waits for completion. */
    suspend fun flushPersistence() {
        synchronized(syncLock) {
            persistJob?.cancel()
            persistJob = null
        }
        mutex.withLock {
            if (!dirty) return
            val target = file(namespace)
            val snapshot = _state.value
            dirty = false
            if (target != null) {
                withContext(NonCancellable + Dispatchers.IO) {
                    try {
                        writeAtomic(target, snapshot)
                    } catch (t: Throwable) {
                        dirty = true
                        throw t
                    }
                }
            }
        }
    }

    private fun writeAtomic(target: File, snapshot: LastSeenState) {
        target.parentFile?.mkdirs()
        val temporary = File(target.parentFile, target.name + ".tmp")
        FileOutputStream(temporary).use { output ->
            output.write(HapiJson.encodeToString(LastSeenState.serializer(), snapshot).toByteArray(Charsets.UTF_8))
            output.fd.sync()
        }
        check(temporary.renameTo(target)) { "Cannot persist read state" }
        diskWriteCount += 1
    }

    private fun scheduleDebouncedPersist() {
        synchronized(syncLock) {
            if (closed || !scope.isActive || persistJob?.isActive == true) return
            persistJob = scope.launch {
                delay(persistDebounceMs)
                runCatching { flushPersistence() }
            }
        }
    }

    private suspend fun commit(identity: String? = namespace, transform: (LastSeenState) -> LastSeenState) {
        var shouldScheduleDebounce = false
        mutex.withLock {
            if (namespace != identity) return
            val next = transform(_state.value)
            if (next == _state.value) return
            val target = file(namespace)
            if (target != null && target.parentFile?.isFile == true) {
                throw IllegalStateException("Cannot persist read state: snapshotDir is a file")
            }
            if (target != null && persistDebounceMs <= 0L) {
                // Cancellation on hub switch cannot tear a write or publish an unpersisted mark.
                withContext(NonCancellable + Dispatchers.IO) {
                    writeAtomic(target, next)
                    _state.value = next
                }
            } else {
                _state.value = next
                if (target != null) {
                    dirty = true
                    shouldScheduleDebounce = true
                }
            }
        }
        if (shouldScheduleDebounce) {
            scheduleDebouncedPersist()
        }
    }

    suspend fun markSeen(
        sessionId: String,
        revision: Long,
        serverState: SessionReadState? = null,
        preservePendingUnread: Boolean = false,
    ) {
        if (closed || namespace == null || sessionId.isEmpty() || revision < 0) return
        commit { current ->
            val server = SessionReadState.merge(current.server[sessionId], serverState) ?: SessionReadState()
            val seen = maxOf(current.lastSeen[sessionId] ?: 0, server.readRevision)
            val pending = current.pending[sessionId]
            // A layout receipt can be running when the user taps Mark unread.
            // It must not throw away that explicit operation before it reaches the hub.
            if (preservePendingUnread && pending?.request?.type == "unread") return@commit current
            val manualUnread = effectiveManualUnread(server, pending)
            if (seen >= revision && !manualUnread) return@commit current
            val request = SessionReadStateRequest(type = "read", readRevision = maxOf(seen, revision), expectedVersion = serverState?.version ?: server.version)
            current.copy(
                lastSeen = current.lastSeen + (sessionId to maxOf(seen, revision)),
                server = current.server + (sessionId to server),
                pending = current.pending + (sessionId to PendingRead(UUID.randomUUID().toString(), request)),
            )
        }
        sync()
    }

    /**
     * Stack semantic (once per scope key): seed every watermark at its
     * session's current head so a fresh install doesn't light up every row's
     * unread dot. Idempotent — repeated calls are no-ops.
     */
    suspend fun initializeBaseline(scopeKey: String, sessions: Iterable<SessionSummary>) {
        commit {
            if (scopeKey in it.baselines) return@commit it
            val seeded = it.lastSeen.toMutableMap()
            for (session in sessions) {
                seeded.getOrPut(session.id) { session.contentRevision ?: 0L }
            }
            it.copy(lastSeen = seeded, baselines = it.baselines + scopeKey)
        }
    }

    suspend fun markUnread(sessionId: String, serverState: SessionReadState? = null) {
        if (closed || namespace == null || sessionId.isEmpty()) return
        commit { current ->
            val server = SessionReadState.merge(current.server[sessionId], serverState) ?: SessionReadState()
            val request = SessionReadStateRequest(type = "unread", expectedVersion = server.version)
            current.copy(
                lastSeen = current.lastSeen + (sessionId to 0L),
                server = current.server + (sessionId to server),
                pending = current.pending + (sessionId to PendingRead(UUID.randomUUID().toString(), request)),
            )
        }
        // Manual unread bypasses read throttling so it persists immediately.
        synchronized(syncLock) { clearThrottleLocked(sessionId) }
        sync()
    }

    /** Marks every session read at its current head (mark-all-read action). */
    suspend fun markAllSeen(sessions: List<SessionSummary>) {
        for (summary in sessions) markSeen(summary.id, summary.contentRevision ?: 0, summary.readState)
    }

    private fun armReadThrottleLocked(sessionId: String) {
        if (readThrottleMs <= 0L) return
        throttledSessions += sessionId
        throttleJobs.remove(sessionId)?.cancel()
        throttleJobs[sessionId] = scope.launch {
            delay(readThrottleMs)
            synchronized(syncLock) {
                throttledSessions.remove(sessionId)
                throttleJobs.remove(sessionId)
            }
            sync()
        }
    }

    private fun clearThrottleLocked(sessionId: String) {
        throttledSessions.remove(sessionId)
        throttleJobs.remove(sessionId)?.cancel()
    }

    private fun clearAllThrottlesLocked() {
        throttledSessions.clear()
        throttleJobs.values.forEach { it.cancel() }
        throttleJobs.clear()
    }

    private fun nextReadyPendingLocked(): Pair<String, PendingRead>? {
        for ((id, pending) in _state.value.pending) {
            if (pending.request.type != "read" || id !in throttledSessions) {
                return id to pending
            }
        }
        return null
    }

    private fun sync(): Unit = synchronized(syncLock) {
        val allowRun = foreground || backgroundFlushRequested
        if (closed || !scope.isActive || !allowRun || send == null || syncJob != null) return
        if (nextReadyPendingLocked() == null) {
            if (!foreground) backgroundFlushRequested = false
            return
        }
        val sender = send ?: return
        val identity = namespace
        val job = scope.launch(start = CoroutineStart.LAZY) {
            while (isActive && (foreground || backgroundFlushRequested) && namespace == identity) {
                val next = synchronized(syncLock) { nextReadyPendingLocked() } ?: break
                val (id, pending) = next
                val isRead = pending.request.type == "read"
                if (isRead && foreground) {
                    synchronized(syncLock) { armReadThrottleLocked(id) }
                }
                try {
                    val response = sender(id, pending.request)
                    commit(identity) { current ->
                        val server = SessionReadState.merge(current.server[id], response) ?: response
                        val newer = current.pending[id]?.takeUnless { it.id == pending.id }
                        val nextPending = when {
                            newer == null -> current.pending - id
                            // Rebase only over our own successful preceding write. A
                            // version newer than this receipt (e.g. another device's
                            // manual unread) must still win the normal Hub conflict.
                            newer.request.expectedVersion == pending.request.expectedVersion &&
                                response.version == pending.request.expectedVersion + 1 &&
                                response.version == server.version &&
                                response.manualUnread == (pending.request.type == "unread") ->
                                    current.pending + (id to newer.copy(request = newer.request.copy(expectedVersion = response.version)))
                            else -> current.pending
                        }
                        current.copy(server = current.server + (id to server), pending = nextPending)
                    }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (error: Exception) {
                    if (error is ApiError && error.status in setOf(400, 403, 404, 409)) {
                        val authoritative = runCatching { HapiJson.decodeFromString(SessionReadStateResponse.serializer(), error.body ?: "").readState }.getOrNull()
                        try {
                            commit(identity) { current ->
                                current.copy(
                                    server = if (authoritative == null) current.server else current.server + (id to (SessionReadState.merge(current.server[id], authoritative) ?: authoritative)),
                                    lastSeen = if (current.pending[id]?.id == pending.id) current.lastSeen + (id to (authoritative?.readRevision ?: current.server[id]?.readRevision ?: 0)) else current.lastSeen,
                                    pending = if (current.pending[id]?.id == pending.id) current.pending - id else current.pending,
                                )
                            }
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (_: Exception) {
                            if (!foreground) break
                            delay(5_000)
                        }
                    } else {
                        if (!foreground) break
                        delay(5_000)
                    }
                }
            }
            if (!foreground) {
                synchronized(syncLock) { backgroundFlushRequested = false }
            }
        }
        syncJob = job
        job.invokeOnCompletion {
            synchronized(syncLock) {
                if (syncJob === job) {
                    syncJob = null
                    sync()
                }
            }
        }
        job.start()
    }

    companion object {
        /** Minimum interval between `PUT /read-state` requests per session (web #11). */
        const val DEFAULT_READ_THROTTLE_MS: Long = 5_000L

        /** Debounce window for local atomic snapshot writes (`fd.sync()`). */
        const val DEFAULT_PERSIST_DEBOUNCE_MS: Long = 500L

        private fun effectiveManualUnread(server: SessionReadState, pending: PendingRead?): Boolean =
            if (pending?.request?.expectedVersion == server.version) pending.request.type == "unread"
            else server.manualUnread

        fun isManuallyUnread(summary: SessionSummary, state: LastSeenState): Boolean {
            val server = SessionReadState.merge(state.server[summary.id], summary.readState) ?: SessionReadState()
            return effectiveManualUnread(server, state.pending[summary.id])
        }

        fun isUnread(summary: SessionSummary, state: LastSeenState): Boolean {
            val server = SessionReadState.merge(state.server[summary.id], summary.readState) ?: SessionReadState()
            return effectiveManualUnread(server, state.pending[summary.id]) ||
                (summary.contentRevision ?: 0) > maxOf(server.readRevision, state.lastSeen[summary.id] ?: 0)
        }
    }
}
