package app.hapi.protocol.window

import kotlinx.serialization.Serializable

/**
 * State machine model for one session's message window — the faithful port of
 * the web reference `web/src/lib/message-window-store.ts` (its
 * `InternalState`), per `docs/api/client-contract/pagination.md`. The pure
 * transitions over this state live in [MessageWindowLogic]; the async
 * orchestration (`:core:data` `MessageWindowStore`) drives them.
 */

/** Windowing constants — normative, from the web reference. */
const val VISIBLE_WINDOW_SIZE: Int = 400
const val HISTORY_WINDOW_SIZE: Int = 600
const val OLDER_LOAD_WINDOW_SIZE: Int = 800
const val AGENT_RUN_WINDOW_SIZE: Int = 800
const val PAGE_SIZE: Int = 200
/** Request size for a genuinely cold latest page, prioritizing first paint. */
const val INITIAL_PAGE_SIZE: Int = 20

enum class MessageViewMode(val wire: String) {
    /** Following the live bottom; trims from the top. */
    Tail("tail"),

    /** Scrolled back; trims from the bottom and may force a latest reset. */
    History("history"),
}

/**
 * Compound paging position `(at, seq)` where `at = invokedAt ?? createdAt` —
 * both halves always travel together (`pagination.md` "Position key").
 */
data class MessagePosition(val at: Long, val seq: Long) : Comparable<MessagePosition> {
    override fun compareTo(other: MessagePosition): Int =
        if (at != other.at) at.compareTo(other.at) else seq.compareTo(other.seq)
}

/** Outcome of one older-page load (`fetchOlderMessages` in the web). */
sealed interface OlderLoadOutcome {
    data class Applied(
        val historyVersion: Long,
        val hasMore: Boolean,
        val addedRenderableCount: Int,
    ) : OlderLoadOutcome

    data class Stopped(val reason: StopReason) : OlderLoadOutcome

    data class Failed(val error: Throwable) : OlderLoadOutcome

    enum class StopReason(val wire: String) {
        Unavailable("unavailable"),
        Busy("busy"),
        Invalidated("invalidated"),
        EpochReset("epoch-reset"),
        Exhausted("exhausted"),
        CursorDidNotAdvance("cursor-did-not-advance"),
    }
}

/**
 * Outcome of one forward page load — the gap between a context window's own
 * newest row and the live head (`fetchNewerMessages` in the web). [Loaded]
 * means there is still history left to walk; [CaughtUp] means this page
 * reached the head, and the window is a tail window again.
 */
sealed interface NewerLoadOutcome {
    data class Loaded(
        val historyVersion: Long,
        val addedRenderableCount: Int,
    ) : NewerLoadOutcome

    data class CaughtUp(
        val historyVersion: Long,
        val addedRenderableCount: Int,
    ) : NewerLoadOutcome

    /** Shares [OlderLoadOutcome]'s stop vocabulary — one page-load slot serves both directions. */
    data class Stopped(val reason: OlderLoadOutcome.StopReason) : NewerLoadOutcome

    data class Failed(val error: Throwable) : NewerLoadOutcome
}

/**
 * Outcome of one bounded context load (`loadMessageContext` in the web,
 * which there collapses everything into `boolean`). The window's rows are
 * only ever replaced on [Loaded]; every other variant leaves them untouched.
 */
sealed interface MessageContextLoadResult {
    /**
     * The context window replaced the server rows. [historyVersion] is the
     * bumped anchor handle, like [OlderLoadOutcome.Applied]'s — the reader
     * uses it to anchor the scroll to the target row on the new list.
     */
    data class Loaded(val historyVersion: Long) : MessageContextLoadResult

    /** A tail sync or page load still holds the window; retry once it settles. */
    data object Busy : MessageContextLoadResult

    /**
     * The hub answered `200 null`, or the target row is missing from the
     * retained response. The window is flagged `requiresLatestReset` (rows
     * present); only the missing-target path additionally surfaces the
     * warning.
     */
    data object Unavailable : MessageContextLoadResult

    /** A newer generation invalidated this request before it could apply. */
    data object Stale : MessageContextLoadResult

    /** The request failed; the rows are kept and the warning is surfaced. */
    data class Failed(val error: Throwable) : MessageContextLoadResult
}

/**
 * The full window state. Field-for-field port of the web `InternalState`
 * (public `MessageWindowState` + internal cursor/generation fields), with the
 * two `(at, seq)` half-pairs folded into nullable [MessagePosition]s — the web
 * only ever reads/writes them pairwise (`readPosition`).
 */
data class MessageWindowState(
    val sessionId: String,
    val readThroughRevision: Long? = null,
    /** Window rows in position order (queued rows re-merged after each trim). */
    val messages: List<WindowMessage> = emptyList(),
    /** Older history exists (server flag, or rows were trimmed away). */
    val hasMore: Boolean = false,
    /** min/max `seq` over [messages] — derived, kept for UI parity. */
    val oldestSeq: Long? = null,
    val newestSeq: Long? = null,
    /** Cached server epoch; null until the first page (or after invalidation). */
    val epoch: Long? = null,
    val isSyncingTail: Boolean = false,
    val isLoadingMore: Boolean = false,
    val warning: String? = null,
    /**
     * The last tail sync failed (web `loadFailed`). [warning] alone cannot say
     * it: a retry clears the warning the moment it starts, and the reader
     * must keep the failure notice while its next attempt is out — the
     * skeleton is the first page's alone. Set by [MessageWindowLogic.finishTailSync]
     * from the warning it settles with, and left untouched by
     * [MessageWindowLogic.beginTailSync], so a sync in flight still knows the
     * load it is retrying had failed.
     */
    val loadFailed: Boolean = false,
    val viewMode: MessageViewMode = MessageViewMode.Tail,
    /** Local presentation policy, never persisted or sent to the hub. */
    val historyRetentionLimit: Int = HISTORY_WINDOW_SIZE,
    /** Bumped whenever the [messages] list instance changes. */
    val messagesVersion: Long = 0,
    /** Bumped per applied older page (scroll-anchoring handle). */
    val historyVersion: Long = 0,
    /** Bumped on tail-side content changes (auto-scroll handle). */
    val tailRevision: Long = 0,
    /** Next `before` request position (web `oldestPositionAt/Seq`). */
    val oldestPosition: MessagePosition? = null,
    /** Next `after` request position (web `newestPositionAt/Seq`). */
    val newestPosition: MessagePosition? = null,
    /**
     * Newest row actually loaded by a context jump
     * (`MessageWindowStore.loadMessageContext`). [newestPosition] keeps the
     * authoritative session head so tail sync stays correct; this is the
     * forward-paging cursor for the gap between the two. Transient and
     * run-scoped — never persisted ([PersistedMessageWindow] deliberately
     * omits it, so a re-hydrated window re-derives it on the next jump).
     */
    val contextNewestPosition: MessagePosition? = null,
    /**
     * A context window stopped short of the head: newer messages exist
     * between the loaded window ([contextNewestPosition]) and the live head
     * ([newestPosition]), so the reader can page forward across the gap
     * instead of only backward. Transient — never persisted.
     */
    val hasMoreNewer: Boolean = false,
    /** Cursors are unusable — the next tail sync must fetch a fresh latest page. */
    val requiresLatestReset: Boolean = false,
    /** Re-activation with persisted state: fetch the current tail first. */
    val preferLatestOnActivation: Boolean = false,
    /** Gap-recovery pending: the next tail sync must catch up the missed
     *  interval with a cursor sync and then reconcile an authoritative latest
     *  page as an upsert (web `pendingGapRecovery`). Run-scoped — never
     *  persisted. */
    val pendingGapRecovery: Boolean = false,
    /** Invalidates in-flight tail syncs (compare-and-ignore). */
    val syncGeneration: Long = 0,
    /** Invalidates in-flight older-page loads. */
    val olderGeneration: Long = 0,
)

/**
 * Snapshot shape persisted per session (web `PersistedMessageWindowState`,
 * storage key `hapi:message-window:v2:`): messages + cursors + epoch only —
 * transient flags and counters never survive a restart.
 */
@Serializable
data class PersistedMessageWindow(
    val messages: List<WindowMessage> = emptyList(),
    val hasMore: Boolean = false,
    val oldestPositionAt: Long? = null,
    val oldestPositionSeq: Long? = null,
    val newestPositionAt: Long? = null,
    val newestPositionSeq: Long? = null,
    val epoch: Long? = null,
)
