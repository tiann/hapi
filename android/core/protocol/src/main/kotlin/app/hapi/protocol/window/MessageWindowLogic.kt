package app.hapi.protocol.window

import app.hapi.protocol.wire.MessageContextPage
import app.hapi.protocol.wire.MessagesPage
import app.hapi.protocol.wire.hasExplicitNullInvokedAt
import app.hapi.protocol.wire.stringOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Pure state transitions of the message window — a function-for-function port
 * of `web/src/lib/message-window-store.ts` (with the async orchestration
 * stripped out; `:core:data`'s `MessageWindowStore` re-adds it). Every
 * function takes the previous [MessageWindowState] and returns the next one;
 * nothing here touches clocks, I/O, or coroutines, so the whole surface is
 * fixture-comparable.
 */
object MessageWindowLogic {

    enum class TrimMode { Append, Prepend }

    fun createState(sessionId: String): MessageWindowState = MessageWindowState(sessionId = sessionId)

    // -------------------------------------------------------------- helpers --

    /** Web `buildState`: swap the messages list, re-derive seq bounds, bump the version on identity change. */
    private fun MessageWindowState.withMessages(messages: List<WindowMessage>): MessageWindowState {
        if (messages === this.messages) return this
        var oldestSeq: Long? = null
        var newestSeq: Long? = null
        for (message in messages) {
            val seq = message.seq ?: continue
            oldestSeq = if (oldestSeq == null) seq else minOf(oldestSeq, seq)
            newestSeq = if (newestSeq == null) seq else maxOf(newestSeq, seq)
        }
        return copy(
            messages = messages,
            oldestSeq = oldestSeq,
            newestSeq = newestSeq,
            messagesVersion = messagesVersion + 1,
        )
    }

    /** A row's compound position; rows without a server `seq` have none. */
    fun messagePosition(message: WindowMessage): MessagePosition? {
        val seq = message.seq ?: return null
        return MessagePosition(at = message.positionAt, seq = seq)
    }

    /**
     * Swap one row's content in place (the gap-recovery sweep's by-id
     * refresh): merged by id, re-deriving the seq bounds and bumping the
     * messages version like every other messages change.
     */
    fun mergeRefreshedRow(previous: MessageWindowState, row: WindowMessage): MessageWindowState =
        previous.withMessages(MessageMerge.mergeMessages(previous.messages, listOf(row)))

    enum class PositionEnd { Oldest, Newest }

    fun derivePosition(messages: List<WindowMessage>, end: PositionEnd): MessagePosition? {
        var selected: MessagePosition? = null
        for (message in messages) {
            val candidate = messagePosition(message) ?: continue
            val current = selected
            if (current == null) {
                selected = candidate
                continue
            }
            val comparison = candidate.compareTo(current)
            if ((end == PositionEnd.Oldest && comparison < 0) || (end == PositionEnd.Newest && comparison > 0)) {
                selected = candidate
            }
        }
        return selected
    }

    /** Pairwise page cursor (`pagePosition` in the web): both halves or nothing. */
    fun pagePosition(at: Long?, seq: Long?): MessagePosition? =
        if (at != null && seq != null) MessagePosition(at, seq) else null

    private fun maxPosition(a: MessagePosition?, b: MessagePosition?): MessagePosition? = when {
        a == null -> b
        b == null -> a
        a >= b -> a
        else -> b
    }

    // ---------------------------------------------------------------- trims --

    private data class Trim(val kept: List<WindowMessage>, val dropped: List<WindowMessage>)

    private fun sliceForTrim(items: List<WindowMessage>, limit: Int, mode: TrimMode): Trim {
        if (items.size <= limit) return Trim(items, emptyList())
        if (limit <= 0) return Trim(emptyList(), items)
        return when (mode) {
            TrimMode.Prepend -> Trim(items.subList(0, limit).toList(), items.subList(limit, items.size).toList())
            TrimMode.Append -> Trim(
                items.subList(items.size - limit, items.size).toList(),
                items.subList(0, items.size - limit).toList(),
            )
        }
    }

    /**
     * Codex background-agent trace rows (`agent-run-*`) get their own trim
     * bucket so long traces do not evict chat (web `isCodexAgentRunMessage`).
     */
    fun isCodexAgentRunMessage(message: WindowMessage): Boolean {
        val outer = message.wire.content as? JsonObject ?: return false
        if (outer["role"].stringOrNull != "agent") return false
        val content = outer["content"] as? JsonObject ?: return false
        if (content["type"].stringOrNull != "codex") return false
        val data = content["data"] as? JsonObject ?: return false
        val type = data["type"].stringOrNull
        return type == "agent-run-start" || type == "agent-run-update" || type == "agent-run-trace"
    }

    /**
     * Web `getReasoningStreamId`: the stream a reasoning row belongs to, or
     * null for anything else. Unrecognised shapes read as null, which means
     * "keep it".
     */
    private fun reasoningStreamId(message: WindowMessage): String? {
        val outer = message.wire.content as? JsonObject ?: return null
        if (outer["role"].stringOrNull != "agent") return null
        val content = outer["content"] as? JsonObject ?: return null
        if (content["type"].stringOrNull != "codex") return null
        val data = content["data"] as? JsonObject ?: return null
        if (data["type"].stringOrNull != "reasoning") return null
        val id = data["id"].stringOrNull ?: return null
        return id.takeIf { it.isNotBlank() }
    }

    /**
     * Web `getTextLiveStreamId`: the stream id of a replaceable live text
     * snapshot (`role == "agent"`, `content.type == "codex"`,
     * `data.type == "message"`, `data.live == true`, non-blank `data.id`), or
     * null for anything else (including settled text messages).
     */
    private fun liveTextStreamId(message: WindowMessage): String? {
        val outer = message.wire.content as? JsonObject ?: return null
        if (outer["role"].stringOrNull != "agent") return null
        val content = outer["content"] as? JsonObject ?: return null
        if (content["type"].stringOrNull != "codex") return null
        val data = content["data"] as? JsonObject ?: return null
        if (data["type"].stringOrNull != "message") return null
        if (data["live"] != JsonPrimitive(true)) return null
        val id = data["id"].stringOrNull ?: return null
        return id.takeIf { it.isNotBlank() }
    }

    private fun snapshotStreamKey(message: WindowMessage): String? {
        reasoningStreamId(message)?.let { return "reasoning:$it" }
        liveTextStreamId(message)?.let { return "live-text:$it" }
        return null
    }

    /**
     * Web `dropSupersededSnapshots`: collapse reasoning streams and live text
     * streams to the one newest snapshot per stream id. The CLI re-sends a
     * growing buffer under a stable stream id every few hundred milliseconds
     * and the timeline folds those rows into a single block, so spending window
     * budget on the older ones pushes the surrounding conversation out of
     * reach. Rows with no matching stream id are left alone.
     */
    private fun dropSupersededSnapshots(messages: List<WindowMessage>): List<WindowMessage> {
        val newestByStream = LinkedHashMap<String, WindowMessage>()
        for (message in messages) {
            val streamKey = snapshotStreamKey(message) ?: continue
            val incumbent = newestByStream[streamKey]
            if (incumbent == null) {
                newestByStream[streamKey] = message
                continue
            }
            // Fall back to arrival order when either row predates seq
            // numbering: `messages` is kept in display order, so later still
            // means newer.
            val challengerAt = messagePosition(message)
            val incumbentAt = messagePosition(incumbent)
            val newer = if (challengerAt != null && incumbentAt != null) {
                challengerAt >= incumbentAt
            } else {
                true
            }
            if (newer) newestByStream[streamKey] = message
        }
        if (newestByStream.isEmpty()) return messages
        val survivors = newestByStream.values.mapTo(HashSet()) { it.id }
        return messages.filter { snapshotStreamKey(it) == null || it.id in survivors }
    }

    /**
     * Trim to [regularLimit] while never dropping queued rows: superseded
     * reasoning and live text snapshots are collapsed first, the regular budget
     * shrinks by the queued count, `agent-run-*` rows trim against their own
     * [AGENT_RUN_WINDOW_SIZE] bucket, and queued rows are re-merged afterwards
     * (web `trimPreservingQueued`).
     */
    private fun trimPreservingQueued(incoming: List<WindowMessage>, regularLimit: Int, mode: TrimMode): Trim {
        val messages = dropSupersededSnapshots(incoming)
        val queued = messages.filter { it.isQueuedForInvocation }
        val queuedIds = queued.mapTo(HashSet()) { it.id }
        val nonQueued = messages.filter { it.id !in queuedIds }
        val agentRuns = nonQueued.filter { isCodexAgentRunMessage(it) }
        val regular = nonQueued.filter { !isCodexAgentRunMessage(it) }
        val regularTrim = sliceForTrim(regular, maxOf(0, regularLimit - queued.size), mode)
        val agentRunTrim = sliceForTrim(agentRuns, AGENT_RUN_WINDOW_SIZE, mode)
        return Trim(
            kept = MessageMerge.mergeMessages(regularTrim.kept + agentRunTrim.kept, queued),
            dropped = regularTrim.dropped + agentRunTrim.dropped,
        )
    }

    // ------------------------------------------------------------ retention --

    /** Web `shouldRetainWindowMessage`: queued, or renderable by the chat pipeline. */
    fun shouldRetainWindowMessage(message: WindowMessage): Boolean =
        message.isQueuedForInvocation || MessageRetention.isRenderable(message.wire.content)

    /**
     * How many of [incoming] would add a NEW renderable row (not already
     * represented by id or localId) — feeds the `applied` older-load outcome.
     */
    fun countNewRenderableMessages(previous: MessageWindowState, incoming: List<WindowMessage>): Int {
        val representedIds = previous.messages.mapTo(HashSet()) { it.id }
        val representedLocalIds = previous.messages.mapNotNullTo(HashSet()) { it.localId }
        var count = 0
        for (message in incoming) {
            if (!shouldRetainWindowMessage(message)) continue
            if (message.id in representedIds) continue
            val localId = message.localId
            if (localId != null && localId in representedLocalIds) continue
            count += 1
            representedIds.add(message.id)
            if (localId != null) representedLocalIds.add(localId)
        }
        return count
    }

    // ---------------------------------------------------------------- merge --

    /**
     * Merge [incoming] into the window, trim per mode/limit, and repair
     * cursors/flags on overflow (web `mergeIntoWindow`): an append-side trim
     * flips `hasMore` and recomputes the older cursor from the oldest kept
     * row; a prepend-side trim drops tail rows, so the window no longer
     * reaches the live bottom — flag `requiresLatestReset` and, for an
     * ordinary history window, pull the newest cursor back to the newest kept
     * row (a context window instead keeps the live head in `newestPosition`
     * and clamps its forward cursor; see below).
     */
    fun mergeIntoWindow(
        previous: MessageWindowState,
        incoming: List<WindowMessage>,
        mode: TrimMode? = null,
        regularLimit: Int? = null,
        advanceTailRevision: Boolean = false,
    ): MessageWindowState {
        val retainedIncoming = incoming.filter { shouldRetainWindowMessage(it) }
        if (retainedIncoming.isEmpty()) {
            return previous
        }
        val effectiveMode = mode
            ?: if (previous.viewMode == MessageViewMode.History) TrimMode.Prepend else TrimMode.Append
        val effectiveLimit = regularLimit
            ?: if (previous.viewMode == MessageViewMode.History) previous.historyRetentionLimit else VISIBLE_WINDOW_SIZE
        val merged = MessageMerge.mergeMessages(previous.messages, retainedIncoming)
        val (kept, dropped) = trimPreservingQueued(merged, effectiveLimit, effectiveMode).let { it.kept to it.dropped }
        var next = previous.withMessages(kept)
        if (advanceTailRevision) {
            next = next.copy(tailRevision = previous.tailRevision + 1)
        }
        if (dropped.isEmpty()) {
            return next
        }
        if (effectiveMode == TrimMode.Append) {
            val oldest = derivePosition(kept, PositionEnd.Oldest)
            return next.copy(
                hasMore = true,
                oldestPosition = oldest ?: next.oldestPosition,
            )
        }
        val forwardCursor = previous.contextNewestPosition
        // A hit already inside the rendered window skips `loadMessageContext`,
        // so it has no cursor yet; the web seeds one here from what is retained
        // whenever the session is search-locked. That lock is app-layer state
        // this port does not hold, so only the clamp half applies.
        if (forwardCursor != null) {
            // A context window deliberately keeps the authoritative session head
            // in newestPosition. Replacing it with the retained boundary (as the
            // ordinary tail case below does) would make forward reading believe
            // it had caught up with itself. Clamp the forward cursor instead, so
            // any caller that trims from the newest end — older pages and live
            // SSE alike — stays consistent.
            val contiguousNewest = derivePosition(
                kept.filter { !it.isQueuedForInvocation && !it.isOptimistic },
                PositionEnd.Newest,
            )
            val clamped =
                if (contiguousNewest != null && contiguousNewest < forwardCursor) contiguousNewest else forwardCursor
            val head = previous.newestPosition
            return next.copy(
                requiresLatestReset = true,
                contextNewestPosition = clamped,
                hasMoreNewer = clamped != null && head != null && clamped < head,
            )
        }
        val newest = derivePosition(kept, PositionEnd.Newest)
        return next.copy(
            requiresLatestReset = true,
            newestPosition = newest,
        )
    }

    // -------------------------------------------------------- latest replace --

    /**
     * Apply a `latest` page (cold start, activation refresh, or a reset
     * response). With [replaceServerRows] the page is authoritative: every
     * server row captured in [requestBaseline] (by **reference**) is
     * discarded, while optimistic rows and rows that changed since the
     * request left (concurrent SSE) survive the swap (web
     * `applyLatestResponse`).
     */
    fun applyLatestResponse(
        previous: MessageWindowState,
        responseMessages: List<WindowMessage>,
        page: MessagesPage,
        replaceServerRows: Boolean,
        requestBaseline: Map<String, WindowMessage>,
        trimLimit: Int = VISIBLE_WINDOW_SIZE,
    ): MessageWindowState {
        val retainedResponseMessages = responseMessages.filter { shouldRetainWindowMessage(it) }
        val concurrentServerRows = previous.messages.filter { message ->
            !message.isOptimistic && requestBaseline[message.id] !== message
        }
        val preserved = if (replaceServerRows) {
            previous.messages.filter { message ->
                message.isOptimistic || requestBaseline[message.id] !== message
            }
        } else {
            previous.messages
        }
        val authoritative = MessageMerge.mergeMessages(preserved, retainedResponseMessages)
        val incoming = MessageMerge.mergeMessages(authoritative, concurrentServerRows)
        val (kept, dropped) = trimPreservingQueued(incoming, trimLimit, TrimMode.Append)
            .let { it.kept to it.dropped }
        val snapshotHead = pagePosition(page.snapshotHeadAt, page.snapshotHeadSeq)
            ?: derivePosition(responseMessages, PositionEnd.Newest)
        val newestKept = derivePosition(kept, PositionEnd.Newest)
        val newest = maxPosition(snapshotHead, newestKept)
        val responseOldest = pagePosition(page.nextBeforeAt, page.nextBeforeSeq)
        val oldest = when {
            dropped.isNotEmpty() -> derivePosition(kept, PositionEnd.Oldest)
            replaceServerRows -> responseOldest
            responseOldest == null -> previous.oldestPosition
            previous.oldestPosition == null -> responseOldest
            // An upsert keeps rows older than the response page, so the
            // older-paging cursor must stay on whichever side is older
            // instead of jumping to the response page's own bound.
            responseOldest <= previous.oldestPosition!! -> responseOldest
            else -> previous.oldestPosition
        }
        return previous.withMessages(kept).copy(
            readThroughRevision = maxOf(previous.readThroughRevision ?: 0, page.readThroughRevision ?: 0, kept.maxOfOrNull { it.wire.contentRevision ?: 0 } ?: 0),
            hasMore = page.hasMore || (!replaceServerRows && previous.hasMore) || dropped.isNotEmpty(),
            epoch = page.epoch,
            oldestPosition = oldest,
            newestPosition = newest,
            tailRevision = previous.tailRevision + 1,
            requiresLatestReset = false,
            // An authoritative latest window replaces the context entirely.
            contextNewestPosition = if (replaceServerRows) null else previous.contextNewestPosition,
            hasMoreNewer = if (replaceServerRows) false else previous.hasMoreNewer,
            isLoadingMore = if (replaceServerRows) false else previous.isLoadingMore,
            olderGeneration = if (replaceServerRows) previous.olderGeneration + 1 else previous.olderGeneration,
            warning = null,
        )
    }

    // --------------------------------------------------------- invalidations --

    /**
     * Web `markMessageWindowForLatestReset`: the window is no longer the
     * session's history, and the next tail sync must replace it with an
     * authoritative latest page. The rows kept here are what the reader still
     * knows to be true — the whole window for a fork/import/clear word, the
     * prefix before a rewind's boundary for a cut — so the transcript is never
     * blanked while the replacement is in flight.
     *
     * Both cursors and the epoch go: nothing retained may be used to *continue*
     * reading (an After catch-up from a cursor in front of a cut would re-add
     * the rows the cut removed). [MessageWindowState.hasMore] stays as it was,
     * like the web's — the replacement page decides it again.
     */
    fun beginLatestReset(previous: MessageWindowState, messages: List<WindowMessage>): MessageWindowState =
        previous.withMessages(messages).copy(
            epoch = null,
            contextNewestPosition = null,
            hasMoreNewer = false,
            oldestPosition = null,
            newestPosition = null,
            requiresLatestReset = true,
            preferLatestOnActivation = false,
            pendingGapRecovery = false,
            isSyncingTail = true,
            isLoadingMore = false,
            warning = null,
            loadFailed = false,
            syncGeneration = previous.syncGeneration + 1,
            olderGeneration = previous.olderGeneration + 1,
        )

    /**
     * Web `rewindMessageWindow`'s local effect: the boundary row and everything
     * after it are gone (the hub removed them; the reader asked for the cut),
     * so only the prefix before [boundaryIndex] is left to show, and it is
     * marked for the authoritative latest replacement.
     *
     * The prefix keeps its position in the transcript — the view mode, the
     * history anchor and the row instances are untouched — so a reader who was
     * inside the kept rows stays where they were while the hub's snapshot
     * arrives. [boundaryIndex] is the index of the first removed row; a
     * boundary that is not in the window is the caller's to handle (it clears).
     */
    fun applyRewind(previous: MessageWindowState, boundaryIndex: Int): MessageWindowState {
        if (boundaryIndex <= 0) {
            // Nothing before the boundary: an empty reset, not a kept prefix.
            return beginLatestReset(previous, emptyList())
        }
        val keep = boundaryIndex.coerceAtMost(previous.messages.size)
        if (keep == previous.messages.size) {
            // The boundary is not in this window — the caller is expected to
            // have checked; keeping every row would claim a cut that never landed.
            return previous
        }
        return beginLatestReset(previous, previous.messages.subList(0, keep).toList())
    }

    // ------------------------------------------------------------ tail sync --

    /**
     * Web `beginTailSync`: claim a new sync generation. The older generation
     * bumps too — an older-page response captured before this point must not
     * commit while the tail request is in flight, or a reset can mistake it
     * for concurrent SSE.
     *
     * [MessageWindowState.warning] is cleared — this attempt may be the one
     * that works — but [MessageWindowState.loadFailed] is **not**: it is what
     * keeps the failure notice (and its retrying button) up while the retry
     * that follows a failed load is out, instead of trading it for the
     * first-page skeleton and back.
     */
    fun beginTailSync(previous: MessageWindowState): MessageWindowState = previous.copy(
        syncGeneration = previous.syncGeneration + 1,
        olderGeneration = previous.olderGeneration + 1,
        isSyncingTail = true,
        isLoadingMore = false,
        warning = null,
    )

    /**
     * Web `finishTailSync`: settle the attempt [generation]. [warning] is
     * this attempt's own verdict, so it also decides
     * [MessageWindowState.loadFailed] — a warning failed the load, no warning
     * retried it successfully (rows and all).
     */
    fun finishTailSync(previous: MessageWindowState, generation: Long, warning: String?): MessageWindowState =
        if (previous.syncGeneration != generation) {
            previous
        } else {
            previous.copy(isSyncingTail = false, warning = warning, loadFailed = warning != null)
        }

    /**
     * Loop body of the after-cursor catch-up (web `runTailSync` inner
     * updater): merge the page, adopt its epoch, and advance the newest
     * cursor to `max(current, nextAfter)` — unless a prepend-side trim just
     * flagged a latest reset, in which case the cursor stays pulled back.
     */
    fun applyAfterPage(
        previous: MessageWindowState,
        responseMessages: List<WindowMessage>,
        page: MessagesPage,
        nextAfter: MessagePosition?,
    ): MessageWindowState {
        val merged = mergeIntoWindow(previous, responseMessages, advanceTailRevision = true)
        if (merged.requiresLatestReset) {
            return merged.copy(epoch = page.epoch, warning = null)
        }
        val newest = maxPosition(nextAfter, merged.newestPosition)
        return merged.copy(
            readThroughRevision = maxOf(merged.readThroughRevision ?: 0, page.readThroughRevision ?: 0, merged.messages.maxOfOrNull { it.wire.contentRevision ?: 0 } ?: 0),
            epoch = page.epoch,
            newestPosition = newest,
            warning = null,
        )
    }

    // ------------------------------------------------------------ view mode --

    /**
     * Re-enter tail mode (web `enterTailMode`): trim to the visible window;
     * when a history overflow flagged `requiresLatestReset`, drop epoch and
     * newest cursor so the next tail sync fetches a fresh latest page.
     */
    fun enterTailMode(previous: MessageWindowState): MessageWindowState {
        val trim = trimPreservingQueued(previous.messages, VISIBLE_WINDOW_SIZE, TrimMode.Append)
        val forceLatest = previous.requiresLatestReset
        val oldest = if (trim.dropped.isNotEmpty()) {
            derivePosition(trim.kept, PositionEnd.Oldest)
        } else {
            previous.oldestPosition
        }
        return previous.withMessages(trim.kept).copy(
            hasMore = previous.hasMore || trim.dropped.isNotEmpty(),
            viewMode = MessageViewMode.Tail,
            epoch = if (forceLatest) null else previous.epoch,
            oldestPosition = oldest,
            newestPosition = if (forceLatest) null else previous.newestPosition,
            // The context window is being left behind; its forward cursor must
            // not outlive it, or a later hit that is already inside the latest
            // window would page from the old historical position and splice
            // disconnected messages in ahead of the tail.
            contextNewestPosition = null,
            hasMoreNewer = false,
        )
    }

    fun setViewMode(previous: MessageWindowState, mode: MessageViewMode): MessageWindowState = when {
        previous.viewMode == mode -> previous
        mode == MessageViewMode.History -> previous.copy(viewMode = MessageViewMode.History)
        else -> enterTailMode(previous)
    }

    data class Activation(val state: MessageWindowState, val requestedLatest: Boolean)

    /**
     * Session (re-)activation (web `activateMessageWindow`): trim back to the
     * visible window, and when a usable persisted cursor exists, flag
     * `preferLatestOnActivation` — another client may have advanced the
     * session by many pages, so the next tail sync fetches the current tail
     * first and reconciles it through the reset-preservation path.
     */
    fun activate(previous: MessageWindowState): Activation {
        val trim = trimPreservingQueued(previous.messages, VISIBLE_WINDOW_SIZE, TrimMode.Append)
        val forceLatest = previous.requiresLatestReset
        val hasUsableCursor = previous.newestPosition != null && previous.epoch != null && !forceLatest
        val preferLatestOnActivation = hasUsableCursor && trim.kept.isNotEmpty()
        val requestedLatest = preferLatestOnActivation && !previous.preferLatestOnActivation
        val invalidateRunningSync = requestedLatest && previous.isSyncingTail

        fun MessageWindowState.withActivationUpdates(): MessageWindowState {
            if (!preferLatestOnActivation) return this
            val flagged = copy(preferLatestOnActivation = true)
            return if (invalidateRunningSync) {
                flagged.copy(
                    syncGeneration = flagged.syncGeneration + 1,
                    olderGeneration = flagged.olderGeneration + 1,
                )
            } else {
                flagged
            }
        }

        if (
            previous.viewMode == MessageViewMode.Tail
            && trim.kept.size == previous.messages.size
            && !forceLatest
        ) {
            val state = if (preferLatestOnActivation) previous.withActivationUpdates() else previous
            return Activation(state, requestedLatest)
        }
        val next = enterTailMode(previous)
        val state = if (preferLatestOnActivation) next.withActivationUpdates() else next
        return Activation(state, requestedLatest)
    }

    // ---------------------------------------------------------- older pages --

    sealed interface OlderPrecheck {
        data class Proceed(val before: MessagePosition) : OlderPrecheck
        data class Stop(val reason: OlderLoadOutcome.StopReason) : OlderPrecheck
    }

    fun olderLoadPrecheck(state: MessageWindowState): OlderPrecheck {
        val before = state.oldestPosition
        if (state.isSyncingTail || state.isLoadingMore) {
            return OlderPrecheck.Stop(OlderLoadOutcome.StopReason.Busy)
        }
        if (!state.hasMore) {
            return OlderPrecheck.Stop(OlderLoadOutcome.StopReason.Exhausted)
        }
        if (before == null) {
            return OlderPrecheck.Stop(OlderLoadOutcome.StopReason.Unavailable)
        }
        return OlderPrecheck.Proceed(before)
    }

    fun beginOlderLoad(previous: MessageWindowState, generation: Long): MessageWindowState =
        previous.copy(olderGeneration = generation, isLoadingMore = true, warning = null)

    /**
     * An older page answered with a different epoch: every cursor is
     * meaningless. Drop epoch + newest cursor and flag the latest reset; the
     * caller then runs a tail sync and reports `stopped/epoch-reset`.
     */
    fun applyOlderEpochMismatch(previous: MessageWindowState, generation: Long): MessageWindowState =
        if (previous.olderGeneration != generation) {
            previous
        } else {
            previous.copy(
                isLoadingMore = false,
                epoch = null,
                newestPosition = null,
                requiresLatestReset = true,
            )
        }

    /** The `onBeforeApply` veto path: invalidate this load, keep the window. */
    fun rejectOlderApply(previous: MessageWindowState): MessageWindowState = previous.copy(
        olderGeneration = previous.olderGeneration + 1,
        isLoadingMore = false,
        warning = null,
    )

    fun applyOlderResponse(
        previous: MessageWindowState,
        responseMessages: List<WindowMessage>,
        page: MessagesPage,
        historyVersion: Long,
    ): MessageWindowState {
        val merged = mergeIntoWindow(
            previous,
            responseMessages,
            mode = TrimMode.Prepend,
            regularLimit = OLDER_LOAD_WINDOW_SIZE,
        )
        return merged.copy(
            hasMore = page.hasMore,
            epoch = page.epoch,
            oldestPosition = pagePosition(page.nextBeforeAt, page.nextBeforeSeq),
            isLoadingMore = false,
            historyVersion = historyVersion,
            warning = null,
        )
    }

    fun failOlderLoad(previous: MessageWindowState, generation: Long, warning: String): MessageWindowState =
        if (previous.olderGeneration != generation) {
            previous
        } else {
            previous.copy(isLoadingMore = false, warning = warning)
        }

    fun cancelOlderLoad(previous: MessageWindowState): MessageWindowState =
        if (!previous.isLoadingMore) {
            previous
        } else {
            previous.copy(
                olderGeneration = previous.olderGeneration + 1,
                isLoadingMore = false,
                warning = null,
            )
        }

    // ---------------------------------------------------------- newer pages --

    sealed interface NewerPrecheck {
        data class Proceed(val after: MessagePosition) : NewerPrecheck
        data class Stop(val reason: OlderLoadOutcome.StopReason) : NewerPrecheck
    }

    /**
     * Web `fetchNewerMessages`'s guard ladder. The `after` cursor is
     * [MessageWindowState.contextNewestPosition] — the context window's own
     * newest row — never [MessageWindowState.newestPosition], which is the
     * session head tail sync owns. A window that already reaches the head is
     * `exhausted`; a forward cursor or epoch that is gone is `unavailable`.
     * Both directions share one page-load slot, so an older load (or a tail
     * sync) in flight is `busy`.
     */
    fun newerLoadPrecheck(state: MessageWindowState): NewerPrecheck {
        if (state.isSyncingTail || state.isLoadingMore) {
            return NewerPrecheck.Stop(OlderLoadOutcome.StopReason.Busy)
        }
        if (!state.hasMoreNewer) {
            return NewerPrecheck.Stop(OlderLoadOutcome.StopReason.Exhausted)
        }
        val after = state.contextNewestPosition
        if (after == null || state.epoch == null) {
            return NewerPrecheck.Stop(OlderLoadOutcome.StopReason.Unavailable)
        }
        return NewerPrecheck.Proceed(after)
    }

    /** Claim the shared page-load slot for a forward page (web `olderGeneration` bump + `isLoadingMore`). */
    fun beginNewerLoad(previous: MessageWindowState, generation: Long): MessageWindowState =
        previous.copy(olderGeneration = generation, isLoadingMore = true, warning = null)

    /**
     * Apply one page of the gap between a context window and the head (web
     * `fetchNewerMessages`'s apply updater). The page is merged in and trimmed
     * from the **old** end — the reader is moving forward, so the appended
     * rows are the ones that must survive.
     *
     * [preserveMessageId] is resolved by the caller at apply time (not request
     * time) and names the row the reader is anchored to. When that row would
     * be trimmed away the window is kept longer instead
     * (`trimLimit = max(HISTORY_WINDOW_SIZE, merged - anchorIndex)`): a slow
     * page must not yank the row the reader has scrolled back to out from
     * under them.
     *
     * The forward cursor advances from the page's own boundary
     * (`nextAfter`) rather than from the merged window: an SSE row appended at
     * the live head would otherwise look like the gap had been walked.
     * `hasMoreNewer` is the page's own word, and a page that says there is
     * more is never "caught up".
     */
    fun applyNewerResponse(
        previous: MessageWindowState,
        retained: List<WindowMessage>,
        page: MessagesPage,
        historyVersion: Long,
        preserveMessageId: String?,
    ): MessageWindowState {
        val merged = MessageMerge.mergeMessages(previous.messages, retained)
        val anchorIndex = if (preserveMessageId == null) {
            -1
        } else {
            merged.indexOfFirst { it.id == preserveMessageId || it.localId == preserveMessageId }
        }
        val trimLimit = if (anchorIndex >= 0) maxOf(HISTORY_WINDOW_SIZE, merged.size - anchorIndex) else HISTORY_WINDOW_SIZE
        val kept = trimPreservingQueued(merged, trimLimit, TrimMode.Append).kept
        val oldest = derivePosition(kept, PositionEnd.Oldest)
        val nextAfter = pagePosition(page.nextAfterAt, page.nextAfterSeq)
        val contextNewest = nextAfter
            ?: derivePosition(retained, PositionEnd.Newest)
            ?: previous.contextNewestPosition
        // The session can grow after the context was loaded, so trust the head
        // this response reports over the one recorded back then — but keep the
        // freshest of the two so later comparisons do not regress.
        val responseHead = pagePosition(page.snapshotHeadAt, page.snapshotHeadSeq)
        val head = maxPosition(responseHead, previous.newestPosition)
        val caughtUp = !page.hasMore
        val next = previous.withMessages(kept).copy(
            isLoadingMore = false,
            // Trimming the old end means older paging is live again even if the
            // context page had already reached the start.
            hasMore = previous.hasMore || kept.size < merged.size,
            oldestPosition = oldest ?: previous.oldestPosition,
            contextNewestPosition = contextNewest ?: previous.contextNewestPosition,
            newestPosition = head ?: previous.newestPosition,
            hasMoreNewer = !caughtUp,
            historyVersion = historyVersion,
            warning = null,
        )
        return if (caughtUp) enterTailAfterCaughtUp(next) else next
    }

    /**
     * The forward walk reached the head: the window is a tail window again.
     * The rows now run all the way to [MessageWindowState.newestPosition], so
     * the reset the context load demanded is owed by nothing — the next tail
     * sync may catch the cursor up instead of replacing the window. The
     * context footprint (`contextNewestPosition`, `hasMoreNewer`) goes with
     * it, and the rows trim the way tail mode always does.
     */
    fun enterTailAfterCaughtUp(previous: MessageWindowState): MessageWindowState {
        if (previous.viewMode == MessageViewMode.Tail &&
            !previous.hasMoreNewer &&
            previous.contextNewestPosition == null &&
            !previous.requiresLatestReset
        ) {
            return previous
        }
        val trim = trimPreservingQueued(previous.messages, VISIBLE_WINDOW_SIZE, TrimMode.Append)
        return previous.withMessages(trim.kept).copy(
            viewMode = MessageViewMode.Tail,
            hasMore = previous.hasMore || trim.dropped.isNotEmpty(),
            oldestPosition = if (trim.dropped.isNotEmpty()) {
                derivePosition(trim.kept, PositionEnd.Oldest) ?: previous.oldestPosition
            } else {
                previous.oldestPosition
            },
            contextNewestPosition = null,
            hasMoreNewer = false,
            requiresLatestReset = false,
        )
    }

    // -------------------------------------------------------- context loads --

    /**
     * The web's literal warning when a searched message no longer resolves
     * (`loadMessageContext`, message-window-store.ts): the store keeps the
     * English literal for parity; the app layer localizes it.
     */
    const val CONTEXT_TARGET_UNAVAILABLE_WARNING = "The searched message is no longer available"

    /**
     * A `200 null` context response, or one whose target row is missing from
     * the retained set (web `loadMessageContext`'s two unavailable paths).
     * The cached window may predate appends or a rewind, so force the next
     * tail sync to replace it instead of leaving a stale suffix rendered
     * behind the dismissed jump — but only when there are rows to replace.
     * [warning] is null for the bare-null response and
     * [CONTEXT_TARGET_UNAVAILABLE_WARNING] for the missing target.
     */
    fun finishContextLoadUnavailable(
        previous: MessageWindowState,
        generation: Long,
        warning: String?,
    ): MessageWindowState =
        if (previous.olderGeneration != generation) {
            previous
        } else {
            previous.copy(
                requiresLatestReset = previous.messages.isNotEmpty() || previous.requiresLatestReset,
                isLoadingMore = false,
                warning = warning,
            )
        }

    /**
     * Replace the server portion of the window with a bounded context around
     * a search hit (web `loadMessageContext`'s apply updater). [retained] is
     * the response's rows already filtered by [shouldRetainWindowMessage] and
     * verified to contain the target row.
     *
     * Merge order: local optimistic/queued rows survive, then the retained
     * context, then rows whose **identity** changed since [requestBaseline]
     * (concurrent SSE) — merged after the retained block — and the result is
     * trimmed to [OLDER_LOAD_WINDOW_SIZE] from the newest end.
     *
     * Cursor split: `oldestPosition` takes the page's `nextBefore` (older
     * paging), `newestPosition` stays on the page's snapshot head (tail sync),
     * and [contextNewestPosition] derives from the contiguous context rows
     * only — queued/optimistic rows and rows that arrived while the request
     * was in flight must not advance the forward cursor, or the history in
     * between would be stranded past it.
     */
    fun applyMessageContextResponse(
        previous: MessageWindowState,
        retained: List<WindowMessage>,
        page: MessageContextPage,
        requestBaseline: Map<String, WindowMessage>,
    ): MessageWindowState {
        val preservedLocalMessages = previous.messages.filter { it.isOptimistic || it.isQueuedForInvocation }
        val concurrentMessages = previous.messages.filter { requestBaseline[it.id] !== it }
        val merged = MessageMerge.mergeMessages(
            MessageMerge.mergeMessages(preservedLocalMessages, retained),
            concurrentMessages,
        )
        val kept = trimPreservingQueued(merged, OLDER_LOAD_WINDOW_SIZE, TrimMode.Prepend).kept
        val contiguous = retained.filter { !it.isQueuedForInvocation && !it.isOptimistic }
        val contextNewest = derivePosition(contiguous, PositionEnd.Newest)
        val snapshotHead = pagePosition(page.snapshotHeadAt, page.snapshotHeadSeq)
        return previous.withMessages(kept).copy(
            hasMore = page.hasMore,
            epoch = page.epoch,
            viewMode = MessageViewMode.History,
            oldestPosition = pagePosition(page.nextBeforeAt, page.nextBeforeSeq),
            newestPosition = snapshotHead,
            contextNewestPosition = contextNewest,
            hasMoreNewer = contextNewest != null && snapshotHead != null && contextNewest < snapshotHead,
            requiresLatestReset = true,
            isLoadingMore = false,
            historyVersion = previous.historyVersion + 1,
            warning = null,
        )
    }

    // ------------------------------------------------------------ live rows --

    /**
     * SSE `message-received` ingest (web `ingestIncomingMessages`): merge,
     * then — when an epoch is cached and no reset is pending — advance the
     * newest cursor past the incoming rows' positions, **including rows the
     * pipeline hides**, so a later tail sync does not refetch them.
     */
    fun ingestIncoming(previous: MessageWindowState, incoming: List<WindowMessage>): MessageWindowState {
        if (incoming.isEmpty()) return previous
        val merged = mergeIntoWindow(previous, incoming, advanceTailRevision = true)
        if (merged.epoch == null || merged.requiresLatestReset) {
            return merged
        }
        val incomingNewest = derivePosition(incoming, PositionEnd.Newest)
        val currentNewest = merged.newestPosition
        val newest = if (incomingNewest != null && (currentNewest == null || incomingNewest > currentNewest)) {
            incomingNewest
        } else {
            currentNewest
        }
        return merged.copy(newestPosition = newest,
            readThroughRevision = merged.readThroughRevision?.let { revision -> maxOf(revision, incoming.maxOfOrNull { it.wire.contentRevision ?: 0 } ?: 0) })
    }

    /** Optimistic append (web `appendOptimisticMessage`): never advances the newest cursor. */
    fun appendOptimistic(previous: MessageWindowState, message: WindowMessage): MessageWindowState =
        mergeIntoWindow(
            previous,
            listOf(message),
            mode = if (previous.viewMode == MessageViewMode.History) TrimMode.Prepend else TrimMode.Append,
            advanceTailRevision = true,
        )

    /**
     * A client word for its own send (web `updateMessageStatus`): the answer
     * of a POST, a watchdog failure, or a heal that learns the request
     * reached the hub after all.
     *
     * The authoritative delivery word sits on the wire row; older windows
     * also represent it as an Indeterminate status. Neither representation
     * may be replaced by a successful POST, and an invocation is terminal.
     * Failure remains the local display priority, without erasing the wire
     * verdict.
     */
    fun updateStatus(previous: MessageWindowState, localId: String, status: MessageStatus): MessageWindowState {
        if (localId.isEmpty()) return previous
        var changed = false
        val messages = previous.messages.map { message ->
            if (message.localId != localId || message.status == status) {
                message
            } else if (status != MessageStatus.Failed && (message.deliveryUnconfirmed || message.invokedAtOrNull != null)) {
                message
            } else {
                changed = true
                message.copy(status = status)
            }
        }
        return if (changed) previous.withMessages(messages) else previous
    }

    /** Mark a row's native delivery outcome as unknown without invoking it (web `markMessagesIndeterminate`). */
    fun markIndeterminate(
        previous: MessageWindowState,
        localIds: List<String>,
        onlyIf: Map<String, WindowMessage>? = null,
    ): MessageWindowState = markUnconfirmedDelivery(previous, localIds, dispatching = false, onlyIf = onlyIf)

    /**
     * Mark rows as "delivery pending" (web `markMessagesDispatching`): a live
     * dispatch is under way (SSE `messages-indeterminate {dispatching:true}`,
     * a `steered` answer, or the hub's `delivery_state = 'dispatching'`). The
     * row stays uninvoked and offers no manual retry — it is on its way, not
     * lost. Rows already invoked never flip back, and a row already in the
     * requested state is left as it is (reference-stable no-op).
     */
    fun markDispatching(
        previous: MessageWindowState,
        localIds: List<String>,
        onlyIf: Map<String, WindowMessage>? = null,
    ): MessageWindowState = markUnconfirmedDelivery(previous, localIds, dispatching = true, onlyIf = onlyIf)

    /** Try a local Steer receipt's hold on a row still awaiting ordinary delivery. */
    fun holdSteeredDelivery(previous: MessageWindowState, localId: String): MessageWindowState {
        val current = previous.messages.firstOrNull { it.localId == localId } ?: return previous
        if (!current.isQueuedForInvocation || current.deliveryUnconfirmed) return previous
        return markUnconfirmedDelivery(
            previous, listOf(localId), dispatching = true, onlyIf = mapOf(localId to current), steerReceiptHold = true,
        )
    }

    /**
     * Web `markUnconfirmedDelivery`: put the row into the `indeterminate`
     * delivery state, with [dispatching] saying whether a live dispatch is
     * still unconfirmed (`deliveryPending`). Already-invoked rows are left
     * alone — a late non-terminal snapshot never overrides a newer consume.
     *
     * [onlyIf] (null on the SSE path) carries the row instances a
     * queued-state verdict was computed against: the web's marks are
     * synchronous, so its `unchanged` check and the write are one step; here
     * each mark is a suspend update and SSE can land between the check and
     * the write, so a verdict applies only to rows that are still the very
     * instances it read. A non-terminal verdict then can never overwrite a
     * newer SSE word, however the interleaving falls.
     */
    private fun markUnconfirmedDelivery(
        previous: MessageWindowState,
        localIds: List<String>,
        dispatching: Boolean,
        onlyIf: Map<String, WindowMessage>? = null,
        steerReceiptHold: Boolean = false,
    ): MessageWindowState {
        if (localIds.isEmpty()) return previous
        val ids = localIds.toSet()
        var changed = false
        val messages = previous.messages.map { message ->
            if (message.localId == null
                || message.localId !in ids
                || message.invokedAtOrNull != null
                || (onlyIf != null && message !== onlyIf[message.localId])
                || (message.deliveryUnconfirmed && message.deliveryPending == dispatching &&
                    message.steerReceiptHold == steerReceiptHold)
            ) {
                message
            } else {
                changed = true
                message.copy(
                    status = if (message.status == MessageStatus.Failed) MessageStatus.Failed else MessageStatus.Indeterminate,
                    wire = message.wire.copy(deliveryState = "indeterminate", deliveryPending = if (dispatching) true else null),
                    steerReceiptHold = steerReceiptHold,
                )
            }
        }
        return if (changed) previous.withMessages(messages) else previous
    }

    fun markRequeued(
        previous: MessageWindowState,
        localIds: List<String>,
        onlyIf: Map<String, WindowMessage>? = null,
    ): MessageWindowState {
        if (localIds.isEmpty()) return previous
        val ids = localIds.toSet()
        var changed = false
        val messages = previous.messages.map { message ->
            if (message.localId == null
                || message.localId !in ids
                || !message.deliveryUnconfirmed
                || (onlyIf != null && message !== onlyIf[message.localId])
            ) {
                message
            } else {
                changed = true
                message.copy(
                    status = if (message.status == MessageStatus.Indeterminate) MessageStatus.Queued else message.status,
                    wire = message.wire.copy(deliveryState = null, deliveryPending = null),
                    steerReceiptHold = false,
                )
            }
        }
        return if (changed) previous.withMessages(messages) else previous
    }

    /** `message-cancelled` / optimistic DELETE removal: matches localId OR id; idempotent. */
    fun removeByLocalIdOrId(previous: MessageWindowState, localId: String): MessageWindowState {
        if (localId.isEmpty()) return previous
        val messages = previous.messages.filter { it.localId != localId && it.id != localId }
        return if (messages.size == previous.messages.size) previous else previous.withMessages(messages)
    }

    /**
     * SSE `messages-consumed` (web `markMessagesConsumed`): stamp `invokedAt`
     * and flip status to `sent` on matching rows (skip `failed`), then
     * re-sort — the row moves from its enqueue position to its invocation
     * position. Never advances the newest cursor. [steered] additionally
     * stamps the live-only marker (badge stays until the row leaves).
     */
    fun markConsumed(
        previous: MessageWindowState,
        localIds: List<String>,
        invokedAt: Long,
        steered: Boolean = false,
    ): MessageWindowState {
        if (localIds.isEmpty()) return previous
        val idSet = localIds.toSet()
        var changed = false
        val updated = previous.messages.map { message ->
            val localId = message.localId
            if (localId == null || localId !in idSet || message.status == MessageStatus.Failed) {
                return@map message
            }
            val needsStatus = message.status != MessageStatus.Sent
            val needsInvokedAt = message.wire.hasExplicitNullInvokedAt
            val needsSteered = steered && !message.steered
            val needsClearDelivery = message.deliveryUnconfirmed || message.steerReceiptHold
            if (!needsStatus && !needsInvokedAt && !needsSteered && !needsClearDelivery) return@map message
            changed = true
            var next = message
            if (needsStatus) next = next.copy(status = MessageStatus.Sent)
            if (needsInvokedAt) next = next.withInvokedAt(invokedAt)
            if (needsSteered) next = next.copy(steered = true)
            // Web `markMessagesConsumed` strips the client hold (deliveryState,
            // deliveryPending): a consume outranks every unsettled-delivery word.
            if (needsClearDelivery) next = next.copy(
                wire = next.wire.copy(deliveryState = null, deliveryPending = null),
                steerReceiptHold = false,
            )
            next
        }
        if (!changed) return previous
        return previous
            .withMessages(MessageMerge.mergeMessages(emptyList(), updated))
            .copy(tailRevision = previous.tailRevision + 1)
    }

    // -------------------------------------------------- queued reconciliation --

    /** Web `isQueuedReconcileCandidate`. */
    private fun isQueuedReconcileCandidate(message: WindowMessage): Boolean {
        if (message.localId == null || !message.isQueuedForInvocation) return false
        if (!message.isOptimistic) return true
        return message.status == MessageStatus.Queued || message.status == MessageStatus.Sent
    }

    /** Candidate localIds for the queued-state round trip, in window order. */
    fun queuedReconcileCandidateLocalIds(state: MessageWindowState): List<String> {
        val localIds = LinkedHashSet<String>()
        for (message in state.messages) {
            if (isQueuedReconcileCandidate(message)) {
                localIds.add(message.localId!!)
            }
        }
        return localIds.toList()
    }

    /**
     * Apply the queued-state verdict (web `reconcileQueuedLocalIds`): drop
     * candidates that are in neither the still-queued list nor (post
     * `markConsumed`) invoked — they were deleted server-side.
     */
    fun reconcileQueuedLocalIds(
        previous: MessageWindowState,
        candidateLocalIds: List<String>,
        queuedLocalIds: List<String>,
        onlyIf: Map<String, WindowMessage>? = null,
    ): MessageWindowState {
        if (candidateLocalIds.isEmpty()) return previous
        val candidates = candidateLocalIds.toSet()
        val queued = queuedLocalIds.toSet()
        val messages = previous.messages.filter { message ->
            val localId = message.localId
            if (localId == null || localId !in candidates) return@filter true
            // A row the verdict no longer recognizes as held is dropped — but
            // only the row the verdict read: one an SSE word replaced in the
            // meantime is the newer truth, and stays (see [markUnconfirmedDelivery]'s onlyIf).
            if (onlyIf != null && message !== onlyIf[localId]) return@filter true
            localId in queued || !isQueuedReconcileCandidate(message)
        }
        return if (messages.size == previous.messages.size) previous else previous.withMessages(messages)
    }

    // ---------------------------------------------------------- persistence --

    /**
     * A live context/history window ([applyMessageContextResponse] left its
     * forward cursor set): its rows deliberately stop short of the head
     * recorded in `newestPosition`. [PersistedMessageWindow] can carry
     * neither that forward cursor nor the reset flag, so [toPersisted]
     * degrades the persisted head for such a window — hydration then demands
     * an authoritative latest page (which also replaces the stale context
     * rows) instead of a cursor catch-up that would strand the skipped
     * interval. The rows themselves stay durable throughout: local sends,
     * queued state and removals must survive a kill mid-context.
     */
    fun isContextHistoryWindow(state: MessageWindowState): Boolean =
        state.contextNewestPosition != null

    /** Web `shouldPersistState`. */
    fun shouldPersist(state: MessageWindowState): Boolean =
        state.messages.isNotEmpty()
            || state.hasMore
            || state.epoch != null
            || state.oldestPosition != null
            || state.newestPosition != null

    /** Tail cap for persisted cold-start snapshots — paints the first screen instantly while cutting write amplification. */
    const val PERSISTED_TAIL_LIMIT = 80

    fun toPersisted(state: MessageWindowState): PersistedMessageWindow {
        val durable = state.messages.filterNot { it.id.startsWith("live-stream:") }
        val trimmed = durable.size > PERSISTED_TAIL_LIMIT
        val persistedMessages = if (trimmed) durable.takeLast(PERSISTED_TAIL_LIMIT) else durable
        val oldest = if (trimmed) {
            derivePosition(persistedMessages, PositionEnd.Oldest) ?: state.oldestPosition
        } else {
            state.oldestPosition
        }
        // A context window's rows stop short of the head it records in
        // newestPosition; persisting that head would rehydrate as an ordinary
        // tail window whose After catch-up starts past the skipped interval,
        // stranding the rows in between. Degrade the head to null so
        // hydration demands the authoritative latest page instead — while the
        // rows themselves (local sends, queued state, removals) persist.
        val newest = if (isContextHistoryWindow(state)) null else state.newestPosition
        return PersistedMessageWindow(
            messages = persistedMessages,
            hasMore = state.hasMore || trimmed,
            oldestPositionAt = oldest?.at,
            oldestPositionSeq = oldest?.seq,
            newestPositionAt = newest?.at,
            newestPositionSeq = newest?.seq,
            epoch = state.epoch,
        )
    }

    /**
     * Rebuild a state from a persisted snapshot (web `hydrateState`):
     * interrupted `sending` rows restore to `queued`/`sent`, and a snapshot
     * with rows but no usable cursor/epoch starts flagged for a latest reset.
     */
    fun hydrate(sessionId: String, persisted: PersistedMessageWindow): MessageWindowState {
        val restored = persisted.messages.map { message ->
            if (message.status != MessageStatus.Sending) {
                message
            } else {
                message.copy(
                    status = if (message.wire.hasExplicitNullInvokedAt) MessageStatus.Queued else MessageStatus.Sent,
                )
            }
        }
        val oldest = pagePosition(persisted.oldestPositionAt, persisted.oldestPositionSeq)
        val newest = pagePosition(persisted.newestPositionAt, persisted.newestPositionSeq)
        val epoch = persisted.epoch?.takeIf { it >= 0 }
        return createState(sessionId)
            .withMessages(MessageMerge.mergeMessages(emptyList(), restored))
            .copy(
                hasMore = persisted.hasMore,
                oldestPosition = oldest,
                newestPosition = newest,
                epoch = epoch,
                requiresLatestReset = persisted.messages.isNotEmpty() && (newest == null || epoch == null),
            )
    }

    // ---------------------------------------------------------------- seed --

    /**
     * Seed a fresh window from another session's (web
     * `seedMessageWindowFromSession`) — resume/reopen may hand back a
     * different session id; the old rows render instantly while
     * `requiresLatestReset` forces a fresh latest page underneath. Cursor
     * epoch and newest position are NOT carried over.
     */
    fun seededState(source: MessageWindowState, target: MessageWindowState): MessageWindowState =
        createState(target.sessionId)
            .withMessages(source.messages.map { it.copy(wire = it.wire.copy(contentRevision = null)) })
            .copy(
                hasMore = source.hasMore,
                tailRevision = source.tailRevision,
                oldestPosition = source.oldestPosition,
                requiresLatestReset = true,
                syncGeneration = target.syncGeneration + 1,
                olderGeneration = target.olderGeneration + 1,
            )
}
