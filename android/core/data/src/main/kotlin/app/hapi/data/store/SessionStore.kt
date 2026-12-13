package app.hapi.data.store

import app.hapi.protocol.wire.SessionReadState
import app.hapi.data.api.ApiError
import app.hapi.data.api.HapiApi
import app.hapi.data.api.isAttachedJobDeleteConflict
import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.protocol.patch.applySessionDetailPatch
import app.hapi.protocol.wire.GithubPrExternalRef
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.AttachedJob
import app.hapi.protocol.wire.AttachedJobPrimaryState
import app.hapi.protocol.wire.MetadataSummary
import app.hapi.protocol.wire.ReopenSessionResponse
import app.hapi.protocol.wire.Session
import app.hapi.protocol.wire.SessionMetadata
import app.hapi.protocol.wire.SessionPatch
import app.hapi.protocol.wire.SessionPatches
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.SummaryPatching
import app.hapi.protocol.wire.SummaryText
import app.hapi.protocol.wire.SyncEvent
import app.hapi.protocol.wire.sortSessionSummaries
import app.hapi.protocol.wire.withoutAttachedJobVerdict
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonElement

/**
 * The session-facing store surface the UI layer depends on ([SessionStore] is
 * the production implementation; ViewModel tests substitute fakes).
 */
interface SessionListStore {
    /** Sorted with `sortSessionSummaries` (manual pins, then user-input recency). */
    val sessions: StateFlow<List<SessionSummary>>

    /** `GET /api/sessions` — replaces the list wholesale. Throws on failure. */
    suspend fun refresh()

    /** Coalesced fire-and-forget [refresh] (the web's 16 ms invalidation batch). */
    fun scheduleRefresh()

    /** Handshake-`gap` recovery: list + every cached detail. */
    suspend fun fullResync()

    /** Routes `session-added/updated/removed/ended` into the caches. */
    fun applySessionEvent(scope: SseSubscriptionKey, event: SyncEvent)

    /** `PUT /sessions/:id/pin`, optimistic. [mode] is `none|project|global`. */
    suspend fun setPinMode(sessionId: String, mode: String)

    /**
     * `POST /sessions/:id/archive`, optimistic in place: the row takes the
     * archived look (web `archivedSessionLook`) instead of vanishing, and
     * goes back to what it was when the hub refuses.
     */
    suspend fun archiveSession(sessionId: String)

    /** `PATCH /sessions/:id` rename, optimistic `metadata.name`; rolls forward on failure. */
    suspend fun renameSession(sessionId: String, name: String)

    /**
     * The rename dialog's save with the padlock (web
     * `renameSession(name, titleLocked)`): a [name] sets the custom name with
     * [titleLocked] as the padlock has it; `null` clears the custom name — the
     * hub drops the name and its lock, and the conversation's own auto title
     * shows again (the dialog hands `false` then). Optimistic `metadata.name`
     * and `metadata.titleLocked`; rolls forward on failure. A store that models
     * no lock knows only the plain rename: a clear is not something it can do.
     */
    suspend fun renameSession(sessionId: String, name: String?, titleLocked: Boolean?) {
        val newName = name ?: throw UnsupportedOperationException("clearing a session name is not wired")
        renameSession(sessionId, newName)
    }

    /**
     * `PATCH /sessions/:id {titleLocked}` — the padlock alone, the name left as
     * it is (web `onRename(undefined, titleLocked)`): optimistic
     * `metadata.titleLocked`; rolls forward on failure.
     */
    suspend fun setSessionTitleLock(sessionId: String, titleLocked: Boolean) {
        throw UnsupportedOperationException("title lock not wired")
    }

    /** `PATCH /sessions/:id/summary` (1–255 chars), optimistic `metadata.summary`. */
    suspend fun updateSessionSummary(sessionId: String, text: String)

    /**
     * As [updateSessionSummary], with the padlock's state (web
     * `updateSessionSummary(text, titleLocked)`); null leaves the lock alone.
     */
    suspend fun updateSessionSummary(sessionId: String, text: String, titleLocked: Boolean?) {
        updateSessionSummary(sessionId, text)
    }

    /**
     * `POST /sessions/:id/jobs/:jobKey/clear-stale` (web
     * `clearStaleSessionJob`): removes the record of a stale running job the
     * hub said may go, after the operator confirmed that alone. Throws the
     * hub's 409 `job_changed` when the record moved under the confirmation;
     * nothing is deleted locally — the hub's SSE `attachedJob` patch clears
     * the row's meter.
     */
    suspend fun clearStaleSessionJob(sessionId: String, job: AttachedJob) {
        throw UnsupportedOperationException("stale job clearing not wired")
    }

    /** `POST /sessions/:id/title-suggestion` — the hub-generated title text. */
    suspend fun suggestSessionTitle(sessionId: String): String

    /** Hub health capability `titleSuggestion` (fetched once per store). */
    suspend fun titleSuggestionAvailable(): Boolean

    /**
     * `DELETE /sessions/:id`, optimistic removal; 409 while active (restore +
     * rethrow). With [clearAttachedJobs] the attached job records the hub calls
     * leftovers are cleared first (tiann/hapi#1404): `GET /sessions/:id/jobs`
     * says `primaryState = stale`, so every `running` row it lists stopped
     * reporting, and each erase names the generation the client saw
     * (`?expectedRunId=`). The verdict is the hub's, never this client's
     * arithmetic over a heartbeat and the phone's clock (2026-12-11 audit, C).
     * A meter that is still reporting is live work and is never pre-cleared —
     * the hub answers the session's DELETE with 409 `attached_job_running`,
     * which restores the row and reaches the dialog as a refusal that names the
     * job (web `deleteSession(sessionId)` without `clearAttachedJobs`,
     * 2026-12-11 audit). A job that vanished between list and delete (404)
     * already reached the goal state; any other failure of the clearing —
     * including a row that reported again (409) — aborts before the session
     * delete is attempted.
     */
    suspend fun deleteSession(sessionId: String, clearAttachedJobs: Boolean)

    /**
     * `POST /sessions/:id/reopen` — the returned id may differ (superseding
     * spawn); 422 when required metadata is gone. On success the returned
     * session is marked active locally (the `session-alive` SSE may lag).
     */
    suspend fun reopenSession(sessionId: String): ReopenSessionResponse

    /** `POST /sessions/:id/external-refs/upsert` — links or updates a GitHub PR ref. */
    suspend fun upsertExternalRef(sessionId: String, ref: GithubPrExternalRef) {
        throw UnsupportedOperationException("external refs not wired")
    }

    /** `POST /sessions/:id/external-refs/remove-primary` — unlinks the primary GitHub PR ref. */
    suspend fun removePrimaryExternalRef(sessionId: String) {
        throw UnsupportedOperationException("external refs not wired")
    }
}

/**
 * The detail-cache surface the chat screen depends on, on top of the list
 * surface ([SessionStore] implements both; chat ViewModel tests fake this).
 */
interface SessionDetailStore : SessionListStore {
    /** Live view of one cached detail; null until [loadSessionDetail] (or a full-session SSE payload). */
    fun sessionDetail(sessionId: String): Flow<Session?>

    /** Synchronous read of the cached detail (send/permission body building). */
    fun currentDetail(sessionId: String): Session?

    /** `GET /api/sessions/:id` into the detail cache (chat open / resync). */
    suspend fun loadSessionDetail(sessionId: String): Session

    /** Drops a detail nobody observes anymore (chat closed). */
    fun releaseDetail(sessionId: String)

    /**
     * Local optimistic patch of a cached detail (config switching, B-M3ab).
     * No-op when the detail is not cached; server truth (SSE patch or
     * [loadSessionDetail]) later overwrites it.
     */
    fun updateDetailLocal(sessionId: String, transform: (Session) -> Session)
}

/** Freshness of the session list's last REST snapshot (independent of cached rows). */
enum class SessionListRefreshState { NOT_LOADED, REFRESHING, READY, FAILED }

/**
 * Session list + detail cache for one hub, fed by the global SSE pipe through
 * [applySessionEvent] (see `SyncEventRouter`/`StoreSyncTargets`) and by REST
 * ([refresh]). Mirrors the web reference's cache handlers in
 * `web/src/hooks/useSSE.ts`:
 *
 * - **Summaries** (the list): full-`Session` payloads upsert via
 *   `toSessionSummary` (preserving the hub-computed scheduled-message fields
 *   the projection cannot derive); `SessionPatch` payloads apply through
 *   [SummaryPatching.applySessionSummaryPatch] — versioned fields gated `>=`
 *   against the summary's own watermarks — and keep-alive churn is dropped by
 *   [SummaryPatching.isRenderIrrelevantPatch] before re-sorting.
 * - **Details** (per-id [Session]): populated only by [loadSessionDetail]
 *   (a screen opened the session) or a full-session SSE payload; patches
 *   apply with the **strict-`>`** versioned gates of
 *   `applySessionDetailPatch`. Where the web queues a React-Query detail
 *   invalidation for an uncached session, this store does nothing — an
 *   uncached detail has no observers, and opening the session fetches fresh.
 * - Unparseable/absent `session-updated` data falls back to REST
 *   (`sse.md#versioned-patch-algorithm` step 3): list refetch + refetch of
 *   the cached detail, if any.
 *
 * The summary list persists as a debounced JSON snapshot per hub
 * ([snapshotDir]) for instant cold start; details are memory-only (message
 * windows own their snapshots in M2c).
 */
class SessionStore(
    private val api: HapiApi,
    private val scope: CoroutineScope,
    snapshotDir: File? = null,
    private val refreshBatchMs: Long = REFRESH_BATCH_MS,
    /**
     * How long [snapshot] holds a state change before writing it. The default is the debounce SSE
     * bursts are collapsed into; a test that holds it open proves the write it sees came from an
     * explicit [flushPersistence] (the background flush), not from the timer.
     */
    snapshotDebounceMs: Long = JsonSnapshotStore.DEFAULT_DEBOUNCE_MS,
) : SessionDetailStore {

    private val snapshot: JsonSnapshotStore<List<SessionSummary>>? = snapshotDir?.let { dir ->
        JsonSnapshotStore(
            file = File(dir, "sessions.json"),
            serializer = ListSerializer(SessionSummary.serializer()),
            scope = scope,
            debounceMs = snapshotDebounceMs,
        )
    }

    private val _sessions = MutableStateFlow(snapshot?.load()?.let(::sortSessionSummaries) ?: emptyList())
    override val sessions: StateFlow<List<SessionSummary>> = _sessions.asStateFlow()

    private val _listRefreshState = MutableStateFlow(SessionListRefreshState.NOT_LOADED)
    val listRefreshState: StateFlow<SessionListRefreshState> = _listRefreshState.asStateFlow()

    private val _details = MutableStateFlow<Map<String, Session>>(emptyMap())

    /** All cached details; per-id observation via [sessionDetail]. */
    val details: StateFlow<Map<String, Session>> = _details.asStateFlow()

    private val _scratchlistInvalidations = MutableSharedFlow<String>(extraBufferCapacity = 64)

    /**
     * Session ids whose SSE patch carried `scratchlistUpdatedAt` — a bare
     * refetch trigger for that session's scratchlist query (the timestamp is
     * the signal, not data; `sse.md`). `ScratchlistStore` collects this and
     * refetches observed sessions (the web twin invalidates the React-Query
     * key in `useSSE.ts`).
     */
    val scratchlistInvalidations: SharedFlow<String> = _scratchlistInvalidations.asSharedFlow()

    private val refreshMutex = Mutex()
    private val refreshQueued = AtomicBoolean(false)

    override fun sessionDetail(sessionId: String): Flow<Session?> =
        _details.map { it[sessionId] }.distinctUntilChanged()

    override fun currentDetail(sessionId: String): Session? = _details.value[sessionId]

    override suspend fun loadSessionDetail(sessionId: String): Session {
        val session = api.getSession(sessionId).session
        _details.update { current -> current + (sessionId to session.copy(
            contentRevision = listOfNotNull(current[sessionId]?.contentRevision, session.contentRevision).maxOrNull(),
            readState = SessionReadState.merge(current[sessionId]?.readState, session.readState),
        )) }
        return _details.value[sessionId] ?: session
    }

    override fun releaseDetail(sessionId: String) {
        _details.update { it - sessionId }
    }

    override fun updateDetailLocal(sessionId: String, transform: (Session) -> Session) {
        _details.update { map ->
            val current = map[sessionId] ?: return@update map
            map + (sessionId to transform(current))
        }
    }

    /**
     * Forces the debounced snapshot to disk.
     *
     * **This is the only writer that beats the debounce**, and it has exactly one production caller
     * path: `HubGraph.flushPersistence()` — reached from the process going to the background
     * (`ProcessLifecycleOwner` → `HapiApp.onStop` → `AppGraph.setForeground(false)`), from a
     * low-memory warning, and from a hub switch. Without it the 500 ms debounce is the only thing
     * between the last state change and `sessions.json`, so a process swiped away inside that window
     * restores the list as it was *before* the change (2026-12-12 audit, A: iOS has flushed from
     * `enterBackground()` all along and Android had no caller at all).
     */
    suspend fun flushPersistence() {
        snapshot?.flush()
    }

    override suspend fun refresh() {
        refreshMutex.withLock {
            val previous = _listRefreshState.value
            _listRefreshState.value = SessionListRefreshState.REFRESHING
            try {
                val response = api.getSessions()
                updateSummaries { current ->
                    // A user-input SSE patch can overtake an in-flight REST snapshot.
                    val cachedRows = current.associateBy { it.id }
                    sortSessionSummaries(response.sessions.map { row ->
                        val cached = cachedRows[row.id]
                        row.copy(
                            contentRevision = listOfNotNull(cached?.contentRevision, row.contentRevision).maxOrNull(),
                            readState = SessionReadState.merge(cached?.readState, row.readState),
                            lastUserMessageAt = maxOf(cached?.lastUserMessageAt ?: 0, row.lastUserMessageAt ?: 0).takeIf { it > 0 },
                        )
                    })
                }
                _listRefreshState.value = SessionListRefreshState.READY
            } catch (cancelled: CancellationException) {
                _listRefreshState.value = previous
                throw cancelled
            } catch (error: Exception) {
                _listRefreshState.value = SessionListRefreshState.FAILED
                throw error
            }
        }
    }

    override fun scheduleRefresh() {
        if (!refreshQueued.compareAndSet(false, true)) return
        scope.launch {
            delay(refreshBatchMs)
            refreshQueued.set(false)
            try {
                refresh()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // Offline burst — the next SSE event or manual refresh retries.
            }
        }
    }

    override suspend fun fullResync() {
        refresh()
        for (sessionId in _details.value.keys.toList()) {
            try {
                loadSessionDetail(sessionId)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // Keep the stale cached detail; the session pipe re-syncs it.
            }
        }
    }

    override fun applySessionEvent(scope: SseSubscriptionKey, event: SyncEvent) {
        when (event) {
            is SyncEvent.SessionAdded -> upsertOrPatch(event.sessionId, event.data)
            is SyncEvent.SessionUpdated -> upsertOrPatch(event.sessionId, event.data)
            is SyncEvent.SessionRemoved -> {
                _details.update { it - event.sessionId }
                updateSummaries { list ->
                    val next = list.filter { it.id != event.sessionId }
                    if (next.size == list.size) list else next
                }
            }
            // The reference has no session-ended cache branch: the state
            // change always arrives through the session-updated flow too.
            is SyncEvent.SessionEnded -> Unit
            else -> Unit
        }
    }

    override suspend fun setPinMode(sessionId: String, mode: String) {
        // Optimistic flip mirroring the hub flag mapping
        // (`hub/src/store/sessions.ts setSessionPinMode`): project → pinned,
        // global → globalPinned, none → neither.
        updateSummaries { list ->
            if (list.none { it.id == sessionId }) list
            else sortSessionSummaries(
                list.map {
                    if (it.id != sessionId) it
                    else it.copy(pinned = mode == "project", globalPinned = mode == "global")
                }
            )
        }
        updateDetailLocal(sessionId) { it.copy(pinned = mode == "project", globalPinned = mode == "global") }
        try {
            api.setSessionPinMode(sessionId, mode)
        } catch (error: Exception) {
            // Roll forward to server truth instead of restoring stale caches
            // (SSE may have moved other rows since the optimistic write).
            scheduleRefresh()
            if (_details.value.containsKey(sessionId)) {
                scope.launch { runCatching { loadSessionDetail(sessionId) } }
            }
            throw error
        }
    }

    /**
     * `POST /sessions/:id/archive`, optimistic **in place** (web
     * `showPendingArchives` + `archivedSessionLook`,
     * `web/src/lib/sessionArchiveLook.ts`):
     * the row does not vanish while the hub is answering — it takes the look
     * the hub will report once the agent has stopped (`active = false`, no
     * turn, no pending work, no background tasks, `lifecycleState =
     * archived`). Reading as archived is what lands it at the end of its
     * directory group (the list groups archived rows last) and what makes the
     * row stop offering "archive" / the busy confirmation the moment the
     * operator asked for it.
     *
     * The optimistic write lives in the cache itself, so server truth simply
     * wins over it: an SSE `session-updated` patch (or a refetch) overwrites
     * whatever it carries, and a refused archive puts the row back the way it
     * was — unless the hub already moved it in between, in which case the
     * hub's row is the one worth keeping.
     */
    override suspend fun archiveSession(sessionId: String) {
        val previous = _sessions.value.firstOrNull { it.id == sessionId }
        val optimistic = previous?.archivedLook()
        updateSummaries { list ->
            val index = list.indexOfFirst { it.id == sessionId }
            if (index < 0 || optimistic == null) return@updateSummaries list
            list.toMutableList().also { it[index] = optimistic }
        }
        try {
            api.archiveSession(sessionId)
        } catch (error: Exception) {
            if (previous != null) {
                updateSummaries { list ->
                    val index = list.indexOfFirst { it.id == sessionId }
                    when {
                        // Gone meanwhile: the refetch/SSE session-removed owns it.
                        index < 0 -> list
                        // Still exactly our optimistic row: nothing of the hub's
                        // landed, so the archive did not happen — restore it.
                        list[index] == optimistic -> sortSessionSummaries(
                            list.toMutableList().also { it[index] = previous },
                        )
                        // The hub (or a refetch) already wrote this row: keep its truth.
                        else -> list
                    }
                }
            }
            throw error
        }
    }

    /**
     * The look of a session whose archive the hub has not confirmed yet (web
     * `archivedSessionLook`): what the hub will report once the agent has
     * stopped — inactive, no turn, no pending work, no running counters, and
     * the `archived` lifecycle the groups sort on. `attachedJob` is left
     * alone, as the web leaves it.
     */
    private fun SessionSummary.archivedLook(): SessionSummary = copy(
        active = false,
        thinking = false,
        derivedToolWork = false,
        pendingRequestsCount = 0,
        pendingRequestKinds = emptyList(),
        pendingRequests = emptyList(),
        backgroundTaskCount = 0,
        metadata = metadata?.copy(lifecycleState = LIFECYCLE_ARCHIVED),
    )

    override suspend fun renameSession(sessionId: String, name: String) = renameSession(sessionId, name, null)

    override suspend fun renameSession(sessionId: String, name: String?, titleLocked: Boolean?) {
        // Optimistic `metadata.name` on both caches — a null clears it, so the
        // title cascade falls through to the summary / the path as the hub's
        // own answer will — and the padlock with it. A summary without
        // metadata is left alone (there is nothing renderable to update);
        // server truth arrives via the session-updated patch.
        val newName = name
        val lock = titleLocked
        updateMetadata(
            sessionId,
            summary = { copy(name = newName, titleLocked = lock ?: this.titleLocked) },
            detail = { copy(name = newName, titleLocked = lock ?: this.titleLocked) },
        )
        try {
            api.renameSession(sessionId, newName, lock)
        } catch (error: Exception) {
            rollForward(sessionId)
            throw error
        }
    }

    override suspend fun setSessionTitleLock(sessionId: String, titleLocked: Boolean) {
        val lock = titleLocked
        updateMetadata(
            sessionId,
            summary = { copy(titleLocked = lock) },
            detail = { copy(titleLocked = lock) },
        )
        try {
            api.setSessionTitleLock(sessionId, lock)
        } catch (error: Exception) {
            rollForward(sessionId)
            throw error
        }
    }

    override suspend fun clearStaleSessionJob(sessionId: String, job: AttachedJob) {
        api.clearStaleSessionJob(sessionId, job)
    }

    /**
     * Optimistic `metadata` on both caches. A summary without metadata is
     * left alone (there is nothing renderable to update); a detail without one
     * is not given one.
     */
    private fun updateMetadata(
        sessionId: String,
        summary: SessionSummaryMetadata.() -> SessionSummaryMetadata,
        detail: SessionMetadata.() -> SessionMetadata,
    ) {
        updateSummaries { list ->
            val index = list.indexOfFirst { it.id == sessionId }
            if (index < 0) return@updateSummaries list
            val current = list[index]
            val metadata = current.metadata ?: return@updateSummaries list
            list.toMutableList().also { it[index] = current.copy(metadata = metadata.summary()) }
        }
        updateDetailLocal(sessionId) { session ->
            session.metadata?.let { session.copy(metadata = it.detail()) } ?: session
        }
    }

    /**
     * Roll forward to server truth after a refused metadata write (an SSE
     * patch may have moved other fields since the optimistic write) — same
     * policy as setPinMode.
     */
    private suspend fun rollForward(sessionId: String) {
        scheduleRefresh()
        if (_details.value.containsKey(sessionId)) {
            scope.launch { runCatching { loadSessionDetail(sessionId) } }
        }
    }

    /**
     * `PATCH /sessions/:id/summary` — optimistic `metadata.summary` on both
     * caches (same shape as [renameSession]'s `metadata.name` write), and the
     * padlock's state when the dialog sent one; rolls forward on failure.
     */
    override suspend fun updateSessionSummary(sessionId: String, text: String) = updateSessionSummary(sessionId, text, null)

    override suspend fun updateSessionSummary(sessionId: String, text: String, titleLocked: Boolean?) {
        val lock = titleLocked
        updateSummaries { list ->
            val index = list.indexOfFirst { it.id == sessionId }
            if (index < 0) return@updateSummaries list
            val current = list[index]
            val metadata = current.metadata ?: return@updateSummaries list
            list.toMutableList().also {
                it[index] = current.copy(metadata = metadata.copy(summary = SummaryText(text), titleLocked = lock ?: metadata.titleLocked))
            }
        }
        updateDetailLocal(sessionId) { detail ->
            detail.metadata?.let {
                detail.copy(
                    metadata = it.copy(
                        summary = MetadataSummary(text, System.currentTimeMillis()),
                        titleLocked = lock ?: it.titleLocked,
                    ),
                )
            } ?: detail
        }
        try {
            api.updateSessionSummary(sessionId, text, lock)
        } catch (error: Exception) {
            rollForward(sessionId)
            throw error
        }
    }

    override suspend fun suggestSessionTitle(sessionId: String): String =
        api.suggestSessionTitle(sessionId).title

    override suspend fun upsertExternalRef(sessionId: String, ref: GithubPrExternalRef) {
        val response = api.upsertSessionExternalRef(sessionId, ref)
        applyExternalRefs(sessionId, response.externalRefs)
    }

    override suspend fun removePrimaryExternalRef(sessionId: String) {
        val response = api.removePrimarySessionExternalRef(sessionId)
        applyExternalRefs(sessionId, response.externalRefs)
    }

    private fun applyExternalRefs(sessionId: String, externalRefs: List<GithubPrExternalRef>) {
        updateSummaries { list ->
            val index = list.indexOfFirst { it.id == sessionId }
            if (index < 0) return@updateSummaries list
            val current = list[index]
            val metadata = current.metadata ?: return@updateSummaries list
            list.toMutableList().also { it[index] = current.copy(metadata = metadata.copy(externalRefs = externalRefs)) }
        }
        updateDetailLocal(sessionId) { detail ->
            detail.metadata?.let { detail.copy(metadata = it.copy(externalRefs = externalRefs)) } ?: detail
        }
    }

    /** Cached after the first successful health read; failures retry next call (web refetches per mount). */
    private var titleSuggestionCapability: Boolean? = null

    override suspend fun titleSuggestionAvailable(): Boolean {
        titleSuggestionCapability?.let { return it }
        val available = try {
            api.health().capabilities?.titleSuggestion == true
        } catch (error: Exception) {
            return false
        }
        titleSuggestionCapability = available
        return available
    }

    override suspend fun deleteSession(sessionId: String, clearAttachedJobs: Boolean) {
        if (clearAttachedJobs) clearStaleAttachedJobs(sessionId)
        val removed = _sessions.value.firstOrNull { it.id == sessionId }
        val removedDetail = _details.value[sessionId]
        updateSummaries { list -> list.filter { it.id != sessionId } }
        _details.update { it - sessionId }
        try {
            api.deleteSession(sessionId)
        } catch (error: Exception) {
            // 409 while active (archive first) or plain failure: restore.
            if (removed != null) {
                updateSummaries { list ->
                    if (list.any { it.id == sessionId }) list
                    else sortSessionSummaries(list + removed)
                }
            }
            if (removedDetail != null) {
                _details.update { map ->
                    if (map.containsKey(sessionId)) map else map + (sessionId to removedDetail)
                }
            }
            // The hub still saw a running attached job, so the summary this
            // delete was confirmed against did not show it (stale list /
            // race). Refetch the list so the retry's confirm copy names the
            // job before the operator confirms again (web invalidates the
            // sessions query on this conflict).
            if (isAttachedJobDeleteConflict(error)) scheduleRefresh()
            throw error
        }
    }

    /**
     * List the session's attached jobs and delete the records the hub said are
     * leftovers (web `clearStaleAttachedJobs`; tiann/hapi#1404, 2026-12-11
     * audit).
     *
     * The judgement is the hub's `primaryState`, not this client's arithmetic
     * (`SessionJobsResponse.primaryVerdict`): `stale` is the only verdict that
     * licenses an erase, and it is a statement about the session — the
     * projection carries the newest running heartbeat across all its running
     * rows, so `live` means at least one still reports and **nothing** here is
     * erased (the hub's 409 names that job instead, and nothing of its
     * heartbeat, terminal PATCH or `wakeOnTerminal` is lost). Terminal jobs are
     * left alone too (the hub only blocks on running ones).
     *
     * No age is computed here at all: the verdict is the hub's, and the clock
     * sample its answer carries (`serverTime`) is fed to the app's `HubClock`,
     * so every age the UI shows of these rows is the hub's too. The old reading
     * — heartbeat against the phone's clock — erased the very meter the hub was
     * still writing whenever the device ran 20 minutes fast.
     *
     * A list row's verdict is never this gate's answer. `GET /api/sessions?jobStates=true`
     * says what the row *looks like* — its `attachedJobState` can only age a `live` into a
     * `stale`, it can never turn one back into `live` — while an erase here is irreversible
     * record deletion. So the list's answer is for rendering only, never for erasing: the
     * question "may this record go?" is asked of the Hub, right here, about this session, at
     * the moment it is asked (the thirteenth-round audit's hard constraint: a list
     * answer may only age a `live` out of being live, so it can never be the evidence
     * that something is safe to erase).
     *
     * Each erase carries the row's `runId` when the hub gave one, so a key
     * reused by a newer run cannot lose the newer run's record — and it is the
     * hub that refuses (`409 attached_job_running`) when a row started
     * reporting again after this list. A job that vanished between list and
     * delete (404) already reached the goal state; any other failure aborts
     * before the session delete is attempted, and the caller's dialog says what
     * the hub refused.
     */
    private suspend fun clearStaleAttachedJobs(sessionId: String) {
        val answer = api.listSessionJobs(sessionId)
        // A hub that said nothing (an earlier build) licenses nothing: the session delete goes
        // ahead, and if a meter is really still reporting the hub's own 409 names it.
        if (answer.primaryVerdict != AttachedJobPrimaryState.STALE) return
        for (job in answer.jobs) {
            if (!job.isRunning) continue
            try {
                api.deleteSessionJob(sessionId, job.key, job.runId)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: ApiError) {
                if (error.status == 404) continue
                throw error
            }
        }
    }

    override suspend fun reopenSession(sessionId: String): ReopenSessionResponse {
        val response = api.reopenSession(sessionId)
        // Mirror the web's markSessionActiveInCache: the session-alive SSE may
        // arrive before or after — optimistically show the RETURNED id active
        // so the UI does not sit on "inactive" until the next event.
        val now = System.currentTimeMillis()
        updateSummaries { list ->
            val index = list.indexOfFirst { it.id == response.sessionId }
            if (index < 0) return@updateSummaries list
            val current = list[index]
            sortSessionSummaries(
                list.toMutableList().also {
                    it[index] = current.copy(active = true, activeAt = maxOf(current.activeAt, now))
                }
            )
        }
        updateDetailLocal(response.sessionId) { detail ->
            detail.copy(active = true, activeAt = maxOf(detail.activeAt, now))
        }
        // A superseding id will not be in the list yet — refetch covers both.
        scheduleRefresh()
        return response
    }

    // ------------------------------------------------------------ internal --

    private fun upsertOrPatch(sessionId: String, data: JsonElement?) {
        // Order matters and mirrors the reference: full-session check first
        // (`isSessionRecord && data.id === sessionId`), then the strict patch
        // parse, then the REST fallback.
        val full = parseFullSession(data)?.takeIf { it.id == sessionId }
        if (full != null) {
            _details.update { current -> current + (sessionId to full.copy(
                contentRevision = listOfNotNull(current[sessionId]?.contentRevision, full.contentRevision).maxOrNull(),
                readState = SessionReadState.merge(current[sessionId]?.readState, full.readState),
            )) }
            upsertSummary(full)
            return
        }
        val patch = SessionPatches.parse(data)
        if (patch != null) {
            patchDetail(sessionId, patch)
            val summaryPatched = patchSummary(sessionId, patch)
            if (!summaryPatched) {
                // Row not in the list yet (fresh spawn raced the refetch).
                scheduleRefresh()
            }
            // Bare refetch trigger for the scratchlist query (never applied
            // to session state — matching the reference client).
            if (patch.scratchlistUpdatedAt != null) {
                _scratchlistInvalidations.tryEmit(sessionId)
            }
            return
        }
        // Absent or unparseable payload → REST fallback.
        if (_details.value.containsKey(sessionId)) {
            scope.launch {
                try {
                    loadSessionDetail(sessionId)
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (_: Exception) {
                    // Stale detail survives until the next successful sync.
                }
            }
        }
        scheduleRefresh()
    }

    private fun parseFullSession(data: JsonElement?): Session? {
        if (data == null) return null
        return try {
            HapiJson.decodeFromJsonElement(Session.serializer(), data)
        } catch (_: Exception) {
            null
        }
    }

    private fun upsertSummary(session: Session) {
        updateSummaries { list ->
            val index = list.indexOfFirst { it.id == session.id }
            val existing = if (index >= 0) list[index] else null
            // The projection cannot derive the hub-computed scheduled-message
            // fields or the attached job — carry them over from the previous
            // row (web `upsertSessionSummary`).
            val summary = SummaryPatching.toSessionSummary(session).copy(
                contentRevision = listOfNotNull(existing?.contentRevision, session.contentRevision).maxOrNull(),
                readState = SessionReadState.merge(existing?.readState, session.readState),
                lastUserMessageAt = session.lastUserMessageAt?.let { maxOf(existing?.lastUserMessageAt ?: 0, it) } ?: existing?.lastUserMessageAt,
                futureScheduledMessageCount = existing?.futureScheduledMessageCount ?: 0,
                nextScheduledAt = existing?.nextScheduledAt,
                // Nor the hub's task counts; the list refetch brings them.
                activeTaskCount = existing?.activeTaskCount ?: 0,
                nextTaskRunAt = existing?.nextTaskRunAt,
                attachedJob = existing?.attachedJob,
                attachedJobUpdatedAt = existing?.attachedJobUpdatedAt ?: 0,
                // The hub's opt-in verdict rides with the projection it describes
                // (`?jobStates=true`). This row keeps that projection, so it keeps the
                // verdict too — dropping it here would send every session that emits a
                // full event back to a locally derived answer, which is exactly how the
                // web list lost it on this path (2026-12-11 audit, A). A row that never
                // carried a verdict (an older hub, or a patch that replaced the
                // projection) keeps carrying none.
                attachedJobState = existing?.attachedJobState,
                attachedJobLiveUntil = existing?.attachedJobLiveUntil,
            )
            val next = list.toMutableList()
            if (index >= 0) next[index] = summary else next.add(summary)
            sortSessionSummaries(next)
        }
    }

    /** Detail patch with strict-`>` versioned gates; true when a row was cached. */
    private fun patchDetail(sessionId: String, patch: SessionPatch): Boolean {
        var present = false
        _details.update { map ->
            val current = map[sessionId] ?: return@update map
            present = true
            // Null result = render-irrelevant → keep the previous identity.
            val next = applySessionDetailPatch(current, patch) ?: return@update map
            map + (sessionId to next)
        }
        return present
    }

    /** Summary patch (`>=` gates + keep-alive suppression); true when the row exists. */
    private fun patchSummary(sessionId: String, patch: SessionPatch): Boolean {
        var present = false
        updateSummaries { list ->
            val index = list.indexOfFirst { it.id == sessionId }
            if (index < 0) return@updateSummaries list
            present = true
            val current = list[index]
            val next = SummaryPatching.applySessionSummaryPatch(current, patch)
            // Keep-alive noise: activeAt-only movement keeps the previous
            // list identity (no emission, no re-sort, no snapshot write).
            if (SummaryPatching.isRenderIrrelevantPatch(current, next)) return@updateSummaries list
            sortSessionSummaries(list.toMutableList().also { it[index] = next })
        }
        return present
    }

    /** CAS update; snapshots only when the transform produced a new list. */
    private fun updateSummaries(transform: (List<SessionSummary>) -> List<SessionSummary>) {
        while (true) {
            val previous = _sessions.value
            val next = transform(previous)
            if (next === previous) return
            if (_sessions.compareAndSet(previous, next)) {
                // The snapshot keeps the rows, not their verdict: `attachedJobLiveUntil`
                // is an instant on the Hub's timeline and the sample that ages it lives in
                // memory only, so a restored row would carry an answer nothing on this
                // phone can age — see `HubClock.hubNowMs` for why that answer is worse than
                // none. The in-memory rows keep it (the next read or patch replaces it, and
                // a sample may already be standing).
                snapshot?.scheduleWrite(next.map { it.withoutAttachedJobVerdict() })
                return
            }
        }
    }

    private companion object {
        /** `INVALIDATION_BATCH_MS` in the web reference. */
        const val REFRESH_BATCH_MS: Long = 16

        /** `SESSION_LIFECYCLE_ARCHIVED` (`shared/src/sessionLifecycle.ts`). */
        const val LIFECYCLE_ARCHIVED: String = "archived"
    }
}

/** CAS-loop update for [MutableStateFlow] maps (kotlinx's update, minus the inline reified). */
private inline fun <K, V> MutableStateFlow<Map<K, V>>.update(transform: (Map<K, V>) -> Map<K, V>) {
    while (true) {
        val previous = value
        val next = transform(previous)
        if (next === previous || compareAndSet(previous, next)) return
    }
}
