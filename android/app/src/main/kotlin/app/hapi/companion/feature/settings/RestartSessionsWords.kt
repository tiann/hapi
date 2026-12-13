package app.hapi.companion.feature.settings

import androidx.annotation.StringRes
import app.hapi.companion.R
import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.SessionRestartCodes
import app.hapi.protocol.wire.SessionRestartRun
import app.hapi.protocol.wire.SessionRestartRunResult
import app.hapi.protocol.wire.SessionRestartStatuses

/**
 * What the restart dialogs say of a run — the operator's language for every
 * code the hub can name — the native twin of `web/src/lib/restartWords.ts`.
 *
 * The hub's `code` is what a page can say in its own language; its `reason` is
 * its own sentence, shown only where this version has no words for the code
 * (a made-up reason would be worse than the hub's own).
 */

/** One row's line under its session's name. */
sealed interface RestartRowLine {
    /** A sentence of this app's own ([id]); [machine] fills the one code that names a machine. */
    data class Words(@StringRes val id: Int, val machine: String? = null) : RestartRowLine

    /** The hub's own words for a code this version has no translation of. */
    data class HubWords(val text: String) : RestartRowLine
}

/** How a row reads: a failure, a restart that happened, the session being worked on, or a skip. */
enum class RestartRowTone { FAILED, RESTARTED, WORKING, SKIPPED }

/** The 20 reasons the hub's plan leaves a session alone, each with the words this app has for it. */
internal val RESTART_SKIP_WORDS: Map<String, Int> = linkedMapOf(
    "archived" to R.string.restart_all_skip_archived,
    "busy_turn" to R.string.restart_all_skip_busy_turn,
    "machine_offline" to R.string.restart_all_skip_machine_offline,
    "not_dsh" to R.string.restart_all_skip_not_dsh,
    "not_runner_started" to R.string.restart_all_skip_not_runner_started,
    "not_running" to R.string.restart_all_skip_not_running,
    "runner_not_on_installed_build" to R.string.restart_all_skip_runner_not_on_installed_build,
    "session_job_running" to R.string.restart_all_skip_session_job_running,
    "stop_in_flight" to R.string.restart_all_skip_stop_in_flight,
    "pty" to R.string.restart_all_skip_pty,
    "shared_process" to R.string.restart_all_skip_shared_process,
    "no_resume_target" to R.string.restart_all_skip_no_resume_target,
    "agent_request_pending" to R.string.restart_all_skip_agent_request_pending,
    "derived_tool_work" to R.string.restart_all_skip_derived_tool_work,
    "history_action_in_flight" to R.string.restart_all_skip_history_action_in_flight,
    "archived_fork_pending" to R.string.restart_all_skip_archived_fork_pending,
    "opencode_rewind_pending" to R.string.restart_all_skip_opencode_rewind_pending,
    "runner_build_changed" to R.string.restart_all_skip_runner_build_changed,
    "over_cap" to R.string.restart_all_skip_over_cap,
    "not_idle" to R.string.restart_all_skip_not_idle,
    // 2026-12-11 audit: the tables in `hub/src/sync/restartPlan.ts` (the two codes a run adds for the rows it never
    // started) and `restartBlockedBy` / `restartSessionOnce` (the single-session gates, `session_not_found` included)
    // name seven more, and p6p had words for none of them — a Chinese page showed the bare code.
    "restart_too_soon" to R.string.restart_all_skip_restart_too_soon,
    "run_cancelled" to R.string.restart_all_skip_run_cancelled,
    "run_timed_out" to R.string.restart_all_skip_run_timed_out,
    "busy" to R.string.restart_all_skip_busy,
    "no_machine" to R.string.restart_all_skip_no_machine,
    "end_in_flight" to R.string.restart_all_skip_end_in_flight,
    "session_not_found" to R.string.restart_all_skip_session_not_found,
)

/**
 * The seven codes above that the plan's own table ([SessionRestartCodes.SKIP_CODES])
 * does not carry: the single-session gates and the two a run writes for the
 * sessions it never started (web `RESTART_SKIP_CODES`'s tail).
 */
internal val RESTART_SINGLE_SESSION_CODES: List<String> = listOf(
    "restart_too_soon",
    "run_cancelled",
    "run_timed_out",
    "busy",
    "no_machine",
    "end_in_flight",
    "session_not_found",
)

/**
 * The ten codes a row that failed can carry — `restartSessionOnce`'s outcomes,
 * the refusals `restartSessionNow` throws, the route's own
 * `invalid_permission_mode`, and the code a run writes when a restart threw
 * something else (web `RESTART_FAILURE_CODES`).
 *
 * Before p6q a failed row showed `result.reason`, which is English prose with
 * an internal id and a millisecond count in it (`session X was restarted 1200 ms
 * ago; …`). The words are here instead, and the hub's sentence stays available
 * for a code this version has not learned yet.
 */
internal val RESTART_FAILED_WORDS: Map<String, Int> = linkedMapOf(
    "restart_too_soon" to R.string.restart_all_failed_restart_too_soon,
    "restart_disabled" to R.string.restart_all_failed_restart_disabled,
    "restart_in_flight_failed" to R.string.restart_all_failed_restart_in_flight_failed,
    "restart_failed" to R.string.restart_all_failed_restart_failed,
    "mark_not_written" to R.string.restart_all_failed_mark_not_written,
    "process_end_refused" to R.string.restart_all_failed_process_end_refused,
    "socket_left" to R.string.restart_all_failed_socket_left,
    "process_not_ended" to R.string.restart_all_failed_process_not_ended,
    "session_not_resumed" to R.string.restart_all_failed_session_not_resumed,
    "invalid_permission_mode" to R.string.restart_all_failed_invalid_permission_mode,
)

/** The codes the restart endpoints answer with (web `restartErrorText`'s `byCode`). */
internal val RESTART_ERROR_WORDS: Map<String, Int> = linkedMapOf(
    "namespace_forbidden" to R.string.restart_error_namespace_forbidden,
    "restart_disabled" to R.string.restart_error_restart_disabled,
    "run_in_progress" to R.string.restart_error_run_in_progress,
    "run_not_found" to R.string.restart_error_run_not_found,
    // The tombstone a run leaves when the hub drops it: the run ended, and its results are all that is left
    // (`410 run_expired`, 2026-12-11 audit R2-01 — the page used to read it as a failure it should retry).
    "run_expired" to R.string.restart_error_run_expired,
    "run_not_running" to R.string.restart_error_run_not_running,
    "body_too_large" to R.string.restart_error_body_too_large,
    "invalid_permission_mode" to R.string.restart_error_invalid_permission_mode,
    "restart_too_soon" to R.string.restart_error_restart_too_soon,
    "session_not_found" to R.string.restart_error_session_not_found,
    "unauthorized" to R.string.restart_error_unauthorized,
)

/**
 * The statuses whose words stand in when the hub gave no code this version
 * knows: the status says what the caller can do about it (wait, look at the
 * hub, or nothing at all), which is more than a bare "it did not work".
 */
internal val RESTART_ERROR_STATUS: Map<Int, Int> = linkedMapOf(
    400 to R.string.restart_error_bad_request,
    401 to R.string.restart_error_unauthorized,
    403 to R.string.restart_error_namespace_forbidden,
    // A `404` from the restart endpoints is a *run* this hub does not have (a hub restart, an aged-out run, a stray
    // id) — web `restartErrorText`'s `byStatus`. A session the hub cannot find says so with its own code
    // (`session_not_found`), which the code table above answers first.
    404 to R.string.restart_error_run_not_found,
    409 to R.string.restart_error_run_in_progress,
    410 to R.string.restart_error_run_expired,
    429 to R.string.restart_error_restart_too_soon,
    500 to R.string.restart_error_server,
    502 to R.string.restart_error_server,
    503 to R.string.restart_error_restart_disabled,
)

/**
 * What a refused restart said: the hub's code when it gave one, and the status
 * it came with. Either may be null — a request that never got through has
 * neither, and a code the hub wrote as English prose (`Session not found`) is
 * not one this app has words for, so the status speaks for it.
 */
data class RestartRefusal(val code: String? = null, val status: Int? = null)

/** The refusal a thrown answer is, or an empty one when it was not the hub's answer at all. */
internal fun restartRefusal(error: Throwable): RestartRefusal =
    if (error is ApiError) RestartRefusal(code = error.code, status = error.status) else RestartRefusal()

/**
 * The words of a code, in the order a page knows them: a code a row fails with
 * (`restart_too_soon`, `session_not_resumed`), then one a session is left alone
 * with (`busy_turn`, `busy`), then the endpoints' own (`run_not_found`). A code
 * this version has not learned falls through to the status, and to the plain
 * sentence when the hub gave neither.
 */
@StringRes
internal fun restartRefusalWords(refusal: RestartRefusal?): Int {
    val code = refusal?.code
    if (code != null) {
        RESTART_FAILED_WORDS[code]?.let { return it }
        RESTART_SKIP_WORDS[code]?.let { return it }
        RESTART_ERROR_WORDS[code]?.let { return it }
    }
    return refusal?.status?.let { RESTART_ERROR_STATUS[it] } ?: R.string.restart_all_error
}

/**
 * Why the batch dialog could not start, watch or stop a run — in the operator's
 * language, by the refusal's code and then its status. A run that could not be
 * watched is not a run that failed: the hub's run goes on, and the sentence
 * says so (the dialog offers to keep watching it).
 */
@StringRes
internal fun restartFailureWords(kind: RestartFailure, refusal: RestartRefusal?): Int = when {
    kind == RestartFailure.CANCEL -> refusal.wordsOrNull() ?: R.string.restart_error_cancel
    kind == RestartFailure.WATCH -> refusal.wordsOrNull() ?: R.string.restart_error_watch
    else -> refusal.wordsOrNull() ?: R.string.restart_all_error
}

/** The words a refusal names, or null when this version has none for it. */
@StringRes
private fun RestartRefusal?.wordsOrNull(): Int? {
    val code = this?.code
    if (code != null) {
        RESTART_FAILED_WORDS[code]?.let { return it }
        RESTART_SKIP_WORDS[code]?.let { return it }
        RESTART_ERROR_WORDS[code]?.let { return it }
    }
    return this?.status?.let { RESTART_ERROR_STATUS[it] }
}

/**
 * What a row of the run says under its session's name: why it was left alone,
 * or what went wrong — or null where there is nothing more to say than the
 * status itself.
 *
 * `permission_needed` is not a failure and is not said as one: nothing is
 * broken; that machine has not been told yet that the hub may touch the
 * session's files, and one allowed window on it settles that for all of them.
 */
internal fun restartRowLine(
    result: SessionRestartRunResult,
    machineName: (String) -> String? = { null },
): RestartRowLine? {
    val gate = result.gate
    if (gate == SessionRestartCodes.PERMISSION_NEEDED) {
        return RestartRowLine.Words(
            R.string.restart_all_skip_permission_needed,
            machine = machineName(result.machineId) ?: result.machineId,
        )
    }
    val hubWords = result.reason?.takeIf { it.isNotEmpty() } ?: result.code?.takeIf { it.isNotEmpty() }
    return when (result.status) {
        SessionRestartStatuses.SKIPPED -> {
            RESTART_SKIP_WORDS[gate]?.let { RestartRowLine.Words(it) }
                ?: hubWords?.let(RestartRowLine::HubWords)
                ?: RestartRowLine.Words(R.string.restart_all_skip_other)
        }
        SessionRestartStatuses.FAILED -> RESTART_FAILED_WORDS[gate]?.let { RestartRowLine.Words(it) }
            ?: hubWords?.let(RestartRowLine::HubWords)
        else -> null
    }
}

/** The status of a row in words; null for a status this version has no label for. */
@StringRes
internal fun restartStatusLabel(status: String): Int? = when (status) {
    SessionRestartStatuses.QUEUED -> R.string.restart_all_status_queued
    SessionRestartStatuses.ENDING -> R.string.restart_all_status_ending
    SessionRestartStatuses.RESUMING -> R.string.restart_all_status_resuming
    SessionRestartStatuses.RESTARTED -> R.string.restart_all_status_restarted
    SessionRestartStatuses.SKIPPED -> R.string.restart_all_status_skipped
    SessionRestartStatuses.FAILED -> R.string.restart_all_status_failed
    else -> null
}

/**
 * How a row is coloured: a failure in the red of a tool that failed, a
 * restart that happened in green, the session being ended or opened again in
 * the foreground, everything else (skips, `over_cap` included) in the hint
 * colour — a session left alone is not an error.
 */
internal fun restartRowTone(result: SessionRestartRunResult): RestartRowTone = when {
    result.gate == SessionRestartCodes.PERMISSION_NEEDED -> RestartRowTone.SKIPPED
    result.status == SessionRestartStatuses.FAILED -> RestartRowTone.FAILED
    result.status == SessionRestartStatuses.RESTARTED -> RestartRowTone.RESTARTED
    result.status == SessionRestartStatuses.ENDING || result.status == SessionRestartStatuses.RESUMING -> RestartRowTone.WORKING
    else -> RestartRowTone.SKIPPED
}

/** The dialog's one line of progress: it is starting, how far it is, and which session it is on. */
sealed interface RestartProgressLine {
    /** No run has been read yet: the ask is on its way. */
    data object Starting : RestartProgressLine

    /** `done/total`, with the session whose process is being ended or opened again named. */
    data class Current(val done: Int, val total: Int, val sessionId: String) : RestartProgressLine

    /** `done/total`, between two sessions. */
    data class Count(val done: Int, val total: Int) : RestartProgressLine
}

/** What the dialog's live region says (web `progressLine`). */
internal fun restartProgressLine(run: SessionRestartRun?): RestartProgressLine {
    if (run == null) return RestartProgressLine.Starting
    val current = run.current ?: return RestartProgressLine.Count(run.done, run.total)
    return RestartProgressLine.Current(run.done, run.total, current.sessionId)
}

// ------------------------------------------------------------ the plan --
//
// What a run *would* do, before anyone presses the button (`dryRun`, web
// `settings.machines.restartAll.plan.*`). The confirm reads the hub's own
// numbers: the count of online sessions a page happens to hold is not the count
// a run restarts, and a confirm that promised the larger one was wrong about
// every session a restart leaves alone (2026-12-11 audit, R-14/C5).

/** One gate of the plan's line: how many sessions it left alone, and the words for it. */
internal data class RestartPlanReason(
    val count: Int,
    @StringRes val words: Int,
    /** The one reason that names a machine (`permission_needed`), which the line fills with a stand-in. */
    val namesMachine: Boolean = false,
)

/**
 * The gates that leave the most sessions alone, biggest first, at most [limit]
 * (web `planReasons`): "11 of 82" without a reason reads as a bug. A gate this
 * version has no words for is left out rather than shown as its code — the
 * count line still says how many are left alone, and a code is not a sentence
 * in the operator's language.
 */
internal fun restartPlanReasons(byReason: Map<String, Int>, limit: Int = 3): List<RestartPlanReason> =
    byReason.entries
        .mapNotNull { (reason, count) ->
            val words = restartPlanReasonWords(reason) ?: return@mapNotNull null
            if (count <= 0) null else RestartPlanReason(
                count = count,
                words = words,
                namesMachine = reason == SessionRestartCodes.PERMISSION_NEEDED,
            )
        }
        .sortedByDescending { it.count }
        .take(limit)

/**
 * The words of one skip reason — the same table a run's row reads
 * ([RESTART_SKIP_WORDS]), which is why a reason cannot be said one way in the
 * confirm and another in the run. Null for a reason this version has not
 * learned.
 */
@StringRes
internal fun restartPlanReasonWords(reason: String): Int? =
    RESTART_SKIP_WORDS[reason] ?: when (reason) {
        // Not a failure and not in the skip table (a run's row says it with the machine's own name): a plan can leave a
        // session alone for it too, and the confirm's line says it with a stand-in for the machine.
        SessionRestartCodes.PERMISSION_NEEDED -> R.string.restart_all_skip_permission_needed
        else -> null
    }

/**
 * What a stale background-job record's clear came to, said next to the list it
 * was pressed in (web `settings.machines.restartAll.staleJobs.*`). `changed` is
 * not a failure: the hub holds a different record now, and the plan has just
 * been read again under the sentence.
 */
@StringRes
internal fun restartMeterClearWords(clear: RestartMeterClear): Int = when (clear.outcome) {
    RestartMeterOutcome.CLEARED -> R.string.restart_all_stale_cleared
    RestartMeterOutcome.CHANGED -> R.string.restart_all_stale_changed
    RestartMeterOutcome.FAILED -> R.string.restart_all_stale_failed
}
