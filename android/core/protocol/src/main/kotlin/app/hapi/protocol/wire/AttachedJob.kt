package app.hapi.protocol.wire

import kotlin.math.roundToInt
import kotlinx.serialization.Serializable

/**
 * What a job projection says about the session's work, as the hub words it
 * (`GET /sessions/:id/jobs`'s `primaryState`, web `AttachedJobPrimaryState`),
 * so a client can choose words rather than compute liveness itself.
 *
 * - [LIVE] — a running job is still reporting: the session is busy and the hub
 *   answers `409 attached_job_running` to a delete.
 * - [STALE] — the projection is a `running` row whose supervisor stopped
 *   reporting: a record that can be removed (`clear-stale`), not work.
 * - [NONE] — there is no running row at all.
 */
enum class AttachedJobPrimaryState(val wire: String) {
    LIVE("live"),
    STALE("stale"),
    NONE("none");

    companion object {
        /**
         * The hub's word as a verdict. A value this client does not know reads
         * [NONE], and so does a hub that sent nothing: neither is a licence to
         * call a row dead, and the hub's own 409 still names what it refuses.
         */
        fun fromWire(raw: String?): AttachedJobPrimaryState =
            entries.firstOrNull { it.wire == raw } ?: NONE
    }
}

/**
 * The word the hub would send about [job] at [nowMs] (web `attachedJobPrimaryState`,
 * `shared/src/sessionJobs.ts`): no row or a terminal row is `none`; a row whose section is
 * still reporting is `live`; anything else still marked `running` is `stale` — a record, not
 * work. The hub sends this on the wire and clients must not recompute it in place of the
 * answer; this exists for the cases where there is no answer in hand (a row learned over SSE,
 * a fixture being checked), and it is pinned to the same golden file as the other two ports
 * (`SessionJobLivenessFixtureTest`).
 */
fun attachedJobPrimaryState(job: AttachedJob?, nowMs: Long): String = attachedJobVerdict(job, nowMs).wire

/**
 * [attachedJobPrimaryState] as the word type rather than as text — the same
 * three answers, one predicate. `shared/src/sessionJobs.ts`'s
 * `attachedJobPrimaryState` is the source of this rule; the string form above
 * and this one are the same function, so no caller has to choose between them.
 */
fun attachedJobVerdict(job: AttachedJob?, nowMs: Long): AttachedJobPrimaryState = when {
    job == null || !job.isRunning -> AttachedJobPrimaryState.NONE
    job.isLiveForSection(nowMs) -> AttachedJobPrimaryState.LIVE
    else -> AttachedJobPrimaryState.STALE
}

/**
 * Session-attached long-running work (tiann/hapi#1404): the primary job on a
 * [SessionSummary], independent of agent `active` / `thinking` — work that
 * outlives the agent. Mirrors `AttachedJobSchema` (`shared/src/schemas.ts`);
 * wake options are ignored on decode. [status] stays a string so a status
 * this client does not know cannot fail the whole list; only [STATUS_RUNNING]
 * is live work.
 */
@Serializable
data class AttachedJob(
    val key: String,
    val label: String,
    val status: String = STATUS_RUNNING,
    val done: Double? = null,
    val total: Double? = null,
    val remaining: Double? = null,
    val unit: String? = null,
    val detail: String? = null,
    /**
     * The supervisor's run generation (`AttachedJobSchema.runId`): what a
     * `DELETE /sessions/:id` 409 names, and what
     * `POST /sessions/:id/jobs/:jobKey/clear-stale` must echo back with
     * [startedAt] and [heartbeatAt] — the hub clears only the exact record
     * the operator confirmed (409 `job_changed` otherwise).
     */
    val runId: String? = null,
    /** In list projections: the newest heartbeat across the session's running jobs. */
    val latestRunningHeartbeatAt: Long? = null,
    val heartbeatAt: Long,
    val startedAt: Long,
    val updatedAt: Long,
) {
    val isRunning: Boolean get() = status == STATUS_RUNNING

    /** No heartbeat for [STALE_AFTER_MS]: the row turns amber but keeps its progress. */
    fun isStale(nowMs: Long): Boolean = isStaleAt(heartbeatAt, nowMs)

    /**
     * Running work whose supervisor still reports — a *live* meter, web
     * `isLiveJob` / `!isAttachedJobStale`: the hub refuses to delete its record
     * (`DELETE .../jobs/:key` 409, and `DELETE /sessions/:id` 409 while it
     * outlives the session). A `running` row past the stale window is a
     * leftover the hub cascades over, not work in progress.
     *
     * This is *this row's own* heartbeat: what the erase of one record asks.
     * For a list projection read [isLiveForSection], whose newest running
     * heartbeat stands for the session's work (web `isAttachedJobLive` reads
     * `latestRunningHeartbeatAt ?? heartbeatAt` the same way).
     */
    fun isLive(nowMs: Long): Boolean = isRunning && !isStale(nowMs)

    /** [isLive] for a list projection: the newest running heartbeat when the hub names it (`isStaleForSection`). */
    fun isLiveForSection(nowMs: Long): Boolean = isRunning && !isStaleForSection(nowMs)

    /** The heartbeat the "in progress" section trusts: the newest running one when the hub names it (`hasInProgressJobSession`). */
    fun isStaleForSection(nowMs: Long): Boolean = isStaleAt(latestRunningHeartbeatAt ?: heartbeatAt, nowMs)

    private fun isStaleAt(heartbeat: Long, nowMs: Long): Boolean = nowMs - heartbeat > STALE_AFTER_MS

    /**
     * Whole percent from `done`/`total`, capped at 100; null without a positive
     * total. `remaining` takes precedence in labels (web
     * `formatAttachedJobProgress`), so callers check it first.
     */
    val percent: Int?
        get() {
            val done = done ?: return null
            val total = total?.takeIf { it > 0 } ?: return null
            return minOf(100, (done / total * 100).roundToInt())
        }

    /**
     * Determinate bar fill in 0..1, or null for an indeterminate bar (web
     * `attachedJobFraction`: `remaining` wins over `done`/`total`).
     */
    val fraction: Float?
        get() {
            val total = total?.takeIf { it > 0 } ?: return null
            val done = remaining?.let { maxOf(0.0, total - it) } ?: done ?: return null
            return (done / total).coerceIn(0.0, 1.0).toFloat()
        }

    companion object {
        const val STATUS_RUNNING: String = "running"

        /** Web `ATTACHED_JOB_STALE_MS`. */
        const val STALE_AFTER_MS: Long = 15 * 60 * 1000L
    }
}

/**
 * Lettered elapsed time for list chrome, at most two units (web
 * `formatCompactElapsed`), never an ETA: seconds under a minute, then
 * minutes, hours with minutes, days with hours.
 */
fun formatCompactElapsed(elapsedMs: Long): String {
    if (elapsedMs <= 0) return "0s"
    val totalSeconds = elapsedMs / 1000
    if (totalSeconds < 60) return "${totalSeconds}s"
    val totalMinutes = totalSeconds / 60
    if (totalMinutes < 60) return "${totalMinutes}m"
    val hours = totalMinutes / 60
    val minutes = totalMinutes % 60
    if (hours < 24) return if (minutes > 0) "${hours}h ${minutes}m" else "${hours}h"
    val days = hours / 24
    val remainingHours = hours % 24
    return if (remainingHours > 0) "${days}d ${remainingHours}h" else "${days}d"
}

/** Progress counts as the hub sent them: integers without a decimal point. */
fun formatJobQuantity(value: Double): String =
    if (value % 1.0 == 0.0 && kotlin.math.abs(value) < 1e15) value.toLong().toString() else value.toString()
