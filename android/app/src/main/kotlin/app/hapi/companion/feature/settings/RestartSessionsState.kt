package app.hapi.companion.feature.settings

import app.hapi.data.api.isSessionRestartOwnerOnly
import app.hapi.data.api.isSessionRestartPollFatal
import app.hapi.data.api.isSessionRestartRunNotFound
import app.hapi.data.api.isSessionRestartRunNotRunning
import app.hapi.data.api.sessionRestartExpiredRun
import app.hapi.data.api.sessionRestartRunInProgressId
import app.hapi.protocol.wire.SessionRestartAllRequest
import app.hapi.protocol.wire.SessionRestartCancelResponse
import app.hapi.protocol.wire.SessionRestartPlanCounts
import app.hapi.protocol.wire.SessionRestartStaleJob
import app.hapi.protocol.wire.SessionRestartCodes
import app.hapi.protocol.wire.SessionRestartResponse
import app.hapi.protocol.wire.SessionRestartRun
import app.hapi.protocol.wire.SessionRestartRunResult
import app.hapi.protocol.wire.SessionRestartRunStarted
import app.hapi.protocol.wire.SessionRestartRunStates
import app.hapi.protocol.wire.SessionRestartStatuses
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * "Restart all sessions", from the click to the last session of the run — the
 * native twin of the web's `useSessionRestartAll` (`web/src/hooks/useSessionRestartAll.ts`).
 *
 * The hub carries the restarts out in its own process and this only asks how it
 * goes: one page's poll a second while its dialog is open, and nothing when it
 * is closed. The hub's run is its own and goes on either way.
 */

/** How often the run is asked about. One request a second while the page has the dialog open, and no more. */
const val SESSION_RESTART_POLL_MS: Long = 1_000L

/** How many times in a row a failed poll is tried again before the page stops asking. */
const val SESSION_RESTART_POLL_RETRIES: Int = 3

/**
 * How long one session must wait before it may be restarted again: the hub's
 * own window (`restartConfig.minIntervalMs`, `hub/src/sync/syncEngine.ts` — the
 * 30 s a `restart_too_soon` refusal is about). Mirrored here so a retry button
 * can say how long is left instead of being refused; change the two together
 * (web `SESSION_RESTART_RETRY_COOLDOWN_MS`).
 */
const val SESSION_RESTART_MIN_INTERVAL_MS: Long = 30_000L

/**
 * How often the page redraws a countdown to the next attempt: once a minute.
 * A countdown that says minutes is not worth a second's wake-ups, and the
 * run's own poll (one second) is about the run, never about this.
 */
const val SESSION_RESTART_RETRY_TICK_MS: Long = 60_000L

/** The hub's code for "this session was restarted a moment ago" (`SessionRestartCodes`, a skip and a 429 both). */
private const val RESTART_TOO_SOON = "restart_too_soon"

/**
 * The hub's code for a stale job record that moved between the plan and the
 * clear (`POST /sessions/:id/jobs/:key/clear-stale` 409): the hub holds a
 * different record now, which is an answer rather than a failed click.
 */
private const val JOB_CHANGED = "job_changed"

/**
 * Where the page is: nothing open ([IDLE]), asking ([CONFIRM]), the ask is on
 * its way ([STARTING]), a run is being watched ([RUNNING]), or it came to an
 * end ([DONE], [CANCELLED]).
 */
enum class RestartStage {
    IDLE,
    CONFIRM,
    STARTING,
    RUNNING,
    DONE,
    CANCELLED,
}

/** Why the page could not start, or could no longer watch, a run. */
enum class RestartFailure {
    /** The restart-all was refused (or answered nothing) and the confirm stands again. */
    START,

    /** A poll failed for good: the run goes on, this page just stopped asking. */
    WATCH,

    /** The cancel was refused in a way that is not "it ended already". */
    CANCEL,

    /** `403`: restarting every session is the hub owner's call — nothing is broken. */
    OWNER_ONLY,
}

/**
 * The page's state: what is open, the run as last seen (kept after it ends so
 * the page can say what came of it), the plan behind the confirm, the machines
 * this ask is about, and why nothing could be started or watched.
 */
data class RestartSessionsState(
    val stage: RestartStage = RestartStage.IDLE,
    val run: SessionRestartRun? = null,
    /** The machines this ask is about; null = every session the plan would restart. */
    val machineIds: List<String>? = null,
    val error: RestartFailure? = null,
    /**
     * What the failed ask said, when it said anything: the hub's code and the
     * status it came with, which is what the dialog reads for its sentence (a
     * bare "it did not work" says nothing about what to do next — 2026-12-11
     * audit, the web's `restartErrorText`).
     */
    val refusal: RestartRefusal? = null,
    /** A cancel is on its way: the button says so and takes no second click. */
    val cancelling: Boolean = false,
    /**
     * When the failed rows may be asked again, in epoch milliseconds — from
     * the `retryAfter` a `restart_too_soon` refusal named, or from the hub's
     * own 30 s window when the run's rows were skipped with that code
     * ([restartRetryAtMillis]). Null when nothing named a moment: the dialog
     * then says the words without a countdown rather than invent one.
     */
    val retryAtMillis: Long? = null,
    /**
     * What the hub's own plan says this ask would do (`dryRun`, web
     * `preview`), or null while it is being asked and when it could not be
     * answered. The confirm reads its numbers from here: the count of *online*
     * sessions the page happens to hold is not the count a run restarts
     * (2026-12-11 audit, R-14/C5 — the page promised 82 and the plan would
     * restart 11).
     */
    val preview: SessionRestartPlanCounts? = null,
    /** Whether the plan is being asked for right now. */
    val previewing: Boolean = false,
    /**
     * The stale background-job records the plan named, one per session — what
     * the confirm's clear buttons act on. Read apart from `preview.staleJobs`,
     * which is only the count: a hub that counts them but cannot name them
     * leaves the confirm the sentence and no button, which is the honest
     * answer (2026-12-11 audit, I-4).
     */
    val staleMeters: List<SessionRestartStaleJob> = emptyList(),
    /** The session whose record is being cleared right now, or null. */
    val clearingMeter: String? = null,
    /** What came of the last clear, said next to the list it was pressed in. */
    val meterClear: RestartMeterClear? = null,
) {
    /** The sessions of the run that failed: the only ones a retry names. */
    val failed: List<SessionRestartRunResult> get() = run?.failed ?: emptyList()

    /** The confirm is the page's surface (web `confirming`): asking, or the ask on its way. */
    val confirming: Boolean get() = stage == RestartStage.CONFIRM || stage == RestartStage.STARTING

    /** The progress surface is the page's own surface. */
    val showing: Boolean get() = stage != RestartStage.IDLE

    /** The run is over: the dialog says what came of it and offers a way out. */
    val watching: Boolean get() = stage == RestartStage.RUNNING
}

/** What a clear of one stale background-job record came to (web `meterClear`). */
data class RestartMeterClear(
    /** The session whose record was asked about. */
    val sessionId: String,
    val outcome: RestartMeterOutcome,
)

/** `cleared`: the record is gone; `changed`: the hub holds a different record now; `failed`: the ask did not land. */
enum class RestartMeterOutcome {
    CLEARED,
    CHANGED,
    FAILED,
}

/** Transport seam over the restart endpoints (fake in JVM tests); a page restarts machines or sessions through a run. */
interface SessionRestartGateway {
    /** `POST /api/maintenance/sessions/restart-all` — 202, and the run to watch. */
    suspend fun runAll(request: SessionRestartAllRequest): SessionRestartRunStarted

    /**
     * `POST /api/maintenance/sessions/restart-all` with `dryRun: true` — the
     * plan's counts and the stale records it named, and nothing started (web
     * `previewSessionRestartAll`). A gateway that cannot answer leaves the
     * confirm estimating from the sessions the page holds.
     */
    suspend fun plan(request: SessionRestartAllRequest): SessionRestartPlanCounts =
        throw UnsupportedOperationException("restart planning not wired")

    /**
     * `POST /api/sessions/:id/jobs/:jobKey/clear-stale` — removes one stale
     * meter the plan named, provided the hub still holds exactly that record
     * (web `clearStaleSessionJob`; `409 job_changed` when it has moved).
     */
    suspend fun clearStale(meter: SessionRestartStaleJob) {
        throw UnsupportedOperationException("stale meter clearing not wired")
    }

    /** `GET /api/maintenance/sessions/restart-all` — the run of the moment, or null. */
    suspend fun currentRun(): SessionRestartRun?

    /** `GET /api/maintenance/sessions/restart-all/:runId` — the run as it stands. */
    suspend fun run(runId: String): SessionRestartRun

    /** `POST /api/maintenance/sessions/restart-all/:runId/cancel` — stops what has not started yet. */
    suspend fun cancelRun(runId: String): SessionRestartCancelResponse
}

/** The stage a run that is no longer running has come to (web `stageOf`). */
internal fun restartStageOf(run: SessionRestartRun?): RestartStage = when {
    run == null -> RestartStage.RUNNING
    run.state == SessionRestartRunStates.RUNNING -> RestartStage.RUNNING
    run.state == SessionRestartRunStates.CANCELLED -> RestartStage.CANCELLED
    else -> RestartStage.DONE
}

/**
 * The `retryAfter` a `restart_too_soon` answer named, in seconds — the body's
 * `retryAfter`, `retryAfterSeconds` or `retry_after`, whichever the hub wrote.
 * Null when the answer named none (or was some other refusal): a countdown is
 * only ever drawn over a moment the hub stood behind.
 */
internal fun restartRetryAfterSeconds(error: Throwable): Long? {
    val apiError = error as? app.hapi.data.api.ApiError ?: return null
    if (apiError.code != RESTART_TOO_SOON) return null
    val body = apiError.body ?: return null
    val parsed = try {
        app.hapi.protocol.wire.HapiJson.parseToJsonElement(body)
    } catch (_: Exception) {
        return null
    }
    val obj = parsed as? kotlinx.serialization.json.JsonObject ?: return null
    for (key in listOf("retryAfter", "retryAfterSeconds", "retry_after")) {
        val value = (obj[key] as? kotlinx.serialization.json.JsonPrimitive)?.content?.toLongOrNull()
        if (value != null && value >= 0L) return value
    }
    return null
}

/**
 * The moment the failed rows may be asked again, or null when nothing named
 * one.
 *
 * The hub's own `retryAfter` wins (it is the answer to the click that was
 * refused); failing that, a run whose rows were skipped with
 * `restart_too_soon` says the same thing by its finish: every one of those
 * sessions was restarted inside the hub's 30 s window, so that window has to
 * run out before a retry can land (web `SESSION_RESTART_RETRY_COOLDOWN_MS`
 * over `finishedAt`). A run with no such row, or one that never ended, names
 * no moment at all.
 */
internal fun restartRetryAtMillis(
    /** The seconds a refusal named; null when the refusal named none. */
    retryAfterSeconds: Long?,
    /** The run the failed rows came from, as last read. */
    run: SessionRestartRun?,
    nowMs: Long,
): Long? {
    if (retryAfterSeconds != null) {
        return nowMs + (retryAfterSeconds * 1_000L).coerceAtLeast(0L)
    }
    val finishedAt = run?.finishedAt?.takeIf { it > 0L } ?: return null
    val tooSoon = run.results.any { result ->
        result.status == app.hapi.protocol.wire.SessionRestartStatuses.SKIPPED && result.gate == RESTART_TOO_SOON
    }
    if (!tooSoon) return null
    return finishedAt + SESSION_RESTART_MIN_INTERVAL_MS
}

/**
 * The state machine of one "restart all sessions" ask.
 *
 * Everything the page does goes through here — ask, start, retry what failed,
 * cancel, dismiss — so the confirm and the progress dialog read one state and
 * cannot disagree. The machine is the only thing that polls: [watch] holds the
 * job, [cancel] and [dismiss] end it, and a page that leaves ends it too (its
 * view model's scope dies with it).
 */
class RestartSessionsMachine(
    private val gateway: SessionRestartGateway,
    private val scope: CoroutineScope,
    private val pollMs: Long = SESSION_RESTART_POLL_MS,
    private val pollRetries: Int = SESSION_RESTART_POLL_RETRIES,
    /** The clock the retry window is read against (tests hand it a fixed one). */
    private val nowMs: () -> Long = System::currentTimeMillis,
) {
    private val mutableState = MutableStateFlow(RestartSessionsState())

    val state: StateFlow<RestartSessionsState> = mutableState.asStateFlow()

    /** What the operator asked to be restarted: everything, or only these machines. */
    private var machineIds: List<String>? = null

    private var watchJob: Job? = null

    /**
     * The `includeBusy` the plan was last asked with. A clear reads the plan
     * again after it, and a page that forgot the box would answer the next
     * clear with a plan of a different ask.
     */
    private var lastPreviewIncludeBusy: Boolean = false

    /** Bumped by every plan ask: an answer to an older ask is not this page's. */
    private var previewGeneration: Int = 0

    /**
     * Opens the confirm, and picks up a run another page left going in this
     * namespace: that run is what this click would start, so its progress is
     * shown rather than a second confirm asking about the same thing.
     */
    fun ask(machines: List<String>? = null) {
        machineIds = machines?.takeIf { it.isNotEmpty() }
        stopWatching()
        mutableState.value = RestartSessionsState(stage = RestartStage.CONFIRM, machineIds = machineIds)
        // The plan is asked for whatever the current-run probe says: a run already going means this confirm is not
        // shown at all, and a probe that cannot answer must not leave the confirm without its numbers (web `ask`).
        previewPlan(includeBusy = false)
        scope.launch {
            val current = try {
                gateway.currentRun()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // The confirm stands on its own; a hub that cannot say falls back to the ask.
                null
            }
            // Only a confirm still open takes the run up: a click that came first already started one.
            if (current != null && current.isRunning && mutableState.value.stage == RestartStage.CONFIRM) {
                mutableState.value = mutableState.value.copy(stage = RestartStage.RUNNING)
                watch(current.runId)
            }
        }
    }

    /**
     * The page was entered: a run this namespace left going is one this page
     * keeps watching (web `ask`'s `getCurrentSessionRestartRun` on open). Does
     * nothing while a dialog of this page's own is up.
     */
    fun resumeCurrentRun() {
        if (mutableState.value.stage != RestartStage.IDLE) return
        scope.launch {
            val current = try {
                gateway.currentRun()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                null
            }
            if (current != null && current.isRunning && mutableState.value.stage == RestartStage.IDLE) {
                mutableState.value = mutableState.value.copy(stage = RestartStage.RUNNING)
                watch(current.runId)
            }
        }
    }

    /** Starts the run the confirm describes; a refusal is said where the confirm is, except "one is already running". */
    suspend fun start(includeBusy: Boolean = false) {
        mutableState.value = mutableState.value.copy(stage = RestartStage.STARTING, error = null)
        begin(machineIds = machineIds, sessionIds = null, includeBusy = includeBusy, refusalStage = RestartStage.CONFIRM)
    }

    /**
     * Asks the hub what a run would do (`dryRun`) and keeps the answer for the
     * confirm — its numbers, the reasons the rest are left alone, and the stale
     * job records it can clear (web `previewPlan`).
     *
     * [includeBusy] is the confirm's box: ticking it changes what would be
     * queued, so the plan is read again with it, and the next clear re-reads it
     * with the same answer. An answer that arrives after the page moved on (a
     * newer plan, a dismissed dialog) is dropped rather than drawn over the
     * newer one; a hub that cannot answer leaves no plan at all, and the confirm
     * then says it is estimating.
     */
    fun previewPlan(includeBusy: Boolean = false) {
        val askedWith = includeBusy || lastPreviewIncludeBusy
        lastPreviewIncludeBusy = askedWith
        val request = SessionRestartAllRequest(
            machineIds = machineIds,
            includeBusy = askedWith,
            dryRun = true,
        )
        previewGeneration += 1
        val generation = previewGeneration
        mutableState.value = mutableState.value.copy(previewing = true)
        scope.launch {
            val counts = try {
                gateway.plan(request)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                null
            }
            if (generation != previewGeneration) return@launch
            mutableState.value = mutableState.value.copy(
                preview = counts,
                previewing = false,
                staleMeters = counts?.staleMeters ?: emptyList(),
            )
        }
    }

    /**
     * Clears one stale background-job record the plan named, then reads the plan
     * again whatever came of it (web `clearStaleMeter`): a record that is gone
     * must stop being listed, and one that moved is a different record than the
     * sentence next to the button.
     *
     * A refusal is the hub saying what it holds now, not the click failing:
     * `409 job_changed` is said as [RestartMeterOutcome.CHANGED], and anything
     * else (a 403, a dropped connection) as a clear that did not land. One clear
     * at a time — two in flight would both re-read the plan, and the second read
     * would answer the first click.
     */
    suspend fun clearStaleMeter(meter: SessionRestartStaleJob) {
        if (mutableState.value.clearingMeter != null) return
        if (mutableState.value.stage == RestartStage.STARTING) return
        mutableState.value = mutableState.value.copy(clearingMeter = meter.sessionId, meterClear = null)
        val outcome = try {
            gateway.clearStale(meter)
            RestartMeterOutcome.CLEARED
        } catch (cancellation: CancellationException) {
            mutableState.value = mutableState.value.copy(clearingMeter = null)
            throw cancellation
        } catch (thrown: Exception) {
            if (thrown is app.hapi.data.api.ApiError && thrown.code == JOB_CHANGED) {
                RestartMeterOutcome.CHANGED
            } else {
                RestartMeterOutcome.FAILED
            }
        }
        mutableState.value = mutableState.value.copy(
            clearingMeter = null,
            meterClear = RestartMeterClear(meter.sessionId, outcome),
        )
        previewPlan(includeBusy = lastPreviewIncludeBusy)
    }

    /**
     * Asks again for the failed sessions only — never for the ones that were
     * merely left alone. Nothing is asked while the hub's window is still
     * running ([RestartSessionsState.retryAtMillis]): the answer would be
     * `restart_too_soon` for every row of it.
     */
    suspend fun retryFailed() {
        val failedIds = mutableState.value.failed.map { it.sessionId }
        if (failedIds.isEmpty()) return
        val retryAt = mutableState.value.retryAtMillis
        if (retryAt != null && retryAt > nowMs()) return
        val keep = restartStageOf(mutableState.value.run)
        mutableState.value = mutableState.value.copy(stage = RestartStage.STARTING, error = null, retryAtMillis = null)
        begin(machineIds = machineIds, sessionIds = failedIds, includeBusy = false, refusalStage = keep)
    }

    /**
     * Stops the run from starting anything more: what is in flight finishes.
     * The watching ends with the click — what is left is one answer from the
     * hub, not another second of polls.
     */
    suspend fun cancel() {
        val runId = mutableState.value.run?.runId
        stopWatching()
        if (runId == null) {
            mutableState.value = mutableState.value.copy(stage = RestartStage.CANCELLED)
            return
        }
        mutableState.value = mutableState.value.copy(cancelling = true)
        try {
            gateway.cancelRun(runId)
            mutableState.value = mutableState.value.copy(stage = RestartStage.CANCELLED, cancelling = false)
        } catch (cancellation: CancellationException) {
            mutableState.value = mutableState.value.copy(cancelling = false)
            throw cancellation
        } catch (thrown: Exception) {
            // It came to an end between the click and the ask: read once where it came to, and say that instead.
            if (isSessionRestartRunNotRunning(thrown)) {
                val next = try {
                    gateway.run(runId)
                } catch (cancellation: CancellationException) {
                    mutableState.value = mutableState.value.copy(cancelling = false)
                    throw cancellation
                } catch (_: Exception) {
                    null
                }
                if (next != null) {
                    mutableState.value = mutableState.value.copy(
                        run = next,
                        stage = restartStageOf(next),
                        cancelling = false,
                    )
                    return
                }
            }
            mutableState.value = mutableState.value.copy(
                stage = RestartStage.CANCELLED,
                error = RestartFailure.CANCEL,
                refusal = restartRefusal(thrown),
                cancelling = false,
            )
        }
    }

    /** Closes the dialog; the hub's run (if any) is its own and goes on. */
    fun dismiss() {
        stopWatching()
        machineIds = null
        // A plan in flight is for a confirm that is gone: its answer is dropped, and the next ask starts from nothing.
        previewGeneration += 1
        lastPreviewIncludeBusy = false
        mutableState.value = RestartSessionsState()
    }

    /** Ends the polling when the page that owns this machine goes away. */
    fun close() {
        stopWatching()
    }

    /**
     * The page stopped asking and the operator asked it to keep watching (web
     * `settings.machines.restartAll.keepWatching`): the hub's run never stopped,
     * so the page picks it up again — the run it last read, or the one this
     * namespace is on when it never read one.
     */
    fun resumeWatching() {
        val runId = mutableState.value.run?.runId
        mutableState.value = mutableState.value.copy(error = null, refusal = null)
        if (runId != null) {
            mutableState.value = mutableState.value.copy(stage = RestartStage.RUNNING)
            watch(runId)
            return
        }
        mutableState.value = mutableState.value.copy(stage = RestartStage.RUNNING, run = null)
        scope.launch {
            val current = try {
                gateway.currentRun()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (thrown: Exception) {
                mutableState.value = mutableState.value.copy(error = RestartFailure.WATCH, refusal = restartRefusal(thrown))
                return@launch
            }
            if (current != null) {
                watch(current.runId)
            } else {
                // Nothing is running here any more: the watch has nothing to follow, and saying so is the whole answer.
                mutableState.value = mutableState.value.copy(stage = RestartStage.DONE)
            }
        }
    }

    private suspend fun begin(
        machineIds: List<String>?,
        sessionIds: List<String>?,
        includeBusy: Boolean,
        refusalStage: RestartStage,
    ) {
        try {
            val started = gateway.runAll(
                SessionRestartAllRequest(
                    machineIds = machineIds,
                    sessionIds = sessionIds,
                    includeBusy = includeBusy,
                ),
            )
            mutableState.value = mutableState.value.copy(
                stage = RestartStage.RUNNING,
                run = null,
                error = null,
                retryAtMillis = null,
            )
            watch(started.runId)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (thrown: Exception) {
            // A run of this namespace is already going: take it up, it is what the click would have done.
            val runningId = sessionRestartRunInProgressId(thrown)
            if (runningId != null) {
                mutableState.value = mutableState.value.copy(
                    stage = RestartStage.RUNNING,
                    run = null,
                    error = null,
                    retryAtMillis = null,
                )
                watch(runningId)
                return
            }
            mutableState.value = mutableState.value.copy(
                stage = refusalStage,
                error = if (isSessionRestartOwnerOnly(thrown)) RestartFailure.OWNER_ONLY else RestartFailure.START,
                refusal = restartRefusal(thrown),
                // A `restart_too_soon` names how long the window has left (or says it by the run's own
                // window): the retry then counts down instead of failing again (P6r, 2026-12-11).
                retryAtMillis = restartRetryAtMillis(
                    retryAfterSeconds = restartRetryAfterSeconds(thrown),
                    run = mutableState.value.run,
                    nowMs = nowMs(),
                ),
            )
        }
    }

    /** Polls one run until it ends, the page stops it, or the hub stops answering in a way asking again cannot fix. */
    private fun watch(runId: String) {
        stopWatching()
        if (runId.isEmpty()) return
        watchJob = scope.launch {
            var failures = 0
            while (isActive) {
                val next = try {
                    gateway.run(runId)
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (thrown: Exception) {
                    // A run the hub dropped but remembers the end of (`410 run_expired`): the answer is the run, not a
                    // failure — it says how it ended and what came of every session, and asking again would get the same
                    // tombstone (web `useSessionRestartAll`'s `expiredSessionRestartRun` branch, 2026-12-11 audit R2-01).
                    // A `410` without that run in its body is not this answer and falls through to the failure path.
                    val expired = sessionRestartExpiredRun(thrown)
                    if (expired != null) {
                        mutableState.value = mutableState.value.copy(
                            run = expired,
                            stage = restartStageOf(expired),
                            error = null,
                            refusal = null,
                            // The failed rows of that run are the sessions a retry names, under the same window rule.
                            retryAtMillis = restartRetryAtMillis(null, expired, nowMs()),
                        )
                        return@launch
                    }
                    // A run id this hub never heard of (`404 run_not_found`: a page from before a hub restart, a stray
                    // id): asking again asks the same, so the page says so once instead of spending its retries on it.
                    if (isSessionRestartRunNotFound(thrown)) {
                        mutableState.value = mutableState.value.copy(error = RestartFailure.WATCH, refusal = restartRefusal(thrown))
                        return@launch
                    }
                    // Signed out (401) or the hub cannot say what it is running (503): asking again asks the same.
                    if (isSessionRestartPollFatal(thrown)) {
                        mutableState.value = mutableState.value.copy(error = RestartFailure.WATCH, refusal = restartRefusal(thrown))
                        return@launch
                    }
                    failures += 1
                    if (failures >= pollRetries) {
                        mutableState.value = mutableState.value.copy(error = RestartFailure.WATCH, refusal = restartRefusal(thrown))
                        return@launch
                    }
                    delay(pollMs)
                    continue
                }
                failures = 0
                mutableState.value = mutableState.value.copy(run = next, stage = RestartStage.RUNNING)
                if (!next.isRunning) {
                    mutableState.value = mutableState.value.copy(
                        stage = restartStageOf(next),
                        // Rows the hub skipped as `restart_too_soon` put their sessions inside its 30 s
                        // window: the retry button counts that window out rather than being refused by it.
                        retryAtMillis = restartRetryAtMillis(null, next, nowMs()),
                    )
                    return@launch
                }
                delay(pollMs)
            }
        }
    }

    private fun stopWatching() {
        watchJob?.cancel()
        watchJob = null
    }
}

/** The statuses a run's row can carry, in the order a page may meet them (for tests and the word table). */
internal val RESTART_RUN_STATUSES: List<String> = listOf(
    SessionRestartStatuses.QUEUED,
    SessionRestartStatuses.ENDING,
    SessionRestartStatuses.RESUMING,
    SessionRestartStatuses.RESTARTED,
    SessionRestartStatuses.SKIPPED,
    SessionRestartStatuses.FAILED,
)

// ------------------------------------------------- one session at a time --

/**
 * Where one session's restart is: nothing open ([IDLE]), asking ([CONFIRM]),
 * the ask on its way ([STARTING]), or the hub has answered ([SETTLED] —
 * [SingleRestartState.outcome] says what came of it) — the native twin of the
 * web's `SingleSessionRestartStage` (`web/src/hooks/useSessionRestart.ts`).
 */
enum class SingleRestartStage {
    IDLE,
    CONFIRM,
    STARTING,
    SETTLED,
}

/**
 * One session's restart: the session it is about, what the hub said, why the
 * page could not ask, and whether a run of "restart every session" is under way
 * here (the hub refuses a second run and would make a single restart race the
 * run's own end→resume of the same session, so the page does not ask then).
 */
data class SingleRestartState(
    val stage: SingleRestartStage = SingleRestartStage.IDLE,
    /** The session the ask is about; empty while nothing is open. */
    val sessionId: String = "",
    /** What the hub said the restart came to. */
    val outcome: SessionRestartResponse? = null,
    /** Why the ask was refused, by code and then status (never a toast: the dialog that asked says it). */
    val error: RestartRefusal? = null,
    /** A run is under way in this namespace: the menu says why the entry is not offered. */
    val busy: Boolean = false,
    /** Whether [busy] has been answered at least once: the menu only claims "free" after an answer. */
    val gateAnswered: Boolean = false,
) {
    /** The dialog is up: asking, on its way, or settled. */
    val showing: Boolean get() = stage != SingleRestartStage.IDLE
}

/**
 * Transport seam over one session's restart (a fake in JVM tests): the route
 * that ends a process and opens the session again, and the one that says
 * whether a run of every session is going — the only way a page can know,
 * since a single restart would otherwise race that run's own work here.
 */
interface SingleSessionRestartGateway {
    /** `POST /api/sessions/:id/restart` — 200 with what came of it; a refusal is thrown as the hub's status. */
    suspend fun restart(sessionId: String): SessionRestartResponse

    /** `GET /api/maintenance/sessions/restart-all` — the run of the moment in this namespace, or null. */
    suspend fun currentRun(): SessionRestartRun?
}

/**
 * One session onto the build its machine's runner starts now — web
 * `useSessionRestart`, whose whole state lives here so the chat page and the
 * list's row menu say the same thing about it.
 *
 * A restart answers with what came of it rather than with a request that
 * failed: `skipped` carries the gate that left the session alone (`busy`,
 * `permission_needed`, `not_dsh`, …), and a refusal the hub threw arrives as
 * the status it came with (409/429/502/503). Either is said where the question
 * was asked; nothing of it is a toast.
 */
class SingleSessionRestart(
    private val gateway: SingleSessionRestartGateway,
    private val scope: CoroutineScope,
) {
    private val mutableState = MutableStateFlow(SingleRestartState())

    val state: StateFlow<SingleRestartState> = mutableState.asStateFlow()

    /** Opens the question; a second ask about another session starts from nothing of the first. */
    fun ask(sessionId: String) {
        mutableState.value = SingleRestartState(
            stage = SingleRestartStage.CONFIRM,
            sessionId = sessionId,
            busy = mutableState.value.busy,
            gateAnswered = mutableState.value.gateAnswered,
        )
        probeRun()
    }

    /**
     * Asks the hub whether a run of every session is going, so the menu can say
     * why the entry is not offered (the web asks when the confirm opens; the
     * native menu is a long-press away, so it is asked when the menu opens).
     * A hub that cannot answer leaves the entry offered rather than hidden.
     */
    fun probeRun() {
        scope.launch {
            val run = try {
                gateway.currentRun()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                return@launch
            }
            mutableState.value = mutableState.value.copy(busy = run?.isRunning == true, gateAnswered = true)
        }
    }

    /**
     * Sends the ask. Returns what came of it, or null when nothing was sent —
     * a run of every session is under way here, or the hub refused it.
     */
    suspend fun start(): SessionRestartResponse? {
        val asking = mutableState.value
        if (asking.stage != SingleRestartStage.CONFIRM) return null
        mutableState.value = asking.copy(stage = SingleRestartStage.STARTING, outcome = null, error = null)
        val running = try {
            gateway.currentRun()?.isRunning == true
        } catch (cancellation: CancellationException) {
            mutableState.value = mutableState.value.copy(stage = SingleRestartStage.CONFIRM)
            throw cancellation
        } catch (_: Exception) {
            // A hub that cannot say is not one to hold the ask back: its own refusal is the answer, and it has words.
            false
        }
        if (running) {
            mutableState.value = mutableState.value.copy(stage = SingleRestartStage.CONFIRM, busy = true, gateAnswered = true)
            return null
        }
        return try {
            val answer = gateway.restart(asking.sessionId)
            mutableState.value = mutableState.value.copy(stage = SingleRestartStage.SETTLED, outcome = answer, error = null)
            answer
        } catch (cancellation: CancellationException) {
            mutableState.value = mutableState.value.copy(stage = SingleRestartStage.CONFIRM)
            throw cancellation
        } catch (thrown: Exception) {
            // Said under the question that asked, which stays open so the reader can try again or close it. A 429
            // (`restart_too_soon`) is one of these: the dialog says a session is restarted every 30 s and says how long,
            // and no toast is raised for a refusal the question itself can carry (2026-12-11 audit).
            val refusal = restartRefusal(thrown)
            mutableState.value = mutableState.value.copy(
                stage = SingleRestartStage.CONFIRM,
                outcome = null,
                error = refusal,
                busy = refusal.code == SessionRestartCodes.RUN_IN_PROGRESS || mutableState.value.busy,
            )
            null
        }
    }

    /** Closes the dialog; the run gate it last read is kept, so the menu does not flip back open on a stale read. */
    fun dismiss() {
        val current = mutableState.value
        mutableState.value = SingleRestartState(busy = current.busy, gateAnswered = current.gateAnswered)
    }
}
