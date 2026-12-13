package app.hapi.companion.feature.chat

import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.VisibleChatBlock

/** The message the thread shows on its way to the agent, after the thread's own messages (web `PendingUserMessage`). */
internal data class ThreadWaitingRow(
    val row: QueuedRowUi,
    /** The bubble a delivered prompt gets, so its text, directives and attachments draw alike. */
    val block: UserTextBlock,
    /** What its line under the text says is becoming of it. */
    val phase: SendPhase,
    /**
     * It was not waiting when the conversation opened, and was not drawn here before: it has just
     * arrived, and rises into the thread (web `arrived`). What was already waiting, or was drawn
     * here before — a row the window drops for a tick and puts back — does not.
     */
    val arrived: Boolean,
) {
    val id: String get() = row.id
    /** The optimistic row and the hub echo are the same bubble. */
    val key: String get() = row.waitingKey
    val presentationKey: String get() = block.transcriptKey
}

/** Where the messages waiting for the agent are drawn (web `WaitingPlacement`). */
internal data class WaitingModel(
    /** In the thread, after the thread's own messages; null while the agent is working, unless a message it already showed is still waiting. */
    val inThread: ThreadWaitingRow?,
    /** In the pending panel, waiting ones first, then the scheduled. */
    val inPanel: List<QueuedRowUi>,
    /** Window revision in which a previously displayed prompt was taken or failed. */
    val threadSettlements: Map<String, Long> = emptyMap(),
) {
    /** The in-thread row's clock opens its real actions here, not on the bubble. */
    fun panelRows(open: Boolean): List<QueuedRowUi> =
        if (open && inThread != null) listOf(inThread.row) + inPanel else inPanel
}

// Keep the logical prompt's key through optimistic id → server id and through
// waiting → transcript. The raw id is still used by API and message actions.
internal val VisibleChatBlock.transcriptKey: String
    get() = (this as? UserTextBlock)?.localId?.takeIf { it.isNotBlank() }?.let { "user-local:$it" } ?: stableId

/**
 * Waiting derives from the immediate window; the expensive transcript projection
 * is sampled. Once taken, keep the previously shown bubble until that same
 * window revision is being rendered. Neither wait for cancelled rows nor
 * duplicate a prompt when the transcript catches up before the waiting flow.
 */
internal class ThreadWaitingHandoff {
    private var displayed: ThreadWaitingRow? = null

    fun select(waiting: WaitingModel, renderedVersion: Long, renderedKeys: Set<String>): ThreadWaitingRow? {
        val previous = displayed
        if (previous != null && (waiting.threadSettlements[previous.key] ?: 0L) > renderedVersion &&
            previous.presentationKey !in renderedKeys
        ) return previous
        return waiting.inThread?.takeUnless { it.presentationKey in renderedKeys }
    }

    fun commit(row: ThreadWaitingRow?) { displayed = row }
}

/** Web `waitingRowKey`: what a row is known by wherever it is drawn. */
internal val QueuedRowUi.waitingKey: String get() = localId ?: id

/**
 * Which waiting message the thread shows (web `placeWaitingMessages`,
 * `lib/pending-messages.ts`, and the memory `PendingUserMessages` keeps).
 *
 * The thread shows a sent message at once only when the agent is free to take
 * it: that is what makes it the last thing said, on its way into the agent's
 * next answer. While the agent is working, a message sent now is not going
 * anywhere until the turn ends, so it is not drawn in the thread — a long one
 * standing there covers the answer being written. It waits in the pending
 * panel with the others, and rises into the thread if the agent turns free
 * before taking it.
 *
 * There is never more than one in the thread: the first in line while the
 * agent is free. A message already there stays until the agent takes it,
 * whatever the agent does in the meantime: the hub reports a session as
 * thinking from the moment a prompt is queued on it, so without this every
 * message would drop out of the thread the instant its request reached the
 * hub.
 *
 * Each session remembers the rows it has drawn, so the thread and the panel,
 * which read the same list separately, always agree on where a row is. The
 * memory lives in this object — with a new one nothing is remembered, and a
 * row still waiting while the agent works is the panel's.
 */
internal class WaitingPlacement {
    /** Keys drawn in the thread and not known to be settled, oldest first; it only keeps the last [DRAWN_KEEP] from growing for ever. */
    private val risen = LinkedHashSet<String>()
    /** The key of the row the thread shows now, for as long as that row waits. */
    private var occupant: String? = null
    /** Whether a row has been placed here before, and which keys were drawn: what decides whether a row has just arrived. */
    private var drawnKey: String? = null
    private var drawnOnce = false
    private var committed = false
    private val drawn = LinkedHashSet<String>()
    var threadSettlements: Map<String, Long> = emptyMap()
        private set

    /**
     * Places the waiting rows. [settled] are the keys of rows the window holds
     * that are not waiting any more (taken, or failed): they are forgotten, as
     * one that was shown and as the one shown.
     *
     * @return the row the thread shows, with whether it has just arrived; null when the thread shows none.
     */
    fun place(
        waiting: List<QueuedRowUi>,
        agentBusy: Boolean,
        settled: Set<String> = emptySet(),
        messagesVersion: Long = 0L,
    ): Pair<QueuedRowUi, Boolean>? {
        occupant?.takeIf { it in settled }?.let { justSettled ->
            threadSettlements = (threadSettlements + (justSettled to messagesVersion))
                .entries.toList().takeLast(DRAWN_KEEP).associate { it.key to it.value }
        }
        // If a failed prompt is retried, its original settlement no longer
        // describes the row now in the queue.
        if (threadSettlements.isNotEmpty()) {
            val reopened = waiting.mapNotNullTo(HashSet()) { it.waitingKey.takeIf(threadSettlements::containsKey) }
            if (reopened.isNotEmpty()) threadSettlements = threadSettlements - reopened
        }
        if (settled.isNotEmpty()) forget(settled)

        // The row shown, if it still waits: once it does not, its time in the thread is over.
        var shown = occupant?.let { key -> waiting.firstOrNull { it.waitingKey == key } }
        if (shown == null) occupant = null
        if (shown == null) {
            // The place is free: a row shown before claims it, the first in order if there are
            // several; otherwise the first waiting message, and only while the agent can take it.
            shown = waiting.firstOrNull { it.waitingKey in risen }
                ?: if (agentBusy) null else waiting.firstOrNull()
            if (shown == null) {
                noteDrawn(null)
                return null
            }
        }
        val key = shown.waitingKey
        occupant = key
        rememberRisen(key)
        return shown to noteDrawn(key)
    }

    private fun forget(settled: Set<String>) {
        risen.removeAll(settled)
        val shown = occupant
        if (shown != null && shown !in risen) occupant = null
    }

    private fun rememberRisen(key: String) {
        risen.remove(key)
        risen.add(key)
        while (risen.size > DRAWN_KEEP) risen.remove(risen.first())
    }

    /**
     * What the web's effect does once the row is drawn: the first placement
     * commits — with a row or without — and the key of what is shown is kept.
     * [place] runs again for every change in the conversation, so this only
     * counts when the shown row changes.
     *
     * @return whether the row shown has just arrived: so for a row that was not
     * waiting when the conversation opened, and was not drawn here before.
     */
    private fun noteDrawn(key: String?): Boolean {
        val arrived = key != null && committed && key !in drawn
        if (!drawnOnce || key != drawnKey) {
            drawnOnce = true
            drawnKey = key
            committed = true
            if (key != null) {
                drawn.remove(key)
                drawn.add(key)
                while (drawn.size > DRAWN_KEEP) drawn.remove(drawn.first())
            }
        }
        return arrived
    }

    private companion object {
        /** Web `DRAWN_KEEP` and `RISEN_KEEP`. */
        const val DRAWN_KEEP = 32
    }
}

/**
 * How long a row may sit in the queue with the agent free before it counts as
 * parked (web `PARKED_AFTER_MS`). A turn that ends normally has the agent
 * take the next row at once; one that was stopped leaves it there.
 */
internal const val PARKED_AFTER_MS = 1_500L

/**
 * Whether the agent's apparent idleness can be trusted to judge waiting rows
 * as parked (web `useWaitingPlacement`'s `judgeTheAgent`):
 * - while [agentBusy] is true, stamps are always cleared;
 * - an offline session ([sessionOffline]) needs no SSE stream to know nothing
 *   is taking messages;
 * - a session whose last stop left rows waiting ([stopped]) is parked at once;
 * - otherwise an SSE stream must be [sseConnected] so a REST snapshot arriving
 *   ahead of SSE on reconnect never falsely parks an in-flight message.
 */
internal fun shouldJudgeParked(
    agentBusy: Boolean,
    sessionOffline: Boolean,
    stopped: Boolean,
    sseConnected: Boolean,
): Boolean = agentBusy || sessionOffline || stopped || sseConnected

/**
 * Which of the session's waiting rows are parked (web `lib/parked-messages.ts`):
 * the agent is free and has not taken them — a stop, or a session that is
 * not there — so they are not on their way, and go out only when they are sent.
 *
 * With the agent working nothing is parked: a row waits for the turn, and
 * goes when the turn ends. With the agent free, each row starts its wait the
 * first time it is seen so; it is parked once its wait is up. A session whose
 * last stop left rows waiting parks them at once ([noteStopped]).
 */
internal class ParkedTracker(
    private val now: () -> Long,
    private val parkedAfterMs: Long = PARKED_AFTER_MS,
) {
    /** For each row that can be parked, when it was first seen with the agent free: a number, later is higher. */
    private val stamped = LinkedHashMap<String, Long>()
    /** When that was, by the wall clock: the time its wait is up. */
    private val stampedAt = HashMap<String, Long>()
    private var stamp = 0L
    /** Rows stamped this early or earlier are parked. */
    private var due = 0L
    private var stopped = false

    /**
     * Judges the session's waiting rows against the agent as it is now. Call
     * it once the rows are placed, whenever they or the agent change.
     *
     * @param waiting the rows that can be parked, in the order the agent would take them, each
     * with its key ([waitingKey]); a row still on this device, one whose delivery could not be
     * made out, or a failed one is not among them (web `canBeParked`).
     */
    fun judge(waiting: List<String>, agentBusy: Boolean, judgeAllowed: Boolean = true) {
        if (!judgeAllowed) return
        if (agentBusy) {
            stamped.clear()
            stampedAt.clear()
            stamp = 0
            due = 0
            return
        }
        val keys = waiting.toHashSet()
        stamped.keys.retainAll(keys)
        stampedAt.keys.retainAll(keys)
        val time = now()
        for (key in waiting) {
            if (stamped.containsKey(key)) continue
            stamped[key] = ++stamp
            stampedAt[key] = time
        }
    }

    /** Say whether the session's last stop left rows waiting: from then on they are parked at once (web `noteStopped`). */
    fun noteStopped(value: Boolean) {
        stopped = value
    }

    /** When the oldest row whose wait is not up matures, by the wall clock; null when none is waiting its time. */
    fun nextDueAt(judgeAllowed: Boolean = true): Long? {
        if (stopped || !judgeAllowed) return null
        var first: Long? = null
        for ((key, at) in stampedAt) {
            val order = stamped[key] ?: continue
            if (order <= due) continue
            val dueAt = at + parkedAfterMs
            if (first == null || dueAt < first) first = dueAt
        }
        return first
    }

    /** Take as up every wait whose time has come by the wall clock. */
    fun markDue() {
        val time = now()
        var next = due
        for ((key, order) in stamped) {
            val at = stampedAt[key] ?: continue
            if (order > next && at + parkedAfterMs <= time) next = maxOf(next, order)
        }
        due = next
    }

    fun isParked(key: String, canBeParked: Boolean): Boolean {
        if (!canBeParked) return false
        if (stopped) return true
        return (stamped[key] ?: Long.MAX_VALUE) <= due
    }
}
