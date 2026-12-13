package app.hapi.data.store

import app.hapi.data.api.MessagesApi
import app.hapi.data.api.MessagesQuery
import app.hapi.protocol.chat.AGENT_MESSAGE_PAYLOAD_TYPE
import app.hapi.protocol.window.MessageContextLoadResult
import app.hapi.protocol.window.MessageMerge
import app.hapi.protocol.window.MessagePosition
import app.hapi.protocol.window.MessageStatus
import app.hapi.protocol.window.MessageViewMode
import app.hapi.protocol.window.MessageWindowLogic
import app.hapi.protocol.window.HISTORY_WINDOW_SIZE
import app.hapi.protocol.window.MessageWindowState
import app.hapi.protocol.window.NewerLoadOutcome
import app.hapi.protocol.window.OlderLoadOutcome
import app.hapi.protocol.window.INITIAL_PAGE_SIZE
import app.hapi.protocol.window.OLDER_LOAD_WINDOW_SIZE
import app.hapi.protocol.window.PAGE_SIZE
import app.hapi.protocol.window.VISIBLE_WINDOW_SIZE
import app.hapi.protocol.window.WindowMessage
import app.hapi.protocol.window.asWindowMessage
import app.hapi.protocol.window.buildOptimisticMessage
import app.hapi.protocol.wire.AttachmentMetadata
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.MessageContextPage
import app.hapi.protocol.wire.MessagesPage
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.SyncEvent
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** What the chat screen renders — mirror of the web `useMessages` return shape. */
data class MessageWindowUiState(
    val messages: List<WindowMessage>,
    val hasMore: Boolean,
    val isSyncingTail: Boolean,
    val isLoadingMore: Boolean,
    val warning: String?,
    val viewMode: MessageViewMode,
    val messagesVersion: Long,
    val historyVersion: Long,
    val tailRevision: Long,
    /** Newer rows exist between the loaded context window and the live head (web `hasMoreNewer`). */
    val hasMoreNewer: Boolean = false,
)

/**
 * Per-session message window orchestration — the async half of the web
 * reference `web/src/lib/message-window-store.ts`, driving the pure
 * transitions in `MessageWindowLogic` over a [StateFlow].
 *
 * Concurrency model: the web store is single-threaded JS whose interleaving
 * points are its `await`s; here every synchronous read-modify-write segment
 * between transport calls runs under [stateMutex], and the generation
 * counters + request-baseline identity checks (ported as-is) handle whatever
 * interleaves across the api calls — which are deliberately made **outside**
 * the lock. Tail syncs are single-flight per session with an optional
 * trailing re-run, exactly like the web `TailSyncController`.
 */
class MessageWindowStore(
    val sessionId: String,
    private val api: MessagesApi,
    private val scope: CoroutineScope,
    private val snapshots: WindowSnapshots? = null,
    initialState: MessageWindowState? = null,
    private val historyRetentionLimit: Int = HISTORY_WINDOW_SIZE,
    private val previewMode: Boolean = false,
) {
    private val stateMutex = Mutex()
    private val _state = MutableStateFlow((initialState ?: MessageWindowLogic.createState(sessionId))
        .copy(historyRetentionLimit = historyRetentionLimit))

    /** The full window state (UI projects what it needs; see [uiState]). */
    val state: StateFlow<MessageWindowState> = _state.asStateFlow()

    /**
     * UI-facing projection — the fields the web `useMessages` hook returns;
     * cursor/generation internals stay off the render path.
     */
    val uiState: Flow<MessageWindowUiState> = state
        .map { current ->
            MessageWindowUiState(
                messages = current.messages,
                hasMore = current.hasMore,
                isSyncingTail = current.isSyncingTail,
                isLoadingMore = current.isLoadingMore,
                warning = current.warning,
                viewMode = current.viewMode,
                messagesVersion = current.messagesVersion,
                historyVersion = current.historyVersion,
                tailRevision = current.tailRevision,
                hasMoreNewer = current.hasMoreNewer,
            )
        }
        .distinctUntilChanged()

    // ------------------------------------------------------- tail controller --

    private val controllerLock = Any()
    private var running: TailRun? = null
    private var trailingRequested = false

    /** Bumped by [clear]/[seedFrom] so a finished run stops chaining trailing runs. */
    private var controllerEpoch = 0

    /** In-flight single-message full fetches (`R3-12`), keyed by messageId to deduplicate concurrent expansions. */
    private val fullMessageInFlight = HashMap<String, Deferred<WindowMessage?>>()

    // ------------------------------------------------------- target lock --

    /**
     * The window is opened for one historical search target and nothing else
     * may reclaim it (web `messageWindowTargetLocks`): no activation trim, no
     * tail sync, no gap-recovery replacement, and no tail retry ladder — a
     * reconnect refresh landing on top of the targeted context would swap the
     * rows the reader jumped to for the session's tail.
     *
     * Volatile rather than locked: every guard reads it on a hot path (an SSE
     * frame, a viewport pump) and none of them may suspend just to look.
     */
    @Volatile
    private var targetLocked = false

    /**
     * The row the lock is held for — the searched message's id as the jump
     * named it (`null` for a target that only names a pending request). A
     * release names the row it lets go of, so a superseded jump's exit cannot
     * unlock the newer one's window.
     */
    @Volatile
    var locatedMessageId: String? = null
        private set

    /** Web `messageWindowTargetLocks.has`: whether background syncs must leave this window alone. */
    val isTargetLocked: Boolean get() = targetLocked

    /**
     * Web `setMessageWindowTargetLock`: mark the session as being opened for a
     * specific historical search target, and release it once that context has
     * rendered (or failed, or was left behind).
     *
     * A lock stops the queued tail run too: a trailing run requested before
     * the lock landed would otherwise start the moment the current one
     * finishes, past every guard. The run already in flight is *not* cut — on
     * this side of the port the locate path drains it before it asks for the
     * searched row (see [loadMessageContext]), so cutting it would only make
     * the reader wait again.
     *
     * @param locked true to hold the window, false to let background syncs
     *   resume. A release naming a row other than [locatedMessageId] is a
     *   superseded jump's exit and leaves the newer lock in force.
     */
    fun setTargetLock(locked: Boolean, locatedMessageId: String? = null) {
        if (locked) {
            this.locatedMessageId = locatedMessageId
            targetLocked = true
            synchronized(controllerLock) { trailingRequested = false }
            return
        }
        if (locatedMessageId != null && this.locatedMessageId != null &&
            this.locatedMessageId != locatedMessageId
        ) {
            return
        }
        targetLocked = false
        this.locatedMessageId = null
    }

    /** In-memory delta stream accumulators (`R3-08`), keyed by streamId; guarded by [stateMutex]. */
    private val activeStreams = HashMap<String, ActiveDeltaStream>()

    /**
     * Rewind boundaries this window has already sliced (web
     * `appliedRewindLocalIds`), guarded by [stateMutex]. The same cut arrives
     * at least twice — the frame is replayed on reconnect, and the client's
     * own forced resync after the rewind POST races it — and only the first
     * copy may remove rows: a second slice would cut again from a prefix that
     * no longer holds the boundary. Entries live with the window (web keys them
     * per session and drops them only when the window is evicted).
     */
    private val appliedRewindBoundaries = HashSet<String>()

    private data class ActiveDeltaStream(
        val streamId: String,
        val kind: String,
        val text: StringBuilder,
        val createdAt: Long,
        var lastSeq: Long,
        var expectedOffset: Int,
    )

    /**
     * True right after a cold open (no prior local cursor) lands its initial
     * short page: an immediate gap recovery (`recoverAfterGapResume`) skips
     * the empty `After` catch-up round-trip and goes straight to the latest
     * page / manifest reconcile (saving 1 RTT).
     */
    @Volatile
    private var coldOpenPendingReconcile = false

    private class TailRun(val prefersLatest: Boolean, val pendingRecovery: Boolean) {
        lateinit var job: Deferred<Unit>
    }

    private sealed interface SyncDecision {
        data class Await(val job: Deferred<Unit>) : SyncDecision
        data class Drain(val observed: Deferred<Unit>) : SyncDecision
    }

    /**
     * Run (or join) a tail sync (web `syncTailMessages`). With
     * [ensureAfterCurrent] the call drains: if a run is already in flight, a
     * trailing run is requested and awaited, so the caller returns only after
     * a sync that STARTED at or after this call.
     */
    suspend fun syncTail(ensureAfterCurrent: Boolean = false, allowingHistoryReset: Boolean = false) {
        // Web `syncTailMessages`'s first line: a window held for a searched row
        // is not read into by the tail. An authoritative history reset is the
        // one word that outranks the pause (the web clears the lock before its
        // own reset sync, this store takes the verdict as it arrives).
        if (targetLocked && !allowingHistoryReset) return
        if (allowingHistoryReset) {
            val (epoch, pending) = synchronized(controllerLock) { controllerEpoch to running?.job }
            pending?.join()
            val job = synchronized(controllerLock) {
                if (epoch != controllerEpoch) return
                startTailSyncLocked(allowingHistoryReset = true)
            }
            job.join()
            return
        }
        val decision: SyncDecision = synchronized(controllerLock) {
            val current = running
            val state = _state.value
            when {
                current == null -> SyncDecision.Await(startTailSyncLocked())
                state.preferLatestOnActivation || state.pendingGapRecovery ->
                    // A running sync snapshotted its mode at start; a newly
                    // requested latest reconciliation (cached re-entry or gap
                    // recovery) must not let that older run commit a plain
                    // cursor merge or a full replacement over it.
                    when {
                        current.prefersLatest && !state.pendingGapRecovery ->
                            SyncDecision.Await(current.job)
                        current.pendingRecovery && state.pendingGapRecovery ->
                            SyncDecision.Await(current.job)
                        else -> {
                            trailingRequested = false
                            SyncDecision.Await(startTailSyncLocked())
                        }
                    }
                !ensureAfterCurrent -> SyncDecision.Await(current.job)
                else -> {
                    trailingRequested = true
                    SyncDecision.Drain(current.job)
                }
            }
        }
        when (decision) {
            is SyncDecision.Await -> decision.job.join()
            is SyncDecision.Drain -> drainTailSync(decision.observed)
        }
    }

    private fun startTailSyncLocked(allowingHistoryReset: Boolean = false): Deferred<Unit> {
        val superseded = running
        val epoch = controllerEpoch
        val run = TailRun(
            prefersLatest = _state.value.preferLatestOnActivation,
            pendingRecovery = _state.value.pendingGapRecovery,
        )
        // UNDISPATCHED mirrors the web: `runTailSync` executes to its first true
        // suspension (normally the api call) before `startTailSync` returns, so
        // `beginTailSync`'s generation bump lands synchronously and an in-flight
        // run it replaces cannot commit another page in between.
        run.job = scope.async(start = CoroutineStart.UNDISPATCHED) { runTailSync(allowingHistoryReset) }
        running = run
        // Cancel the superseded sync job so its in-flight OkHttp call aborts
        // immediately instead of competing for weak-network bandwidth.
        superseded?.job?.cancel()
        run.job.invokeOnCompletion {
            synchronized(controllerLock) {
                if (controllerEpoch != epoch || running !== run) return@invokeOnCompletion
                running = null
                if (!trailingRequested) return@invokeOnCompletion
                trailingRequested = false
                startTailSyncLocked()
            }
        }
        return run.job
    }

    /** Web `waitForTailSyncDrain`: follow the chain until no newer run exists. */
    private suspend fun drainTailSync(observed: Deferred<Unit>) {
        val epoch = synchronized(controllerLock) { controllerEpoch }
        var current: Deferred<Unit>? = observed
        while (current != null) {
            current.join()
            current = synchronized(controllerLock) {
                if (controllerEpoch != epoch) return
                val next = running?.job
                if (next != null && next !== current) next else null
            }
        }
    }

    private fun isCurrentTailSync(generation: Long): Boolean =
        _state.value.syncGeneration == generation

    private suspend fun runTailSync(allowingHistoryReset: Boolean) {
        val generation = update { MessageWindowLogic.beginTailSync(it) }.syncGeneration
        try {
            val initial = _state.value
            val initialCursor = initial.newestPosition
            val preferLatestOnActivation = initial.preferLatestOnActivation
            val pendingGapRecovery = initial.pendingGapRecovery
            val canIncrement = initialCursor != null
                && initial.epoch != null
                && !initial.requiresLatestReset
                // A pending gap recovery must run its cursor catch-up even
                // when a cached activation asked for a direct latest page: the
                // activation shortcut fetches only the newest rows and leaves
                // the interval between the cached tail and the page
                // unreachable below the advanced newest cursor.
                && (!preferLatestOnActivation || pendingGapRecovery)

            if (canIncrement && preferLatestOnActivation) {
                // The recovery's catch-up + latest-page reconciliation
                // subsumes the cached-activation refresh. Defer the activation
                // shortcut for this run: left set, it would force-break the
                // catch-up loop after its first chunk.
                update { previous ->
                    if (previous.syncGeneration != generation) return@update previous
                    previous.copy(preferLatestOnActivation = false)
                }
            }

            if (!canIncrement) {
                val requestBaseline = baseline()
                val isColdFirstPage = !initial.requiresLatestReset && !pendingGapRecovery && initialCursor == null
                val latestPageSize = if (isColdFirstPage) INITIAL_PAGE_SIZE else PAGE_SIZE
                val minConversation = if (isColdFirstPage) FIRST_PAINT_MIN_CONVERSATION else null
                val latest = fetchLatestOrManifestReconcile(
                    limit = latestPageSize,
                    minConversation = minConversation,
                    knownEpoch = initial.epoch,
                    requestBaseline = requestBaseline,
                    allowManifest = !isColdFirstPage && !initial.requiresLatestReset,
                    generation = generation,
                ) ?: return
                if (!isCurrentTailSync(generation)) return
                coldOpenPendingReconcile = isColdFirstPage
                update { previous ->
                    if (previous.syncGeneration != generation) return@update previous
                    // Even truncated history must validate the server epoch:
                    // a replay gap may have hidden messages-invalidated.
                    // Preserve its reading anchor only after that validation.
                    if (!allowingHistoryReset && previous.viewMode == MessageViewMode.History &&
                        previous.requiresLatestReset && previous.epoch != null &&
                        !latest.page.reset && latest.page.epoch == previous.epoch) return@update previous
                    MessageWindowLogic.applyLatestResponse(
                        previous,
                        latest.messages,
                        latest.page,
                        replaceServerRows = initial.requiresLatestReset
                            || (preferLatestOnActivation && !pendingGapRecovery)
                            || latest.page.reset,
                        requestBaseline = requestBaseline,
                    ).copy(preferLatestOnActivation = false, pendingGapRecovery = false)
                }
                finishTailSync(generation, warning = null)
                return
            }

            var after: MessagePosition = initialCursor!!
            var until: MessagePosition? = null
            var catchUpReset = false
            val skipCatchUp = pendingGapRecovery && coldOpenPendingReconcile
            coldOpenPendingReconcile = false
            while (!skipCatchUp) {
                val requestBaseline = baseline()
                val response = api.getMessages(
                    sessionId,
                    MessagesQuery.After(
                        afterAt = after.at,
                        afterSeq = after.seq,
                        untilAt = until?.at,
                        untilSeq = until?.seq,
                        epoch = initial.epoch!!,
                        limit = PAGE_SIZE,
                        previewMode = previewMode,
                    ),
                )
                if (!isCurrentTailSync(generation)) return

                if (response.page.reset || response.page.direction == "latest") {
                    catchUpReset = true
                    update { previous ->
                        if (previous.syncGeneration != generation) return@update previous
                        MessageWindowLogic.applyLatestResponse(
                            previous,
                            response.windowMessages(),
                            response.page,
                            replaceServerRows = true,
                            requestBaseline = requestBaseline,
                        ).copy(pendingGapRecovery = false, preferLatestOnActivation = false)
                    }
                    break
                }

                val nextAfter = MessageWindowLogic.pagePosition(response.page.nextAfterAt, response.page.nextAfterSeq)
                val snapshotHead =
                    MessageWindowLogic.pagePosition(response.page.snapshotHeadAt, response.page.snapshotHeadSeq)
                if (until == null) {
                    until = snapshotHead
                }

                update { previous ->
                    if (previous.syncGeneration != generation) return@update previous
                    MessageWindowLogic.applyAfterPage(previous, response.windowMessages(), response.page, nextAfter)
                }

                val current = _state.value
                if (
                    current.requiresLatestReset
                    || current.preferLatestOnActivation
                    || !response.page.hasMore
                    || nextAfter == null
                ) {
                    break
                }
                if (nextAfter <= after) {
                    throw IllegalStateException("Message tail cursor did not advance")
                }
                after = nextAfter
            }

            if (pendingGapRecovery) {
                if (catchUpReset) {
                    // A reset verdict already replaced the window
                    // authoritatively under the server's epoch; there is
                    // nothing left to refresh.
                    update { previous ->
                        if (previous.syncGeneration != generation) return@update previous
                        previous.copy(pendingGapRecovery = false, preferLatestOnActivation = false)
                    }
                } else if (_state.value.requiresLatestReset) {
                    // The catch-up overflowed the window's history budget:
                    // the prepend trim dropped the newer caught-up rows and
                    // marked the window for a reset. Reconciling the latest
                    // page on top would strand the rows between the
                    // reset-marked window and the page — unreachable from
                    // either cursor — so leave the reset requirement and the
                    // recovery flags intact: the next authoritative
                    // replacement closes the hole and consumes the flags.
                } else {
                    // The cursor phase caught the window up without error.
                    // Only now may the recovery advance to the latest page:
                    // reconciling after a failed catch-up would strand the rows
                    // between the cached tail and the page below the advanced
                    // newest cursor. On a catch-up failure the catch above
                    // skips this block, the original cursor and the flag
                    // survive, and the next sync retries the whole recovery.
                    val requestBaseline = baseline()
                    val latest = fetchLatestOrManifestReconcile(
                        limit = PAGE_SIZE,
                        minConversation = null,
                        knownEpoch = _state.value.epoch,
                        requestBaseline = requestBaseline,
                        allowManifest = true,
                        generation = generation,
                    ) ?: return
                    if (!isCurrentTailSync(generation)) return
                    update { previous ->
                        if (previous.syncGeneration != generation) return@update previous
                        // The trim honors the window's loaded history budget
                        // (web `4d1d9e2025`): a no-news reconnect never evicts
                        // rows the reader already had.
                        val trimLimit = minOf(
                            OLDER_LOAD_WINDOW_SIZE,
                            maxOf(VISIBLE_WINDOW_SIZE, previous.messages.size),
                        )
                        MessageWindowLogic.applyLatestResponse(
                            previous,
                            latest.messages,
                            latest.page,
                            replaceServerRows = latest.page.reset
                                || (previous.epoch != null && latest.page.epoch != previous.epoch),
                            requestBaseline = requestBaseline,
                            trimLimit = trimLimit,
                        )
                        // The activation flag is consumed here — the upsert
                        // subsumed its refresh — but the recovery stays
                        // pending until the row sweep below succeeds, so a
                        // failed context request retries on the next sync
                        // instead of leaving the enriched cached call stale
                        // with no retry path.
                            .copy(preferLatestOnActivation = false)
                    }

                    // A tool-call row the client cached before the gap can be
                    // enriched in place afterwards; when more than a latest
                    // page of newer rows followed, neither the catch-up
                    // (newer rows only) nor the page reaches it, and the
                    // cached card keeps its stale input/status. Refresh those
                    // retained non-terminal rows by id through the
                    // message-context endpoint: bounded, newest first, and
                    // skipped for rows the catch-up already delivered fresh
                    // (at or after the recovery cursor).
                    val pageOldest = MessageWindowLogic.pagePosition(latest.page.nextBeforeAt, latest.page.nextBeforeSeq)
                    if (pageOldest != null) {
                        val refreshCandidates = _state.value.messages
                            .filter { message ->
                                val position = MessageWindowLogic.messagePosition(message)
                                if (position == null || position >= pageOldest) return@filter false
                                if (initialCursor != null && position > initialCursor) return@filter false
                                isNonTerminalToolCallRow(message)
                            }
                            .sortedByDescending { MessageWindowLogic.messagePosition(it)!! }
                            .take(GAP_ROW_REFRESH_LIMIT)
                        for (candidate in refreshCandidates) {
                            val context = api.getMessageContext(sessionId, candidate.id)
                            if (!isCurrentTailSync(generation)) return
                            val refreshed = context?.messages?.find { it.id == candidate.id }?.asWindowMessage()
                            if (refreshed == null) {
                                // The row is no longer reachable through the
                                // context endpoint: leave it as is and finish
                                // the run's bookkeeping — an early return here
                                // would leave the window marked syncing.
                                finishTailSync(generation, "Failed to refresh a merged tool call")
                                return
                            }
                            if (context.page.epoch != _state.value.epoch) {
                                // The refresh answered under a different
                                // epoch: server rows may have been deleted
                                // since the page was fetched. Mark the window
                                // for the authoritative replacement instead
                                // of reconciling against a stale snapshot,
                                // and finish the run's bookkeeping.
                                update { previous ->
                                    if (previous.syncGeneration != generation) return@update previous
                                    previous.copy(requiresLatestReset = true)
                                }
                                finishTailSync(generation, "Failed to refresh a merged tool call")
                                return
                            }
                            update { previous ->
                                if (previous.syncGeneration != generation) return@update previous
                                MessageWindowLogic.mergeRefreshedRow(previous, refreshed)
                            }
                        }
                    }

                    // The catch-up, the upsert, and every row refresh
                    // succeeded: only now is the recovery complete.
                    update { previous ->
                        if (previous.syncGeneration != generation) return@update previous
                        previous.copy(pendingGapRecovery = false)
                    }
                }
            }

            finishTailSync(generation, warning = null)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Throwable) {
            if (!isCurrentTailSync(generation)) return
            finishTailSync(generation, error.message ?: "Failed to synchronize messages")
        }
    }

    private suspend fun finishTailSync(generation: Long, warning: String?) {
        update { MessageWindowLogic.finishTailSync(it, generation, warning) }
        persist()
    }

    // ---------------------------------------------------------- older pages --

    /**
     * Load one older page (web `fetchOlderMessages`). On an epoch mismatch
     * the window is invalidated and a full tail sync (`ensureAfterCurrent`)
     * runs before the `stopped/epoch-reset` outcome is returned.
     * [onBeforeApply] runs while the state lock is held (mirror of the web's
     * synchronous updater) — it must not call back into this store.
     */
    suspend fun fetchOlder(onBeforeApply: ((Long) -> Boolean)? = null): OlderLoadOutcome {
        // Reserve atomically: concurrent consumers must not both pass the
        // precheck before either publishes isLoadingMore.
        val (initial, precheck) = stateMutex.withLock {
            val initial = _state.value
            val check = MessageWindowLogic.olderLoadPrecheck(initial)
            if (check is MessageWindowLogic.OlderPrecheck.Proceed) {
                _state.value = MessageWindowLogic.beginOlderLoad(initial, initial.olderGeneration + 1)
            }
            initial to check
        }
        when (precheck) {
            is MessageWindowLogic.OlderPrecheck.Stop -> return OlderLoadOutcome.Stopped(precheck.reason)
            is MessageWindowLogic.OlderPrecheck.Proceed -> {
                val before = precheck.before
                val generation = initial.olderGeneration + 1
                return try {
                    val response = api.getMessages(
                        sessionId,
                        MessagesQuery.Before(
                            beforeAt = before.at,
                            beforeSeq = before.seq,
                            limit = PAGE_SIZE,
                            previewMode = previewMode,
                        ),
                    )
                    currentCoroutineContext().ensureActive()
                    if (_state.value.olderGeneration != generation) {
                        return OlderLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Invalidated)
                    }

                    if (initial.epoch != null && response.page.epoch != initial.epoch) {
                        update { MessageWindowLogic.applyOlderEpochMismatch(it, generation) }
                        syncTail(ensureAfterCurrent = true)
                        return OlderLoadOutcome.Stopped(OlderLoadOutcome.StopReason.EpochReset)
                    }

                    if (response.page.hasMore) {
                        val at = response.page.nextBeforeAt
                        val seq = response.page.nextBeforeSeq
                        if (at == null || seq == null || MessagePosition(at, seq) >= before) {
                            update { MessageWindowLogic.failOlderLoad(it, generation,
                                "Message history cursor did not advance") }
                            return OlderLoadOutcome.Stopped(OlderLoadOutcome.StopReason.CursorDidNotAdvance)
                        }
                    }

                    var historyVersion = 0L
                    var addedRenderableCount = 0
                    var applyRejected = false
                    update { previous ->
                        if (previous.olderGeneration != generation) return@update previous
                        val incoming = response.windowMessages()
                        addedRenderableCount = MessageWindowLogic.countNewRenderableMessages(previous, incoming)
                        val nextHistoryVersion = previous.historyVersion + 1
                        if (onBeforeApply != null && !onBeforeApply(nextHistoryVersion)) {
                            applyRejected = true
                            return@update MessageWindowLogic.rejectOlderApply(previous)
                        }
                        historyVersion = nextHistoryVersion
                        MessageWindowLogic.applyOlderResponse(previous, incoming, response.page, nextHistoryVersion)
                    }
                    if (applyRejected || historyVersion == 0L) {
                        return OlderLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Invalidated)
                    }
                    persist()
                    OlderLoadOutcome.Applied(
                        historyVersion = historyVersion,
                        hasMore = response.page.hasMore,
                        addedRenderableCount = addedRenderableCount,
                    )
                } catch (cancellation: CancellationException) {
                    withContext(NonCancellable) {
                        update {
                            if (it.olderGeneration == generation) MessageWindowLogic.cancelOlderLoad(it) else it
                        }
                    }
                    throw cancellation
                } catch (error: Throwable) {
                    if (_state.value.olderGeneration != generation) {
                        return OlderLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Invalidated)
                    }
                    update {
                        MessageWindowLogic.failOlderLoad(
                            it,
                            generation,
                            error.message ?: "Failed to load older messages",
                        )
                    }
                    OlderLoadOutcome.Failed(error)
                }
            }
        }
    }

    suspend fun cancelOlderLoad() {
        update { MessageWindowLogic.cancelOlderLoad(it) }
    }

    // ---------------------------------------------------- forward paging --

    /**
     * Load one page of the gap between a context window's newest row and the
     * live head (web `fetchNewerMessages`). A search jump leaves the window
     * stranded mid-history: the head is recorded for tail sync, but nothing
     * fills the rows in between, so scrolling down used to dead-end. This
     * walks the gap forward a page at a time and says when the window has
     * caught up with the head — at which point it is a tail window again.
     *
     * Shares the older load's generation and `isLoadingMore` reservation (the
     * web's single `pageLoadRequests` slot), so the two directions can never
     * run together. An epoch mismatch takes the same authoritative path the
     * older load uses: the window is marked for a latest replacement, a full
     * tail sync runs, and the caller sees `stopped/epoch-reset`.
     *
     * [resolvePreserveMessageId] is resolved **at apply time**, not at request
     * time: forward paging trims from the old end, the reader can scroll
     * during a slow page, and an id captured when the request started would
     * protect the row they have already left.
     */
    suspend fun fetchNewer(resolvePreserveMessageId: (() -> String?)? = null): NewerLoadOutcome {
        // Reserve atomically, like the older path: concurrent consumers must
        // not both pass the precheck before either publishes isLoadingMore.
        val (initial, precheck) = stateMutex.withLock {
            val initial = _state.value
            val check = MessageWindowLogic.newerLoadPrecheck(initial)
            if (check is MessageWindowLogic.NewerPrecheck.Proceed) {
                _state.value = MessageWindowLogic.beginNewerLoad(initial, initial.olderGeneration + 1)
            }
            initial to check
        }
        val after = when (precheck) {
            is MessageWindowLogic.NewerPrecheck.Stop -> return NewerLoadOutcome.Stopped(precheck.reason)
            is MessageWindowLogic.NewerPrecheck.Proceed -> precheck.after
        }
        val generation = initial.olderGeneration + 1
        return try {
            val response = api.getMessages(
                sessionId,
                MessagesQuery.After(
                    afterAt = after.at,
                    afterSeq = after.seq,
                    untilAt = null,
                    untilSeq = null,
                    epoch = checkNotNull(initial.epoch),
                    limit = PAGE_SIZE,
                    previewMode = previewMode,
                ),
            )
            currentCoroutineContext().ensureActive()
            if (_state.value.olderGeneration != generation) {
                return NewerLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Invalidated)
            }

            if (initial.epoch != null && response.page.epoch != initial.epoch) {
                // The history changed under us; the same authoritative refresh
                // the older path uses also releases the search lock.
                update { MessageWindowLogic.applyOlderEpochMismatch(it, generation) }
                syncTail(ensureAfterCurrent = true)
                return NewerLoadOutcome.Stopped(OlderLoadOutcome.StopReason.EpochReset)
            }

            var applied = false
            var added = 0
            val next = update { previous ->
                if (previous.olderGeneration != generation) return@update previous
                val retained = response.windowMessages()
                    .filter { MessageWindowLogic.shouldRetainWindowMessage(it) }
                added = MessageWindowLogic.countNewRenderableMessages(previous, retained)
                applied = true
                MessageWindowLogic.applyNewerResponse(
                    previous,
                    retained,
                    response.page,
                    historyVersion = previous.historyVersion + 1,
                    preserveMessageId = resolvePreserveMessageId?.invoke(),
                )
            }
            persist()
            when {
                !applied -> NewerLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Invalidated)
                next.hasMoreNewer -> NewerLoadOutcome.Loaded(next.historyVersion, added)
                else -> NewerLoadOutcome.CaughtUp(next.historyVersion, added)
            }
        } catch (cancellation: CancellationException) {
            withContext(NonCancellable) {
                update {
                    if (it.olderGeneration == generation) MessageWindowLogic.cancelOlderLoad(it) else it
                }
            }
            throw cancellation
        } catch (error: Throwable) {
            if (_state.value.olderGeneration != generation) {
                return NewerLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Invalidated)
            }
            update {
                MessageWindowLogic.failOlderLoad(
                    it,
                    generation,
                    error.message ?: "Failed to load newer messages",
                )
            }
            persist()
            NewerLoadOutcome.Failed(error)
        }
    }

    // -------------------------------------------------------- context loads --

    private data class PreparedMessageContext(
        val page: MessageContextPage,
        val retained: List<WindowMessage>,
        /** Null for a response that cannot replace the window (target missing). */
        val baselineById: Map<String, WindowMessage>?,
    )

    /**
     * Replace the server portion of the window with a bounded context around
     * one message (web `loadMessageContext`) — a search jump lands mid-history
     * without walking hundreds of older pages, while queued/optimistic local
     * rows stay visible. Shares the older-load generation and `isLoadingMore`
     * reservation, so it is mutually exclusive with [fetchOlder] exactly like
     * the web's single `pageLoadRequests` slot.
     *
     * Waits for an in-flight tail sync to drain first (the initial `setTimeout`
     * yield the web needs for React layout effects has no coroutine
     * equivalent: callers start the tail sync before jumping). The rows are
     * only replaced on [MessageContextLoadResult.Loaded]; every other outcome
     * leaves the window untouched — [MessageContextLoadResult.Busy] while a
     * sync or page load still holds it, [MessageContextLoadResult.Unavailable]
     * for a `200 null` answer or a target row missing from the retained
     * response, [MessageContextLoadResult.Stale] when a newer generation
     * invalidated the request, [MessageContextLoadResult.Failed] on a
     * transport error.
     */
    suspend fun loadMessageContext(messageId: String): MessageContextLoadResult {
        // Web order: read the state first, then the controller — a sync that
        // starts in between is caught by either half of the condition.
        var initial = _state.value
        val activeRun = synchronized(controllerLock) { running?.job }
        if (initial.isSyncingTail || activeRun != null) {
            activeRun?.let { drainTailSync(it) }
            initial = _state.value
        }
        if (initial.isSyncingTail || initial.isLoadingMore) {
            return MessageContextLoadResult.Busy
        }

        val reservation = stateMutex.withLock {
            // Reserve atomically: a load that slipped in between the drain and
            // this lock must not be overwritten by a stale generation number.
            val state = _state.value
            if (state.isSyncingTail || state.isLoadingMore) {
                null
            } else {
                val generation = state.olderGeneration + 1
                _state.value = MessageWindowLogic.beginOlderLoad(state, generation)
                // Capture immutable row identities in O(1). Don't index the old window
                // under the state lock or for an unavailable result.
                state.messages to generation
            }
        } ?: return MessageContextLoadResult.Busy
        val (requestBaseline, generation) = reservation

        try {
            // A UI-initiated jump: the request itself runs off the caller's
            // dispatcher (the gap-recovery sweep shares the endpoint but keeps
            // its existing call path).
            val prepared = withContext(Dispatchers.IO) {
                val response = api.getMessageContext(sessionId, messageId) ?: return@withContext null
                if (_state.value.olderGeneration != generation) return@withContext null
                var containsTarget = false
                val retained = buildList(response.messages.size) {
                    for (wire in response.messages) {
                        val row = wire.asWindowMessage()
                        if (!MessageWindowLogic.shouldRetainWindowMessage(row)) continue
                        add(row)
                        if (row.id == response.targetMessageId) containsTarget = true
                    }
                }
                PreparedMessageContext(
                    response.page,
                    retained,
                    if (containsTarget) requestBaseline.associateBy { it.id } else null,
                )
            }
            if (_state.value.olderGeneration != generation) {
                return MessageContextLoadResult.Stale
            }

            if (prepared == null) {
                update { MessageWindowLogic.finishContextLoadUnavailable(it, generation, warning = null) }
                persist()
                return MessageContextLoadResult.Unavailable
            }

            val baselineById = prepared.baselineById
            if (baselineById == null) {
                update {
                    MessageWindowLogic.finishContextLoadUnavailable(
                        it,
                        generation,
                        MessageWindowLogic.CONTEXT_TARGET_UNAVAILABLE_WARNING,
                    )
                }
                persist()
                return MessageContextLoadResult.Unavailable
            }

            var applied = false
            val next = update { previous ->
                if (previous.olderGeneration != generation) return@update previous
                applied = true
                MessageWindowLogic.applyMessageContextResponse(
                    previous,
                    prepared.retained,
                    prepared.page,
                    baselineById,
                )
            }
            persist()
            return if (applied) MessageContextLoadResult.Loaded(next.historyVersion)
            else MessageContextLoadResult.Stale
        } catch (cancellation: CancellationException) {
            withContext(NonCancellable) {
                update {
                    if (it.olderGeneration == generation) MessageWindowLogic.cancelOlderLoad(it) else it
                }
            }
            throw cancellation
        } catch (error: Throwable) {
            if (_state.value.olderGeneration != generation) {
                return MessageContextLoadResult.Stale
            }
            update {
                MessageWindowLogic.failOlderLoad(
                    it,
                    generation,
                    error.message ?: "Failed to load the searched message",
                )
            }
            persist()
            return MessageContextLoadResult.Failed(error)
        }
    }

    // ----------------------------------------------------------- SSE ingest --

    /**
     * Route one message-stream SSE event into this window (the
     * `SyncTargets.onMessageEvent` hook). `messages-invalidated` clears the
     * window and starts a fresh tail sync — except a rewind, which names the
     * boundary it cut from and therefore keeps the prefix in front of it
     * (web `rewindMessageWindow`); `scheduled-matured` re-syncs so the
     * released row (and its consumption) lands even if the
     * `message-received` frame was missed.
     */
    suspend fun onMessageEvent(event: SyncEvent) {
        when (event) {
            is SyncEvent.MessageReceived -> ingestSseMessages(listOf(event.message.asWindowMessage()))
            is SyncEvent.MessagesConsumed,
            is SyncEvent.MessagesIndeterminate,
            is SyncEvent.MessagesRequeued,
            is SyncEvent.MessageCancelled -> applyQueueDelivery(event)
            is SyncEvent.StreamDelta -> handleStreamDelta(event)
            is SyncEvent.StreamBaseline -> handleStreamBaseline(event)
            is SyncEvent.StreamEnd -> handleStreamEnd(event)
            is SyncEvent.MessagesInvalidated -> {
                val boundary = event.truncateFromLocalId
                if (event.isRewind && boundary != null) {
                    rewindTo(boundary)
                } else {
                    clear()
                }
                scope.launch { syncTail() }
            }
            is SyncEvent.ScheduledMatured -> scope.launch { syncTail(ensureAfterCurrent = true) }
            else -> Unit
        }
    }

    /**
     * Apply a queue verdict to rows present at write time. [canApply] and the
     * mutation read the same window under its lock. [onApplied] receives only
     * matched logical ids after the write, including an already-matching row.
     * A frame that beats the row's message echo has no target to acknowledge.
     */
    internal suspend fun applyQueueDelivery(
        event: SyncEvent,
        canApply: (String) -> Boolean = { true },
        onApplied: (List<String>) -> Unit = {},
    ) {
        var applied: List<String> = emptyList()
        var changed = false
        update { previous ->
            fun eligible(localIds: List<String>, accepts: (WindowMessage) -> Boolean): List<String> {
                val targets = localIds.toSet()
                return previous.messages.mapNotNull { row ->
                    val id = row.localId ?: return@mapNotNull null
                    id.takeIf { it in targets && accepts(row) && canApply(it) }
                }.distinct()
            }
            val next = when (event) {
                is SyncEvent.MessagesConsumed -> {
                    applied = eligible(event.localIds) { it.status != MessageStatus.Failed }
                    MessageWindowLogic.markConsumed(previous, applied, event.invokedAt, event.steered)
                }
                is SyncEvent.MessagesIndeterminate -> {
                    applied = eligible(event.localIds) { it.invokedAtOrNull == null }
                    if (event.dispatching) MessageWindowLogic.markDispatching(previous, applied)
                    else MessageWindowLogic.markIndeterminate(previous, applied)
                }
                is SyncEvent.MessagesRequeued -> {
                    applied = eligible(event.localIds) { it.invokedAtOrNull == null }
                    MessageWindowLogic.markRequeued(previous, applied)
                }
                is SyncEvent.MessageCancelled -> {
                    val localId = event.localId?.takeIf { it.isNotEmpty() }
                    val aliases = setOfNotNull(event.messageId.takeIf { it.isNotEmpty() }, localId)
                    val row = previous.messages.firstOrNull { it.id in aliases || it.localId in aliases }
                    val key = row?.let { localId ?: it.localId ?: it.id }
                    if (key != null && canApply(key)) {
                        applied = listOf(key)
                        aliases.fold(previous, MessageWindowLogic::removeByLocalIdOrId)
                    } else previous
                }
                else -> previous
            }
            changed = next !== previous
            next
        }
        if (applied.isNotEmpty()) onApplied(applied)
        if (changed) persist()
    }

    /** SSE `message-received` ingest (web `ingestIncomingMessages`). */
    suspend fun ingestSseMessages(messages: List<WindowMessage>) = ingestSseMessages(messages, keepDelivery = false)

    /** The slower session pipe can echo a row whose newer verdict already arrived on the global pipe. */
    internal suspend fun ingestEarlierMessageEcho(message: DecryptedMessage) =
        ingestSseMessages(listOf(message.asWindowMessage()), keepDelivery = true)

    private suspend fun ingestSseMessages(messages: List<WindowMessage>, keepDelivery: Boolean) {
        if (messages.isEmpty()) return
        update { previous ->
            var base = previous
            for (message in messages) {
                val settledStreamId = extractSettledStreamId(message) ?: continue
                activeStreams.remove(settledStreamId)
                base = MessageWindowLogic.removeByLocalIdOrId(base, "$LIVE_STREAM_ID_PREFIX$settledStreamId")
            }
            val incoming = if (!keepDelivery) messages else messages.map { echo ->
                if (echo.invokedAtOrNull != null) return@map echo
                val current = base.messages.firstOrNull {
                    it.id == echo.id || (echo.localId != null && it.localId == echo.localId)
                } ?: return@map echo
                current.copy(
                    wire = echo.wire.copy(deliveryState = current.wire.deliveryState, deliveryPending = current.wire.deliveryPending),
                )
            }
            MessageWindowLogic.ingestIncoming(base, incoming)
        }
        persist()
    }

    // --------------------------------------------------- true delta streaming --

    /**
     * `stream-baseline` (`R3-08`): seed or reset an in-flight stream accumulator
     * from the hub's accumulated text and synthesize the live message row.
     */
    private suspend fun handleStreamBaseline(event: SyncEvent.StreamBaseline) {
        val createdAt = event.createdAt ?: System.currentTimeMillis()
        update { previous ->
            val expectedOffset = maxOf(event.offset, event.text.length)
            activeStreams[event.streamId] = ActiveDeltaStream(
                streamId = event.streamId,
                kind = event.kind,
                text = StringBuilder(event.text),
                createdAt = createdAt,
                lastSeq = event.seq,
                expectedOffset = expectedOffset,
            )
            val liveRow = buildLiveStreamWindowMessage(
                streamId = event.streamId,
                kind = event.kind,
                text = event.text,
                createdAt = createdAt,
                live = true,
            )
            MessageWindowLogic.ingestIncoming(previous, listOf(liveRow))
        }
    }

    /**
     * `stream-delta` (`R3-08`): append an incremental chunk when `offset`
     * matches the expected position; ignore duplicate/already-applied chunks
     * idempotently; on an `offset` jump or kind mismatch, drop the partial
     * stream and trigger `syncTail()` to self-heal from the hub.
     */
    private suspend fun handleStreamDelta(event: SyncEvent.StreamDelta) {
        var needsResync = false
        update { previous ->
            val existing = activeStreams[event.streamId]
            if (existing == null) {
                if (event.offset != 0) {
                    needsResync = true
                    return@update previous
                }
                val createdAt = event.createdAt ?: System.currentTimeMillis()
                val stream = ActiveDeltaStream(
                    streamId = event.streamId,
                    kind = event.kind,
                    text = StringBuilder(event.delta),
                    createdAt = createdAt,
                    lastSeq = event.seq,
                    expectedOffset = event.delta.length,
                )
                activeStreams[event.streamId] = stream
                val liveRow = buildLiveStreamWindowMessage(
                    streamId = event.streamId,
                    kind = event.kind,
                    text = stream.text.toString(),
                    createdAt = createdAt,
                    live = true,
                )
                return@update MessageWindowLogic.ingestIncoming(previous, listOf(liveRow))
            }

            if (existing.kind != event.kind) {
                activeStreams.remove(event.streamId)
                needsResync = true
                return@update MessageWindowLogic.removeByLocalIdOrId(previous, "$LIVE_STREAM_ID_PREFIX${event.streamId}")
            }

            // Duplicate / replayed delta already covered by our buffer (or baseline).
            if (event.offset + event.delta.length <= existing.expectedOffset) {
                return@update previous
            }

            // Offset jump / missing chunk: discard corrupted partial stream and self-heal.
            if (event.offset != existing.expectedOffset) {
                activeStreams.remove(event.streamId)
                needsResync = true
                return@update MessageWindowLogic.removeByLocalIdOrId(previous, "$LIVE_STREAM_ID_PREFIX${event.streamId}")
            }

            existing.text.append(event.delta)
            existing.lastSeq = event.seq
            existing.expectedOffset = event.offset + event.delta.length
            val liveRow = buildLiveStreamWindowMessage(
                streamId = event.streamId,
                kind = event.kind,
                text = existing.text.toString(),
                createdAt = existing.createdAt,
                live = true,
            )
            MessageWindowLogic.ingestIncoming(previous, listOf(liveRow))
        }
        if (needsResync) {
            scope.launch { syncTail(ensureAfterCurrent = true) }
        }
    }

    /**
     * `stream-end` (`R3-08`): close the active accumulator. When `finalText` is
     * present, update the synthetic row with the final settled text until the
     * persisted `message-received` supersedes it; otherwise drop the ephemeral
     * live row. An `overflow` end triggers `syncTail()` to fetch the full row.
     */
    private suspend fun handleStreamEnd(event: SyncEvent.StreamEnd) {
        update { previous ->
            val removed = activeStreams.remove(event.streamId)
            val finalText = event.finalText
            if (finalText != null) {
                val createdAt = removed?.createdAt ?: System.currentTimeMillis()
                val settledRow = buildLiveStreamWindowMessage(
                    streamId = event.streamId,
                    kind = event.kind,
                    text = finalText,
                    createdAt = createdAt,
                    live = false,
                )
                MessageWindowLogic.ingestIncoming(previous, listOf(settledRow))
            } else {
                MessageWindowLogic.removeByLocalIdOrId(previous, "$LIVE_STREAM_ID_PREFIX${event.streamId}")
            }
        }
        if (event.reason == "overflow") {
            scope.launch { syncTail(ensureAfterCurrent = true) }
        }
    }

    // ----------------------------------------- on-demand full message fetch --

    /**
     * On-demand full message expansion (`R3-12`): when a row in the current
     * window carries `truncatedContent != null` (from `previewMode=1`), fetches
     * the untruncated row via `GET /api/sessions/:id/messages/:messageId` and
     * replaces it in place. Concurrent calls for the same [messageId] share one
     * in-flight request. Safe no-op when the row is already untruncated, absent,
     * or when talking to an older hub that answers 404/null.
     */
    suspend fun loadFullMessage(messageId: String): WindowMessage? {
        if (messageId.isBlank()) return null
        val existing = _state.value.messages.firstOrNull { it.id == messageId }
        if (existing != null && existing.wire.truncatedContent == null) {
            return existing
        }
        val (deferred, isOwner) = synchronized(controllerLock) {
            val inFlight = fullMessageInFlight[messageId]
            if (inFlight != null && inFlight.isActive) {
                inFlight to false
            } else {
                val created = scope.async { fetchAndReplaceFullMessage(messageId) }
                fullMessageInFlight[messageId] = created
                created to true
            }
        }
        return try {
            deferred.await()
        } finally {
            if (isOwner) {
                synchronized(controllerLock) {
                    if (fullMessageInFlight[messageId] === deferred) {
                        fullMessageInFlight.remove(messageId)
                    }
                }
            }
        }
    }

    private suspend fun fetchAndReplaceFullMessage(messageId: String): WindowMessage? {
        val response = api.getMessage(sessionId, messageId) ?: return null
        val fetched = response.message.asWindowMessage()
        var applied: WindowMessage? = null
        update { previous ->
            val current = previous.messages.firstOrNull { it.id == messageId } ?: return@update previous
            val preservedWire = if (fetched.wire.rowHash == null && current.wire.rowHash != null) {
                fetched.wire.copy(rowHash = current.wire.rowHash)
            } else {
                fetched.wire
            }
            val mergedRow = fetched.copy(
                wire = preservedWire,
                status = fetched.status ?: current.status,
                steered = fetched.steered || current.steered,
            )
            applied = mergedRow
            MessageWindowLogic.mergeRefreshedRow(previous, mergedRow)
        }
        if (applied != null) {
            persist()
        }
        return applied
    }

    /** SSE `messages-consumed` (web `markMessagesConsumed`). */
    suspend fun markConsumed(localIds: List<String>, invokedAt: Long, steered: Boolean = false) {
        if (localIds.isEmpty()) return
        // The row is the conversation's, taken: any selector dismissal of it is over.
        clearDismissedQueued(localIds)
        update { MessageWindowLogic.markConsumed(it, localIds, invokedAt, steered) }
        persist()
    }

    // ------------------------------------------------- dismissed queued rows --

    /**
     * Rows the reader took off the queued selector by cancelling one whose
     * outcome the hub could not settle (web `queueDismissed`, #1839): the row
     * stops being a *waiting* message for that list, while the conversation
     * keeps it as one whose outcome is still the reader's to resolve.
     *
     * Keyed by localId (a row's identity across its optimistic id → hub id),
     * in memory only — the mark is this screen's own bookkeeping — and a
     * consumed, requeued, or removed row drops it.
     */
    private val dismissedQueuedRows: MutableSet<String> = java.util.Collections.synchronizedSet(mutableSetOf())

    /** Web `appendOptimisticMessage`'s `queueDismissed: true`: the row leaves the selector. */
    fun dismissQueuedRow(localId: String) {
        if (localId.isNotBlank()) dismissedQueuedRows.add(localId)
    }

    /** Web `isWaitingForAgent`'s `!msg.queueDismissed`: whether the row left the selector. */
    fun isQueuedRowDismissed(localId: String?): Boolean = localId != null && localId.isNotBlank() && localId in dismissedQueuedRows

    /** Web `markMessagesConsumed` / `markMessagesRequeued`: the row is the queue's again. */
    private fun clearDismissedQueued(localIds: Collection<String>) {
        if (localIds.isEmpty()) return
        synchronized(dismissedQueuedRows) { dismissedQueuedRows.removeAll(localIds.toSet()) }
    }

    /**
     * The rows a guarded mark actually took, keyed by localId — see
     * [markDispatching].
     */
    private suspend fun applyGuardedMark(
        localIds: List<String>,
        onlyIf: Map<String, WindowMessage>?,
        transform: (MessageWindowState, List<String>, Map<String, WindowMessage>?) -> MessageWindowState,
    ): Map<String, WindowMessage> {
        if (localIds.isEmpty()) return emptyMap()
        val wanted = localIds.toSet()
        var applied: Map<String, WindowMessage> = emptyMap()
        update {
            val previous = it
            val next = transform(previous, localIds, onlyIf)
            applied = next.messages.mapNotNull { message ->
                val id = message.localId ?: return@mapNotNull null
                if (id !in wanted) return@mapNotNull null
                val before = previous.messages.firstOrNull { row -> row.localId == id }
                if (before === message) return@mapNotNull null
                id to message
            }.toMap()
            next
        }
        persist()
        return applied
    }

    /**
     * SSE `messages-indeterminate {dispatching:false}` (web
     * `markMessagesIndeterminate`): the rows' delivery outcome is unknown —
     * unconfirmed and not dispatching, so they offer manual resolution.
     *
     * [onlyIf] is the queued-state reconciliation's (and the steer
     * read-back's) write-time guard — see [MessageWindowLogic.
     * markUnconfirmedDelivery]; null (the SSE path) applies unconditionally.
     *
     * @return the rows this write took (the written instances), keyed by
     *   localId; a row the guard refused, or a reference-stable no-op, is
     *   left out.
     */
    suspend fun markIndeterminate(localIds: List<String>, onlyIf: Map<String, WindowMessage>? = null): Map<String, WindowMessage> =
        applyGuardedMark(localIds, onlyIf, MessageWindowLogic::markIndeterminate)

    /**
     * SSE `messages-indeterminate {dispatching:true}` (web
     * `markMessagesDispatching`): the rows say a delivery is under way —
     * unconfirmed, but not unknown, so they offer no manual resolution.
     *
     * [onlyIf] is the queued-state reconciliation's (and the steer
     * read-back's) write-time guard — see [MessageWindowLogic.
     * markUnconfirmedDelivery]; null (the SSE path) applies unconditionally.
     *
     * @return the rows this write took, keyed by localId (the written
     *   instances; a row the guard refused, or a reference-stable no-op, is
     *   left out). A caller that needs "the row my hold left" reads it from
     *   here, never from a re-read after [persist] — an SSE word landing in
     *   that gap would otherwise be mistaken for the hold.
     */
    suspend fun markDispatching(localIds: List<String>, onlyIf: Map<String, WindowMessage>? = null): Map<String, WindowMessage> =
        applyGuardedMark(localIds, onlyIf, MessageWindowLogic::markDispatching)

    /** Inspect and mark in one write; the returned reference belongs to this receipt, not a later SSE. */
    suspend fun holdSteeredDelivery(localId: String): WindowMessage? =
        applyGuardedMark(listOf(localId), onlyIf = null) { current, _, _ ->
            MessageWindowLogic.holdSteeredDelivery(current, localId)
        }[localId]

    /**
     * SSE `messages-requeued` (web `markMessagesRequeued`): the rows are back
     * to plainly queued, any unconfirmed-delivery mark cleared.
     *
     * [onlyIf] as on [markIndeterminate].
     *
     * @return the rows this write took, keyed by localId.
     */
    suspend fun markRequeued(localIds: List<String>, onlyIf: Map<String, WindowMessage>? = null): Map<String, WindowMessage> =
        applyGuardedMark(localIds, onlyIf, MessageWindowLogic::markRequeued)
            // A row back in the queue waits again: its dismissal is spent (web
            // `markMessagesRequeued` drops `queueDismissed`).
            .also { written -> clearDismissedQueued(written.keys) }

    /** A busy cancel restores an unknown-delivery row, but never overwrites a row received while DELETE was in flight. */
    suspend fun holdAfterBusyCancel(snapshot: WindowMessage): WindowMessage? {
        val held = WindowMessage(
            wire = snapshot.wire.copy(deliveryState = "indeterminate", deliveryPending = null),
            status = MessageStatus.Indeterminate,
            steered = snapshot.steered,
        )
        val written = update { previous ->
            val exists = previous.messages.any { it.id == snapshot.id || (snapshot.localId != null && it.localId == snapshot.localId) }
            if (exists) previous else MessageWindowLogic.appendOptimistic(previous, held)
        }
        if (written.messages.none { it === held }) return null
        persist()
        return held
    }

    /** SSE `message-cancelled` / optimistic DELETE removal (web `removeOptimisticMessage`). */
    suspend fun removeMessage(localIdOrId: String) {
        clearDismissedQueued(listOf(localIdOrId))
        update { MessageWindowLogic.removeByLocalIdOrId(it, localIdOrId) }
        persist()
    }

    // ------------------------------------------------------ optimistic sends --

    /** Append a pre-built optimistic row (web `appendOptimisticMessage`). */
    suspend fun appendOptimistic(message: WindowMessage) {
        // A row (re)appended is drawn where it belongs; the page's own write
        // that holds an unknown delivery sets the dismissal afterwards.
        message.localId?.let { localId -> clearDismissedQueued(listOf(localId)) }
        update { MessageWindowLogic.appendOptimistic(it, message) }
        persist()
    }

    /**
     * Append the standard optimistic row for a send
     * (`useSendMessage.createOptimisticMessage`): status `sending` until the
     * POST settles, then [updateStatus] to `queued`/`sent`/`failed`.
     */
    suspend fun appendOptimistic(
        localId: String,
        text: String,
        attachments: List<AttachmentMetadata>? = null,
        scheduledAt: Long? = null,
        deliveryMode: String = "queue",
        createdAt: Long = System.currentTimeMillis(),
    ) {
        appendOptimistic(
            buildOptimisticMessage(
                localId = localId,
                text = text,
                createdAt = createdAt,
                attachments = attachments,
                scheduledAt = scheduledAt,
                deliveryMode = deliveryMode,
                status = MessageStatus.Sending,
            ),
        )
    }

    suspend fun updateStatus(localId: String, status: MessageStatus) {
        update { MessageWindowLogic.updateStatus(it, localId, status) }
        persist()
    }

    /**
     * A cancel DELETE answered `{"status":"invoked"}` — too late, the agent
     * consumed the row. Remove the queued snapshot and ingest the returned
     * authoritative row as `sent` (web `useCancelQueuedMessage`).
     */
    suspend fun applyCancelInvoked(localId: String, message: WindowMessage) {
        removeMessage(localId)
        appendOptimistic(message.copy(status = MessageStatus.Sent))
    }

    // ------------------------------------------------- queued reconciliation --

    fun queuedReconcileCandidateLocalIds(): List<String> =
        MessageWindowLogic.queuedReconcileCandidateLocalIds(_state.value)

    suspend fun reconcileQueuedLocalIds(
        candidateLocalIds: List<String>,
        queuedLocalIds: List<String>,
        onlyIf: Map<String, WindowMessage>? = null,
    ) {
        update { MessageWindowLogic.reconcileQueuedLocalIds(it, candidateLocalIds, queuedLocalIds, onlyIf) }
        persist()
    }

    /**
     * One gap-recovery step for a session message window (web
     * `recoverWindowAfterGapResume`).
     *
     * A resumed-with-gap connection (`resume: 'gap'`) cannot prove
     * continuity, and in-place row updates (merged tool-call ticks) keep the
     * row's original cursor position, so a plain cursor sync re-delivers new
     * rows but never the merged content of rows the window already holds.
     * Flag the window and let the next tail sync run the full recovery: the
     * cursor catch-up pulls every row the window missed, then an
     * authoritative latest page is applied as an upsert — rows present in the
     * page are replaced by id while already-loaded rows older than the latest
     * page and the hasMore/oldest cursor survive. A failed catch-up keeps the
     * flag and the original cursor, so the next sync retries the whole
     * recovery. Cold or structurally invalidated windows have nothing to
     * preserve and keep the plain reset choreography.
     */
    suspend fun recoverAfterGapResume() {
        // Web `recoverWindowAfterGapResume`: a resumed-with-gap pipe must not
        // reconcile the window a search target holds — the catch-up would
        // advance its cursor past the searched row and the latest-page upsert
        // would replace the context the reader jumped to.
        if (targetLocked) return
        val previous = _state.value
        if (previous.requiresLatestReset || previous.newestPosition == null || previous.epoch == null) {
            return syncTail()
        }
        update { it.copy(pendingGapRecovery = true) }
        syncTail()
    }

    /**
     * Queued-state recovery after a `resume: 'gap'` reconnect (port of
     * `web/src/lib/queued-state-reconciliation.ts`): tail-sync to the drain,
     * collect candidates, ask the hub for the verdict in ≤1000-id batches,
     * stamp invoked rows like `messages-consumed`, drop deleted candidates.
     * The window's gap recovery ([recoverAfterGapResume]) is a separate step
     * the sync-target layer runs first (web wires the two the same way).
     */
    suspend fun reconcileQueuedState() {
        syncTail(ensureAfterCurrent = true)
        val candidateLocalIds = queuedReconcileCandidateLocalIds()
        if (candidateLocalIds.isEmpty()) return
        // Reference baseline: a row is "unchanged" while the request is out
        // only if nothing (SSE, a local op) replaced its instance.
        val baseline = rowsByLocalId()
        val queuedLocalIds = mutableListOf<String>()
        val indeterminateLocalIds = mutableListOf<String>()
        val dispatchingLocalIds = mutableListOf<String>()
        val invokedLocalMessages = mutableListOf<Pair<String, Long>>()
        candidateLocalIds.chunked(QUEUED_STATE_BATCH_SIZE).forEach { batch ->
            val response = api.getQueuedState(sessionId, batch)
            queuedLocalIds += response.queuedLocalIds
            indeterminateLocalIds += response.indeterminateLocalIds
            dispatchingLocalIds += response.dispatchingLocalIds
            invokedLocalMessages += response.invokedLocalMessages.map { it.localId to it.invokedAt }
        }
        val invokedByTimestamp = LinkedHashMap<Long, MutableList<String>>()
        for ((localId, invokedAt) in invokedLocalMessages) {
            invokedByTimestamp.getOrPut(invokedAt) { mutableListOf() }.add(localId)
        }
        for ((invokedAt, localIds) in invokedByTimestamp) {
            markConsumed(localIds, invokedAt)
        }
        // Nonterminal snapshots must not overwrite newer SSE or local
        // operations (web `queued-state-reconciliation.ts`): the plain-queued
        // verdict clears stale unresolved marks, the dispatching subset is
        // marked after the unknown one so a live dispatch wins, and every
        // held id counts as known for the reconcile verdict. The web's
        // `unchanged` check and its marks are one synchronous step; here each
        // mark is a suspend write and SSE can land between a check and the
        // write, so the verdict's rows ride WITH the writes: a mark applies
        // only to a row that is still one the verdict read — the baseline, or
        // a row an earlier mark of this same verdict wrote (the web runs the
        // marks in this order over the unchanged rows, so a later mark wins
        // for a row in two lists). A terminal `invoked` needs no such guard —
        // it outranks every unsettled word anyway.
        val dispatching = dispatchingLocalIds.toSet()
        var held: Map<String, WindowMessage> = baseline
        held += markRequeued(queuedLocalIds, onlyIf = held)
        held += markIndeterminate(indeterminateLocalIds.filter { it !in dispatching }, onlyIf = held)
        held += markDispatching(dispatchingLocalIds, onlyIf = held)
        reconcileQueuedLocalIds(
            candidateLocalIds,
            queuedLocalIds + indeterminateLocalIds + dispatchingLocalIds,
            onlyIf = held,
        )
    }

    /**
     * Rows keyed by `localId` at the moment the queued-state request left
     * (identity matters — see [reconcileQueuedState]): the web's baseline
     * map, `baseline.get(id) === current.get(id)`.
     */
    private fun rowsByLocalId(): Map<String, WindowMessage> =
        _state.value.messages.mapNotNull { message -> message.localId?.let { it to message } }.toMap()

    // ------------------------------------------------------------ lifecycle --

    /** Switch view mode (web `setMessageViewMode`); tail re-entry trims. */
    suspend fun setViewMode(mode: MessageViewMode) {
        update { MessageWindowLogic.setViewMode(it, mode) }
        persist()
    }

    /**
     * Session (re-)activation (web `activateMessageWindow`): trims back to
     * the visible window and, with usable persisted state, requests a
     * fresh-latest trailing run from an in-flight sync.
     */
    suspend fun activate() {
        // Web `activateMessageWindow`: a search-locked window keeps its rows as
        // the target left them — trimming back to the visible window here would
        // evict the very rows the jump is about to scroll to.
        if (targetLocked) return
        var requestedLatest = false
        update { previous ->
            val activation = MessageWindowLogic.activate(previous)
            requestedLatest = activation.requestedLatest
            activation.state
        }
        if (requestedLatest) {
            synchronized(controllerLock) {
                if (running != null) {
                    trailingRequested = true
                }
            }
        }
    }

    /** Web `clearMessageWindow`: forget everything but keep generations poisoned. */
    suspend fun clear() {
        // Web `clearMessageWindow`: the lock goes with the window it was
        // holding — `messages-invalidated` is authoritative and the rows it
        // announces cannot be reclaimed by any search target.
        targetLocked = false
        locatedMessageId = null
        cutInFlightWork()
        snapshots?.delete(sessionId)
        update { previous ->
            activeStreams.clear()
            MessageWindowLogic.createState(sessionId).copy(
                syncGeneration = previous.syncGeneration + 1,
                olderGeneration = previous.olderGeneration + 1,
            )
        }
    }

    /**
     * Apply the known local effect of a successful rewind before the hub's
     * snapshot arrives (web `rewindMessageWindow`): the boundary row and every
     * later row are gone, the rows before it stay, and the window demands an
     * authoritative latest page instead of a cursor catch-up.
     *
     * The boundary is the event's `truncateFromLocalId` — the local id of the
     * first removed row, which only the rows this client sent carry. When the
     * boundary is not in the loaded window (it scrolled out of the retained
     * range, or the window is a context jump elsewhere in the history) the
     * whole window is cleared instead: keeping rows would show history the cut
     * removed until the snapshot lands.
     *
     * A cut is applied once per boundary ([appliedRewindBoundaries]): a
     * reconnect replays frames, and the forced resync after the rewind POST
     * races the frame, so the same verdict arrives more than once and only the
     * first copy may slice. The kept prefix is written to disk before this
     * returns, so a process death between the cut and its tail sync cannot
     * resurrect the removed rows (the snapshot's nulled cursors and epoch make
     * [MessageWindowLogic.hydrate] demand a latest page).
     *
     * @return true when this call applied the cut (or its clear fallback),
     *   false when the same boundary had already been applied.
     */
    suspend fun rewindTo(boundaryLocalId: String): Boolean {
        val boundary = boundaryLocalId.takeIf { it.isNotEmpty() } ?: return false
        val fresh = stateMutex.withLock { appliedRewindBoundaries.add(boundary) }
        if (!fresh) return false
        // Authoritative: the search lock the window was holding goes with the
        // history the cut removed, and no in-flight read may commit over it.
        targetLocked = false
        locatedMessageId = null
        cutInFlightWork()
        var missed = false
        update { previous ->
            val boundaryIndex = previous.messages.indexOfFirst { it.localId == boundary }
            if (boundaryIndex < 0) {
                missed = true
                previous
            } else {
                MessageWindowLogic.applyRewind(previous, boundaryIndex)
            }
        }
        if (missed) {
            clear()
            return true
        }
        persist()
        return true
    }

    /**
     * Seed this window from another session's (web
     * `seedMessageWindowFromSession`) — resume/reopen can hand back a new
     * session id; the old rows render instantly and `requiresLatestReset`
     * forces a fresh latest page underneath.
     */
    suspend fun seedFrom(source: MessageWindowStore) {
        if (source.sessionId == sessionId) return
        // A seeded window is a fresh open, not the source's jump: the lock the
        // source held does not travel with its rows.
        targetLocked = false
        locatedMessageId = null
        cutInFlightWork()
        val sourceState = source.state.value
        update { target ->
            activeStreams.clear()
            MessageWindowLogic.seededState(sourceState, target)
        }
        persist()
    }

    /** Immediately flush any debounced disk snapshot for this session. */
    suspend fun flushSnapshots() {
        snapshots?.flush(sessionId)
    }

    /** Fire-and-forget flush on the store's hub scope (e.g., when closing a chat screen). */
    fun flushSnapshotsAsync() {
        if (snapshots == null) return
        scope.launch { snapshots.flush(sessionId) }
    }

    // -------------------------------------------------------------- internals --

    /**
     * Cut every in-flight read and stop the trailing-run chain: the caller is
     * about to replace the window (clear, seed, rewind), and a run that
     * finishes afterwards must not chain another one, nor may its response
     * land on the new state (the caller's generation bump is the other half of
     * that guard). Web `cutSpentRequests` + `tailSyncControllers.delete`.
     */
    private fun cutInFlightWork() {
        val (superseded, inFlightFull) = synchronized(controllerLock) {
            controllerEpoch += 1
            val current = running
            running = null
            trailingRequested = false
            coldOpenPendingReconcile = false
            val fullJobs = fullMessageInFlight.values.toList()
            fullMessageInFlight.clear()
            current to fullJobs
        }
        superseded?.job?.cancel()
        inFlightFull.forEach { it.cancel() }
    }

    private suspend fun update(transform: (MessageWindowState) -> MessageWindowState): MessageWindowState =
        stateMutex.withLock {
            val next = transform(_state.value).copy(historyRetentionLimit = historyRetentionLimit)
            _state.value = next
            next
        }

    /** Identity baseline of the current rows, keyed by id (web `requestBaseline`). */
    private fun baseline(): Map<String, WindowMessage> =
        _state.value.messages.associateBy { it.id }

    private fun MessagesResponse.windowMessages(): List<WindowMessage> =
        messages.map { it.asWindowMessage() }

    private suspend fun persist() {
        val snapshotStore = snapshots ?: return
        val state = _state.value
        // A context/history window persists too — local rows and queued-state
        // changes must survive a kill mid-context — but toPersisted degrades
        // its head so hydration demands an authoritative latest page instead
        // of a cursor catch-up past the interval the window skipped.
        if (MessageWindowLogic.shouldPersist(state)) {
            snapshotStore.save(sessionId, MessageWindowLogic.toPersisted(state))
        } else {
            snapshotStore.delete(sessionId)
        }
    }

    private data class ReconciledLatestPage(
        val messages: List<WindowMessage>,
        val page: MessagesPage,
    )

    /**
     * Fetch the latest page, using the Hub's fingerprint manifest protocol
     * (`rowHashes=1&knownEpoch=<epoch>&manifestAnyEpoch=1` → `ids=...`) when
     * the window already holds labelled cached rows. Older hubs that omit
     * `page.rowHashes` transparently fall back to the full page returned in
     * that same response.
     */
    private suspend fun fetchLatestOrManifestReconcile(
        limit: Int,
        minConversation: Int?,
        knownEpoch: Long?,
        requestBaseline: Map<String, WindowMessage>,
        allowManifest: Boolean,
        generation: Long,
    ): ReconciledLatestPage? {
        val cachedHashes: Map<String, String> = if (allowManifest && limit == PAGE_SIZE && knownEpoch != null) {
            requestBaseline.values
                .mapNotNull { row -> row.wire.rowHash?.let { row.id to it } }
                .toMap()
        } else {
            emptyMap()
        }
        if (cachedHashes.isEmpty() || knownEpoch == null) {
            val response = api.getMessages(
                sessionId,
                MessagesQuery.Latest(
                    limit = limit,
                    minConversation = minConversation,
                    previewMode = previewMode,
                ),
            )
            if (!isCurrentTailSync(generation)) return null
            return ReconciledLatestPage(response.windowMessages(), response.page)
        }

        val manifestResponse = api.getMessages(
            sessionId,
            MessagesQuery.Manifest(
                limit = PAGE_SIZE,
                knownEpoch = knownEpoch,
                manifestAnyEpoch = true,
            ),
        )
        if (!isCurrentTailSync(generation)) return null

        val manifest = manifestResponse.page.rowHashes
            // Older hub or explicit reset full page: the response already carries the rows.
            ?: return ReconciledLatestPage(manifestResponse.windowMessages(), manifestResponse.page)

        val changedIds = manifest
            .filter { entry -> cachedHashes[entry.id] != entry.hash }
            .map { it.id }

        if (changedIds.size > RECONCILE_MAX_IDS) {
            val full = api.getMessages(
                sessionId,
                MessagesQuery.Latest(limit = PAGE_SIZE, previewMode = previewMode),
            )
            if (!isCurrentTailSync(generation)) return null
            return ReconciledLatestPage(full.windowMessages(), full.page)
        }

        val fetchedById: Map<String, WindowMessage> = if (changedIds.isEmpty()) {
            emptyMap()
        } else {
            val idsResponse = api.getMessages(
                sessionId,
                MessagesQuery.ByIds(
                    limit = PAGE_SIZE,
                    knownEpoch = manifestResponse.page.epoch,
                    ids = changedIds,
                    previewMode = previewMode,
                ),
            )
            if (!isCurrentTailSync(generation)) return null
            if (idsResponse.page.epoch != manifestResponse.page.epoch) {
                // Epoch moved between manifest and ByIds: hub returned the full page.
                return ReconciledLatestPage(idsResponse.windowMessages(), idsResponse.page)
            }
            idsResponse.windowMessages().associateBy { it.id }
        }

        val reconstructed = manifest.mapNotNull { entry ->
            fetchedById[entry.id] ?: requestBaseline[entry.id]
        }
        return ReconciledLatestPage(reconstructed, manifestResponse.page)
    }

    private companion object {
        const val QUEUED_STATE_BATCH_SIZE = 1000
        const val FIRST_PAINT_MIN_CONVERSATION = 1
        const val RECONCILE_MAX_IDS = 64
        const val LIVE_STREAM_ID_PREFIX = "live-stream:"

        /** Gap recovery refreshes at most this many retained non-terminal
         *  tool-call rows through the message-context endpoint (newest
         *  first). Live calls are a handful; the bound keeps a pathological
         *  window from fanning out requests. */
        const val GAP_ROW_REFRESH_LIMIT = 20
    }

    private fun buildLiveStreamWindowMessage(
        streamId: String,
        kind: String,
        text: String,
        createdAt: Long,
        live: Boolean,
    ): WindowMessage {
        val data = buildJsonObject {
            put("type", if (kind == "text") "message" else "reasoning")
            put("id", streamId)
            put("message", text)
            if (kind == "text") put("streamSnapshot", true)
            if (live) put("live", true)
        }
        val content = buildJsonObject {
            put("role", "agent")
            put(
                "content",
                buildJsonObject {
                    put("type", AGENT_MESSAGE_PAYLOAD_TYPE)
                    put("data", data)
                },
            )
            put("meta", buildJsonObject { put("sentFrom", "cli") })
        }
        return DecryptedMessage(
            id = "$LIVE_STREAM_ID_PREFIX$streamId",
            seq = null,
            localId = null,
            content = content,
            createdAt = createdAt,
        ).asWindowMessage()
    }

    /**
     * Extracts the stream id of a settled agent text/reasoning row so an
     * incoming settled `message-received` atomically supersedes any ephemeral
     * `live-stream:<streamId>` row assembled from `stream-delta` frames.
     */
    private fun extractSettledStreamId(message: WindowMessage): String? {
        if (message.id.startsWith(LIVE_STREAM_ID_PREFIX)) return null
        val envelope = message.wire.content as? JsonObject ?: return null
        if ((envelope["role"] as? JsonPrimitive)?.contentOrNull != "agent") return null
        val payload = envelope["content"] as? JsonObject ?: return null
        if ((payload["type"] as? JsonPrimitive)?.contentOrNull != AGENT_MESSAGE_PAYLOAD_TYPE) return null
        val data = payload["data"] as? JsonObject ?: return null
        val dataType = (data["type"] as? JsonPrimitive)?.contentOrNull
        if (dataType != "message" && dataType != "reasoning") return null
        if (data["live"] == JsonPrimitive(true)) return null
        return (data["id"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
    }

    /** A cached tool-call row that can still be enriched in place: its
     *  payload is a live `tool-call` whose merged status has not reached a
     *  terminal tier. Terminal rows are done; unknown or missing status
     *  reads as pending. */
    private fun isNonTerminalToolCallRow(message: WindowMessage): Boolean {
        val envelope = message.wire.content as? JsonObject ?: return false
        if ((envelope["role"] as? JsonPrimitive)?.contentOrNull != "agent") return false
        val payload = envelope["content"] as? JsonObject ?: return false
        if ((payload["type"] as? JsonPrimitive)?.contentOrNull != AGENT_MESSAGE_PAYLOAD_TYPE) return false
        val data = payload["data"] as? JsonObject ?: return false
        if ((data["type"] as? JsonPrimitive)?.contentOrNull != "tool-call") return false
        val status = (data["status"] as? JsonPrimitive)?.contentOrNull
        return status != "completed" && status != "failed"
    }
}
