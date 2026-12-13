package app.hapi.protocol.wire

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/**
 * Restarting sessions in place (`hub/src/web/routes/sessions.ts` +
 * `hub/src/web/routes/maintenance.ts`, 2026-12-10): the hub ends a session's
 * process and opens it again in a process of the build its machine's runner
 * starts now. One session at a time, or many as a run the hub carries out in
 * its own process — the client only says what it wants restarted and asks how
 * it goes.
 *
 * The web twin is `web/src/api/client.ts` (`SessionRestartRequest` …
 * `SessionRestartRunStarted`) and `web/src/hooks/useSessionRestartAll.ts`; the
 * words a p6p page says of a run come from the codes below.
 */

/** `POST /api/sessions/:id/restart` body. */
@Serializable
data class SessionRestartRequest(
    /** End a turn in flight and restart anyway; off unless the operator asked for it. */
    val includeBusy: Boolean? = null,
    /** The permission mode the restarted process comes back in. */
    val permissionMode: String? = null,
)

/**
 * What a restart of one session came to: restarted, or left alone with the
 * hub's reason. The route answers 200 for `restarted`/`skipped` and a refusal
 * status for a restart it would not take ([ApiErrorCodes] in the data layer);
 * `outcome: failed` is a 502.
 */
@Serializable
data class SessionRestartResponse(
    val ok: Boolean = false,
    /** [SessionRestartOutcomes.RESTARTED], [SessionRestartOutcomes.SKIPPED] or [SessionRestartOutcomes.FAILED]. */
    val outcome: String = SessionRestartOutcomes.SKIPPED,
    /** The hub's own words for a skip or a failure. */
    val reason: String? = null,
    /** The hub's stable discriminator, which is what a page can say in its own language. */
    val code: String? = null,
    val ms: Long? = null,
    val beforeHostPid: Long? = null,
    val afterHostPid: Long? = null,
)

/** One session of a restart-all run, as the run reports it. */
@Serializable
data class SessionRestartRunResult(
    val sessionId: String,
    val machineId: String = "",
    val flavor: String = "",
    /** [SessionRestartStatuses.QUEUED] … [SessionRestartStatuses.FAILED]. */
    val status: String = SessionRestartStatuses.QUEUED,
    /** The hub's own words for a skip or a failure; [code] is what the page can say in its language. */
    val reason: String? = null,
    val code: String? = null,
    val ms: Long? = null,
    val beforeHostPid: Long? = null,
    val afterHostPid: Long? = null,
) {
    /**
     * The hub's code of a session left alone: the code it gave when it ran the
     * restart, or — for a session the plan left alone before the run started —
     * the gate it named as the reason, which is the same word (web `gateOf`).
     */
    val gate: String? get() = code ?: reason
}

/** A restart of many sessions, run in the hub's own process ([SessionRestartRunStates.RUNNING] is the one to watch). */
@Serializable
data class SessionRestartRun(
    val runId: String,
    val state: String = SessionRestartRunStates.RUNNING,
    val total: Int = 0,
    val done: Int = 0,
    val startedAt: Long = 0,
    val finishedAt: Long? = null,
    val results: List<SessionRestartRunResult> = emptyList(),
) {
    /** A run the page keeps asking about. */
    val isRunning: Boolean get() = state == SessionRestartRunStates.RUNNING

    /** The session whose process is being ended or opened again right now. */
    val current: SessionRestartRunResult?
        get() = results.firstOrNull {
            it.status == SessionRestartStatuses.ENDING || it.status == SessionRestartStatuses.RESUMING
        }

    /** The sessions that failed: the only ones a retry names. */
    val failed: List<SessionRestartRunResult>
        get() = results.filter { it.status == SessionRestartStatuses.FAILED }
}

/** What a restart-all asks of the hub: everything it would restart, or only these machines / sessions. */
@Serializable
data class SessionRestartAllRequest(
    val machineIds: List<String>? = null,
    val sessionIds: List<String>? = null,
    val includeBusy: Boolean? = null,
    /** Answer the plan and start nothing. */
    val dryRun: Boolean? = null,
)

/**
 * One `session_jobs` row a plan named as stale: the row still says `running`
 * while the supervisor that owns it stopped reporting. Nothing is under way —
 * the restart is not held back by it — but a restart does not clear it either,
 * so the confirm offers to, and the offer needs the whole record rather than a
 * count (web `SessionRestartStaleJob`, 2026-12-11 audit I-4).
 *
 * The four fields are exactly what `POST /api/sessions/:id/jobs/:jobKey/clear-stale`
 * compares with the row it holds, and the hub answers `409 job_changed` rather
 * than removing a record nobody confirmed.
 */
@Serializable
data class SessionRestartStaleJob(
    val sessionId: String,
    /** The job's key, as the clear takes it in its path. */
    val jobKey: String,
    /**
     * The generation the key belongs to; absent when the row was written
     * without one (the hub's `StaleJobMeter.runId` is optional). The clear then
     * names none either, and a hub that does have a generation refuses a caller
     * that has none rather than removing another run's meter.
     */
    val runId: String? = null,
    val startedAt: Long,
    val heartbeatAt: Long,
)

/**
 * What a dry run answered: the plan itself, and the counts a confirm reads.
 * The hub answers `{ plan, counts }` (200) and starts nothing.
 */
@Serializable
data class SessionRestartDryRun(
    val plan: SessionRestartPlan? = null,
    val counts: SessionRestartPlanCounts = SessionRestartPlanCounts(),
)

/**
 * The hub's plan for one ask (`hub/src/sync/restartPlan.ts` `RestartPlan`):
 * every session it looked at, queued or skipped, and the cap it applied — a
 * decision table, not an action.
 */
@Serializable
data class SessionRestartPlan(
    val candidates: List<SessionRestartCandidate> = emptyList(),
    val decisions: List<SessionRestartDecision> = emptyList(),
    /** Some queued session fell past the cap; `decisions` still carries it, as `over_cap`. */
    val truncated: Boolean = false,
)

/** One session the plan would open again, and the build its machine was of when it was planned. */
@Serializable
data class SessionRestartCandidate(
    val sessionId: String,
    val machineId: String = "",
    val flavor: String = "",
    val startedCliMtimeMs: Long? = null,
    val activeAt: Long? = null,
    val buildAtStart: Long? = null,
)

/**
 * One session as the plan decided about it. `busyBy` and `jobStale`/`staleJob`
 * ride on a queued row: what a restart would end itself first, and the stale
 * background-job meter it would leave saying `running` afterwards.
 */
@Serializable
data class SessionRestartDecision(
    val sessionId: String,
    val machineId: String = "",
    /** [SessionRestartStatuses.QUEUED] or [SessionRestartStatuses.SKIPPED]. */
    val status: String = SessionRestartStatuses.SKIPPED,
    /** Why the session is left alone (`SessionRestartCodes.SKIP_CODES`). */
    val reason: String? = null,
    /** `thinking` | `requests` | `derived_tool_work` | `session_job`. */
    val busyBy: String? = null,
    val jobStale: Boolean? = null,
    val staleJob: SessionRestartStaleMeter? = null,
)

/**
 * The row as the hub's plan carries it, in the hub's own field names — the
 * `jobKey` it writes, and the `key` a hub of an earlier build wrote (`key` is
 * the row's own name; both are read, as the web reads them).
 */
@Serializable
data class SessionRestartStaleMeter(
    val jobKey: String? = null,
    val key: String? = null,
    val runId: String? = null,
    val startedAt: Long? = null,
    val heartbeatAt: Long? = null,
)

/**
 * The numbers a confirm reads (web `SessionRestartPlanCounts`): how many
 * sessions a run would restart of the ones the plan looked at, how many it
 * leaves alone and why, and how many of the queued ones keep a stale job meter.
 */
@Serializable
data class SessionRestartPlanCounts(
    val total: Int = 0,
    val queued: Int = 0,
    val skipped: Int = 0,
    /** The skip reason (`RestartSkipReason`) and how many sessions it left alone. */
    val byReason: Map<String, Int> = emptyMap(),
    /**
     * Of [queued], how many still show a `running` background job whose
     * supervisor stopped reporting. Null on a hub from before the field: a page
     * that read a missing number as zero would claim there is nothing to say.
     */
    val staleJobs: Int? = null,
    /**
     * The records behind [staleJobs], read off the same dry run's decisions
     * (the hub names them there, one per session) — enough for `clear-stale` to
     * remove exactly what the confirm showed. Empty when the hub counts them
     * but cannot name them, which leaves the confirm the sentence and no button.
     */
    val staleMeters: List<SessionRestartStaleJob> = emptyList(),
) {
    /** The sentence's number of stale meters, or nothing at all when the hub could not say. */
    val staleJobsOrNull: Int? get() = staleJobs ?: staleMeters.size.takeIf { it > 0 }
}

/**
 * The stale meters a plan named, one per session (`staleJobMetersOf` in the
 * web's client): a decision without a usable record is left out rather than
 * guessed at — a clear needs all four fields, and a record this page cannot
 * name is one it will not claim to be able to clear.
 */
fun staleJobMetersOf(plan: SessionRestartPlan?): List<SessionRestartStaleJob> {
    if (plan == null) return emptyList()
    val meters = mutableListOf<SessionRestartStaleJob>()
    for (decision in plan.decisions) {
        val row = decision.staleJob ?: continue
        val jobKey = row.jobKey?.takeIf { it.isNotEmpty() } ?: row.key?.takeIf { it.isNotEmpty() } ?: continue
        val startedAt = row.startedAt ?: continue
        val heartbeatAt = row.heartbeatAt ?: continue
        meters += SessionRestartStaleJob(
            sessionId = decision.sessionId,
            jobKey = jobKey,
            runId = row.runId?.takeIf { it.isNotEmpty() },
            startedAt = startedAt,
            heartbeatAt = heartbeatAt,
        )
    }
    return meters
}

/** The dry run's counts with the records the same answer named, which is what the confirm keeps. */
fun SessionRestartDryRun.countsWithMeters(): SessionRestartPlanCounts {
    val meters = staleJobMetersOf(plan)
    return if (meters.isEmpty()) counts else counts.copy(staleMeters = meters)
}

/** The hub's answer to a restart-all that started (202): the run to watch. */
@Serializable
data class SessionRestartRunStarted(
    val runId: String,
    val status: String = SessionRestartRunStates.RUNNING,
)

/** `GET /api/maintenance/sessions/restart-all` — the run of the moment in the caller's namespace, or null. */
@Serializable
data class SessionRestartCurrentRun(
    val current: SessionRestartRun? = null,
)

/** `POST /api/maintenance/sessions/restart-all/:runId/cancel` — what is in flight finishes, nothing further starts. */
@Serializable
data class SessionRestartCancelResponse(
    val cancelling: Boolean = true,
)

/** The hub's codes and states of a restart, as the page reads them (`RESTART_REFUSED_STATUS`, `RestartSkipReason`). */
object SessionRestartCodes {
    /** 409 of a second restart-all while one is going; its body carries the `runId` to take up. */
    const val RUN_IN_PROGRESS: String = "run_in_progress"

    /** 409 of a cancel whose run came to an end between the click and the ask. */
    const val RUN_NOT_RUNNING: String = "run_not_running"

    /** 404 of a run the hub no longer keeps. */
    const val RUN_NOT_FOUND: String = "run_not_found"

    /** 403 of every maintenance route: restarting everything is the hub owner's call. */
    const val NAMESPACE_FORBIDDEN: String = "namespace_forbidden"

    /** 503 while `HAPI_SESSION_RESTART=off`. */
    const val RESTART_DISABLED: String = "restart_disabled"

    /**
     * A session the plan leaves alone because its machine has not been told
     * yet that the hub may touch the session's files (the ad-hoc Mac's
     * "Documents" gate). Not a failure, and said with the machine's name.
     */
    const val PERMISSION_NEEDED: String = "permission_needed"

    /**
     * The 20 reasons the hub's plan gives for leaving a session as it is
     * (`hub/src/sync/restartPlan.ts` `RestartSkipReason`) — the words a page
     * has for each, and [OTHER] for one it does not know.
     */
    val SKIP_CODES: Set<String> = linkedSetOf(
        "archived",
        "busy_turn",
        "machine_offline",
        "not_dsh",
        "not_runner_started",
        "not_running",
        "runner_not_on_installed_build",
        "session_job_running",
        "stop_in_flight",
        "pty",
        "shared_process",
        "no_resume_target",
        "agent_request_pending",
        "derived_tool_work",
        "history_action_in_flight",
        "archived_fork_pending",
        "opencode_rewind_pending",
        "runner_build_changed",
        "over_cap",
        "not_idle",
    )

    /** A code the page has no words for: the hub's own sentence stands in. */
    const val OTHER: String = "other"

    /** `over_cap` is a plan limit, not a fault: said in the hint colour like a skip, never as a failure. */
    const val OVER_CAP: String = "over_cap"
}

/** The three things a restart of one session comes to (web `SessionRestartResponse['outcome']`). */
object SessionRestartOutcomes {
    const val RESTARTED: String = "restarted"
    const val SKIPPED: String = "skipped"
    const val FAILED: String = "failed"
}

/** Where one session of a run stands (web `SessionRestartRunResult['status']`). */
object SessionRestartStatuses {
    const val QUEUED: String = "queued"
    const val ENDING: String = "ending"
    const val RESUMING: String = "resuming"
    const val RESTARTED: String = "restarted"
    const val SKIPPED: String = "skipped"
    const val FAILED: String = "failed"
}

/** How a run itself ends (web `SessionRestartRun['state']`). */
object SessionRestartRunStates {
    const val RUNNING: String = "running"
    const val DONE: String = "done"
    const val CANCELLED: String = "cancelled"
    const val TIMED_OUT: String = "timed_out"
}

/**
 * The `runId` a "one is already running" refusal points at (`409
 * run_in_progress`), or null when the body says nothing readable: the page
 * takes that run up instead of telling the operator their click failed.
 */
fun sessionRestartRunIdInProgress(body: String?): String? {
    if (body.isNullOrBlank()) return null
    val parsed = try {
        Json.parseToJsonElement(body)
    } catch (_: Exception) {
        return null
    }.objOrNull ?: return null
    return parsed["runId"].stringOrNull?.takeIf { it.isNotEmpty() }
}
