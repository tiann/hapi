package app.hapi.companion.feature.chat

import android.content.Context
import app.hapi.companion.R
import app.hapi.data.api.ApiError
import app.hapi.protocol.chat.ChatBlock
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.VisibleChatBlock
import app.hapi.protocol.wire.ForceStopOutcome
import app.hapi.protocol.wire.ForceStopResponse
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * How long the agent is given after Stop before the session is made to stop
 * (web `STOP_FORCE_AFTER_MS`). A turn that is going to stop on an abort has
 * stopped well within this.
 */
internal const val STOP_FORCE_AFTER_MS = 5_000L

/**
 * Past this a stop the hub has not answered is reported as failed (web
 * `FORCE_STOP_DEADLINE_MS`): the hub ends a process within about half a minute.
 */
internal const val FORCE_STOP_DEADLINE_MS = 35_000L

/**
 * Bounded auto-resend schedule for a stop whose requests were swallowed by a
 * line drop / RST (web `STOP_RESEND_DELAYS_MS`): each wait longer than the
 * one before; past them the stop stays as one the user can retry manually.
 */
internal val STOP_RESEND_DELAYS_MS: LongArray = longArrayOf(3_000L, 6_000L, 12_000L, 30_000L)

/**
 * Brief breath after SSE reconnect before auto-resending an owed abort (web
 * `STOP_RESEND_AFTER_STREAM_MS`), giving replayed events a moment to report
 * that the session already stopped.
 */
internal const val STOP_RESEND_AFTER_STREAM_MS = 500L

/**
 * Whether a stop failure happened on the line (RST, socket disconnect, timeout,
 * or proxy 502/503/504 without a hub business code) rather than an explicit
 * hub refusal (web `theLineFailed`).
 */
internal fun stopLineFailed(error: Throwable?): Boolean {
    if (error == null || error is IOException) return true
    return error is ApiError && error.code == null &&
        (error.status == 502 || error.status == 503 || error.status == 504)
}

/**
 * - [STOPPING]: the abort is out; the agent has not stopped yet.
 * - [FORCING]: the hub is ending the session's process.
 * - [STOPPED]: the agent stopped.
 * - [FORCED]: the hub ended the process; the session is offline until its next message.
 * - [DETACHED]: the hub could only mark the session stopped here.
 * - [FAILED]: the hub could not be made to stop the session.
 */
internal enum class StopPhase { STOPPING, FORCING, STOPPED, FORCED, DETACHED, FAILED }

/** How the hub's word for a forced stop is shown (web `PHASE_OF_OUTCOME`). */
internal val PHASE_OF_OUTCOME: Map<ForceStopOutcome, StopPhase> = mapOf(
    ForceStopOutcome.ALREADY_IDLE to StopPhase.STOPPED,
    ForceStopOutcome.ABORTED to StopPhase.STOPPED,
    ForceStopOutcome.KILLED to StopPhase.FORCED,
    ForceStopOutcome.DETACHED to StopPhase.DETACHED,
)

/** Whether a stop is under way: the button is spinning and does nothing. */
internal fun stopIsUnderWay(phase: StopPhase?): Boolean = phase == StopPhase.STOPPING || phase == StopPhase.FORCING

/**
 * Whether the last stop of the session is over and left it as it is. What is
 * in the queue then is not on its way: the agent is free and did not take it.
 */
internal fun stopLeftRowsWaiting(phase: StopPhase?): Boolean =
    phase == StopPhase.STOPPED || phase == StopPhase.FORCED || phase == StopPhase.DETACHED

/**
 * Web `hasAbortableAgentRun`: a child agent (a `CodexAgent` tool call) is
 * running or pending, in the blocks or in a tool call's children.
 */
internal fun hasAbortableAgentRun(blocks: List<VisibleChatBlock>): Boolean = blocks.any { block ->
    block is ToolCallBlock && (
        (block.tool.name == "CodexAgent" && (block.tool.state == "running" || block.tool.state == "pending")) ||
            hasAbortableAgentRun(block.children)
        )
}

/**
 * Where a stop of the session stands, and what its notice is to say.
 *
 * [phase] is null until a stop is asked for, and once the agent works again
 * after a stop that left rows waiting.
 */
internal data class StopProgress(
    val phase: StopPhase? = null,
    /** Scheduled tasks paused because their prompt was waiting. */
    val pausedTasks: Int = 0,
    /**
     * A stop that could only be marked on the hub's side (`DETACHED`) is over
     * for the rows: the turn it was about is back. Its notice stays its time.
     */
    val over: Boolean = false,
    /** The notice was closed — its time up, or a touch on it: it stays closed for the rest of that stop. */
    val dismissed: Boolean = false,
    /**
     * The stop failed because the line dropped its requests (RST / network error
     * / timeout / codeless proxy 502–504): an automatic `abort` resend is owed
     * once the line or SSE stream recovers, unless the session stops or the user
     * dismisses the notice.
     */
    val owed: Boolean = false,
) {
    /** A stop is under way. */
    val busy: Boolean get() = stopIsUnderWay(phase)

    /** The last stop left rows in the queue: they are parked at once. */
    val parkedAtOnce: Boolean get() = stopLeftRowsWaiting(phase) && !over

    /**
     * The notice that is up, given how many rows are parked. None while no
     * stop is on, or once it was closed — unless the stop failed, which is
     * said even then.
     */
    fun notice(parkedCount: Int): StopNoticeFacts? {
        val phase = phase ?: return null
        if (dismissed && phase != StopPhase.FAILED) return null
        return StopNoticeFacts(phase, parkedCount, pausedTasks, owed)
    }
}

/** What a notice of a stop is said about (web `StopNoticeFacts`). */
internal data class StopNoticeFacts(
    val phase: StopPhase,
    /** Messages parked in the queue: sent, and the agent has not taken them. */
    val parkedCount: Int,
    /** Scheduled tasks paused because their prompt was waiting. */
    val pausedTasks: Int,
    /** True while an automatic abort resend is owed after a line failure. */
    val owed: Boolean = false,
)

/** What the user can do from the notice (web `StopNoticeActions`). */
internal data class StopNoticeActions(
    /** Ends the session's process now, without waiting. */
    val force: () -> Unit,
    /** Asks for the stop again. */
    val retry: () -> Unit,
    /** Sends what is parked. */
    val send: () -> Unit,
)

/** A word to press on the notice. */
internal class StopNoticeAction(val label: String, val onClick: () -> Unit)

/** The notice as it is drawn (web `StopNoticeView`). */
internal class StopNoticeView(
    val title: String,
    val body: String,
    val action: StopNoticeAction? = null,
    /** How long it stays up; null until the user closes it or it is done for. */
    val durationMs: Long?,
)

/** How long a notice that asks nothing of the user stays up (web `LINGER_MS`). */
private val LINGER_MS: Map<StopPhase, Long> = mapOf(
    StopPhase.STOPPED to 2_000L,
    StopPhase.FORCED to 8_000L,
    StopPhase.DETACHED to 8_000L,
)

/**
 * How long the notice of these facts stays up: null while the stop is under
 * way or could not be made, and once it counts parked rows — that is the one
 * thing left to decide, so it stays until they are sent or it is closed.
 */
internal fun stopNoticeLingerMs(facts: StopNoticeFacts): Long? {
    if (facts.phase !in LINGER_MS) return null
    return if (facts.parkedCount > 0) null else LINGER_MS.getValue(facts.phase)
}

/**
 * The notice of a stop at each stage of it (web `stopNoticeFor`).
 *
 * While the stop is under way it says so and stays: the user asked for
 * something and is to see it being seen to, with the way to make it final at
 * hand. Once the session has stopped it says that, and if messages are parked
 * in the queue it says how many and offers to send them.
 */
internal fun stopNoticeFor(facts: StopNoticeFacts, actions: StopNoticeActions, context: Context): StopNoticeView {
    /** The same view, with what is parked said after its body and "Send" to press; it then stays. */
    fun withParked(view: StopNoticeView): StopNoticeView =
        if (facts.parkedCount > 0) {
            StopNoticeView(
                title = view.title,
                body = listOf(view.body, context.getString(R.string.stop_notice_stopped_parked, facts.parkedCount))
                    .filter { it.isNotEmpty() }.joinToString(" "),
                action = StopNoticeAction(context.getString(R.string.stop_notice_send), actions.send),
                durationMs = null,
            )
        } else {
            view
        }

    return when (val phase = facts.phase) {
        StopPhase.STOPPING -> StopNoticeView(
            title = context.getString(R.string.stop_notice_stopping),
            body = context.getString(R.string.stop_notice_stopping_body),
            action = StopNoticeAction(context.getString(R.string.stop_notice_force), actions.force),
            durationMs = null,
        )
        StopPhase.FORCING -> StopNoticeView(
            title = context.getString(R.string.stop_notice_forcing),
            body = "",
            durationMs = null,
        )
        StopPhase.STOPPED -> withParked(StopNoticeView(context.getString(R.string.stop_notice_stopped), "", durationMs = LINGER_MS.getValue(phase)))
        StopPhase.FORCED -> {
            val paused = if (facts.pausedTasks > 0) context.getString(R.string.stop_notice_forced_tasks, facts.pausedTasks) else ""
            withParked(
                StopNoticeView(
                    title = context.getString(R.string.stop_notice_forced),
                    body = listOf(context.getString(R.string.stop_notice_forced_body), paused).filter { it.isNotEmpty() }.joinToString(" "),
                    durationMs = LINGER_MS.getValue(phase),
                ),
            )
        }
        StopPhase.DETACHED -> withParked(
            StopNoticeView(
                title = context.getString(R.string.stop_notice_detached),
                body = context.getString(R.string.stop_notice_detached_body),
                durationMs = LINGER_MS.getValue(phase),
            ),
        )
        StopPhase.FAILED -> StopNoticeView(
            title = context.getString(R.string.stop_notice_failed),
            body = if (facts.owed) context.getString(R.string.stop_notice_failed_line_body) else "",
            action = StopNoticeAction(context.getString(R.string.stop_notice_retry), actions.retry),
            durationMs = null,
        )
    }
}

/**
 * Stop the session, and keep what is becoming of it (web `useStopSession`).
 *
 * A stop is asked for with [stop]: the notice is up at once, before anything
 * is asked of the hub. What it says follows the hub — a session is stopped
 * when the hub reports its turn as over ([running]), whatever became of the
 * abort request. An abort that could not reach the agent (its CLI socket is
 * gone, or it did not answer) has the hub end the process at once. So does an
 * agent still running five seconds on, or the user pressing "force".
 *
 * Everything runs on [scope]'s dispatcher, one thread: [stop] and [force] are
 * called from it too (the UI thread).
 */
internal class StopFlow(
    private val scope: CoroutineScope,
    private val sessionId: String,
    /** `POST /abort`; throws what the hub or the network said of it. */
    private val abort: suspend (sessionId: String) -> Unit,
    /** `POST /force-stop`; throws when it could not be made. */
    private val forceStop: suspend (sessionId: String, kill: Boolean) -> ForceStopResponse,
    /** The session can be picked up again once its process is ended, so the process may be ended. Read when due. */
    private val canKill: () -> Boolean,
    /** The hub took the abort: what it holds for the session is read again. */
    private val onAborted: () -> Unit,
) {
    private val mutable = MutableStateFlow(StopProgress())

    /** Where the stop stands. */
    val progress: StateFlow<StopProgress> = mutable.asStateFlow()

    /** The turn the Stop button is for is still on: the hub's word, as the view model last heard it. */
    val running = MutableStateFlow(false)

    private var attempt = 0
    private var forcing = false
    private var resending = false
    private var resends = 0
    private var wasRunning = running.value
    private var forceTimer: Job? = null
    private var resendTimer: Job? = null

    init {
        // What the hub says of the session is what the notice goes by.
        scope.launch {
            running.collect { runningEffect() }
        }
    }

    /** Starts a stop: the notice is up at once. Does nothing while one is under way. */
    fun stop() {
        if (mutable.value.busy) return
        val asked = ++attempt
        forcing = false
        resending = false
        resends = 0
        clearResendTimer()
        // A new stop is a new notice, though the last one was closed.
        mutable.value = mutable.value.copy(dismissed = false)
        publish(StopPhase.STOPPING)
        armForceTimer(asked)
        scope.launch {
            try {
                abort(sessionId)
                if (asked == attempt) onAborted()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                if (asked != attempt || mutable.value.phase != StopPhase.STOPPING) return@launch
                if (error is ApiError && error.code == "session_inactive") {
                    // The hub already calls the session inactive.
                    publish(StopPhase.STOPPED)
                } else {
                    // Nothing took the abort (no CLI socket in the session, or one that did not
                    // answer): ending the process is not to wait the five seconds for.
                    beginForce(asked)
                }
            }
        }
    }

    /** Ends the process now: from the notice while the agent is still running, or again after the hub could not. */
    fun force() {
        val phase = mutable.value.phase
        if (phase == null || phase == StopPhase.FORCING) return
        beginForce(attempt)
    }

    /** Closes the notice. The stop itself goes on, but any owed automatic resend stops. */
    fun dismiss() {
        clearResendTimer()
        mutable.value = mutable.value.copy(dismissed = true, owed = false)
    }

    /**
     * Called when SSE reconnects ([afterStream] = true, waiting [STOP_RESEND_AFTER_STREAM_MS]
     * for replayed events to settle) or network connectivity returns ([afterStream] = false).
     * If a previous stop failed on the line and is still owed, quietly re-sends `abort`.
     */
    fun onConnectionRecovered(afterStream: Boolean = true) {
        val current = mutable.value
        if (!current.owed || current.phase != StopPhase.FAILED || current.dismissed) return
        clearResendTimer()
        resendTimer = scope.launch {
            if (afterStream) delay(STOP_RESEND_AFTER_STREAM_MS)
            askAgain()
        }
    }

    private fun armForceTimer(asked: Int) {
        // Five seconds in, an agent still running is made to stop.
        forceTimer?.cancel()
        forceTimer = scope.launch {
            delay(STOP_FORCE_AFTER_MS)
            if (asked == attempt && mutable.value.phase == StopPhase.STOPPING) beginForce(asked)
        }
    }

    private fun clearResendTimer() {
        resendTimer?.cancel()
        resendTimer = null
    }

    /**
     * Quietly re-sends `abort` for an owed stop: the failed notice stays until
     * the hub answers. If the hub accepts it, the stop moves back to STOPPING
     * with a fresh 5 s escalation timer. If the line fails again, schedules the
     * next bounded backoff wait.
     */
    private fun askAgain() {
        clearResendTimer()
        val current = mutable.value
        if (!current.owed || current.phase != StopPhase.FAILED || current.dismissed || resending || !running.value) return
        val asked = attempt
        resending = true
        scope.launch {
            try {
                abort(sessionId)
                resending = false
                if (asked != attempt || mutable.value.phase != StopPhase.FAILED) return@launch
                publish(StopPhase.STOPPING)
                armForceTimer(asked)
                onAborted()
            } catch (cancellation: CancellationException) {
                resending = false
                throw cancellation
            } catch (error: Exception) {
                resending = false
                if (asked != attempt || mutable.value.phase != StopPhase.FAILED) return@launch
                if (stopLineFailed(error)) {
                    scheduleResendLater()
                } else if (error is ApiError && error.code == "session_inactive") {
                    publish(StopPhase.STOPPED)
                } else {
                    beginForce(asked)
                }
            }
        }
    }

    private fun scheduleResendLater() {
        clearResendTimer()
        val current = mutable.value
        if (!current.owed || current.dismissed || !running.value) return
        if (resends >= STOP_RESEND_DELAYS_MS.size) return
        val waitMs = STOP_RESEND_DELAYS_MS[resends++]
        resendTimer = scope.launch {
            delay(waitMs)
            askAgain()
        }
    }

    /** Have the hub end the session's process. The request's answer ends the stop, one way or the other. */
    private fun beginForce(asked: Int) {
        if (asked != attempt || forcing) return
        forcing = true
        clearResendTimer()
        publish(StopPhase.FORCING)
        scope.launch {
            // No answer in time is a failed stop: the request is left to end on its own.
            var failure: Exception? = null
            val result = try {
                withTimeoutOrNull(FORCE_STOP_DEADLINE_MS) { forceStop(sessionId, canKill()) }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                failure = error
                null
            }
            if (asked != attempt) return@launch
            forcing = false
            if (result != null) {
                publish(PHASE_OF_OUTCOME.getValue(result.outcome), result.pausedTasks, failedOnTheLine = false)
            } else {
                val lineFailed = stopLineFailed(failure)
                publish(StopPhase.FAILED, failedOnTheLine = lineFailed)
                if (mutable.value.owed) scheduleResendLater()
            }
        }
    }

    private fun publish(next: StopPhase?, pausedTasksNow: Int = 0, failedOnTheLine: Boolean = false) {
        // Only a failed stop caused by a line drop can be owed; anything else clears owed & timers.
        val nextOwed = next == StopPhase.FAILED && failedOnTheLine && !mutable.value.dismissed
        if (!nextOwed) clearResendTimer()
        if (next != StopPhase.STOPPING) {
            forceTimer?.cancel()
            forceTimer = null
        }
        mutable.value = StopProgress(
            phase = next,
            pausedTasks = pausedTasksNow,
            dismissed = mutable.value.dismissed,
            owed = nextOwed,
        )
        runningEffect()
    }

    /**
     * What the hub says of the session is what the notice goes by: read
     * whenever the turn is said to be on or off, and again whenever the stop
     * moves on. `wasRunning` is what the turn was at the last reading.
     */
    private fun runningEffect() {
        val phase = mutable.value.phase
        val running = running.value
        val wasRunning = wasRunning
        this.wasRunning = running
        if (phase == StopPhase.STOPPING) {
            if (!running) publish(StopPhase.STOPPED)
            return
        }
        if (phase == StopPhase.FAILED && !running) {
            // It stopped after all.
            publish(StopPhase.STOPPED)
            return
        }
        // From here: the stop is over and left rows waiting, and it is about whether the agent works again.
        if (!stopLeftRowsWaiting(phase) || wasRunning || !running) return
        if (phase == StopPhase.DETACHED) {
            // Not a new turn: the one that could not be stopped, back with its machine's answer.
            // The Stop button is back with it, and the notice stays its time to say what became of the stop.
            mutable.value = mutable.value.copy(over = true)
            return
        }
        // A notice of a session that has stopped is history once the agent works again.
        publish(null)
    }
}
