package app.hapi.companion.feature.sessions

import app.hapi.protocol.wire.AttachedJobPrimaryState
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.jobClaim

/**
 * The "in progress" section's buckets — a port of `bucketRunningSessions` /
 * `isPinnedInProgressSession` and of `lib/sessionInProgress.ts` in the web
 * client. Pure Kotlin so JVM tests pin the bucketing semantics without
 * Compose.
 *
 * When "pin in progress" is on, work floats above the directory groups in
 * three buckets: sessions with a running attached job, sessions whose agent
 * is working, sessions waiting on the operator. A session that is merely
 * connected — the socket is up, nothing is being done — never floats: that
 * is not in-progress work (tiann/hapi#1404), and keepalive-idle zombies
 * must not read as a fleet of ready sessions (#1820). Explicit pins stay
 * where pins go.
 */
enum class RunningBucket { JOBS, WORKING, PENDING }

/** Row lists per bucket: the pinned prefix first, then the buckets, then the rest. */
data class SessionBucketsUi(
    val pinned: List<SessionRowUi>,
    val jobs: List<SessionRowUi>,
    val working: List<SessionRowUi>,
    val pending: List<SessionRowUi>,
    /** Sessions that do not float: pinned rows past the prefix, and disconnected ones. */
    val rest: List<SessionRowUi>,
)

object SessionBuckets {

    /** `SESSION_LIFECYCLE_ARCHIVED` (`shared/src/sessionLifecycle.ts`). */
    const val LIFECYCLE_ARCHIVED: String = "archived"

    /** `hasRunningAttachedJob`. */
    fun hasRunningAttachedJob(summary: SessionSummary): Boolean = summary.attachedJob?.isRunning == true

    /**
     * `hasLiveAttachedJob` — the row's job is **still reporting**: work in
     * progress the hub will not let go of. The delete prompt warns with this,
     * not with [hasRunningAttachedJob]: a `running` row past the stale window is
     * a leftover the hub cascades over, and a copy promising a refusal that will
     * not come is worse than none (web `dialog.delete.attachedJob`, whose `409
     * attached_job_running` marks the same split, for a row the list did not show).
     *
     * Read from the row's verdict (`SessionSummary.jobClaim`): the Hub's own answer
     * when the list asked for it (`?jobStates=true`), aged on the Hub's clock
     * ([nowMs]); the shared protocol predicate only when the row carries none. No
     * surface recomputes liveness from a heartbeat any more (2026-12-11 audit, A).
     *
     * `nowMs = null` means this device holds no Hub sample, and then the answer is
     * `false` — **not** `stale`: `jobClaim` refuses to make a claim, and a claim no
     * one made is not the licence an erase needs (see `HubClock.hubNowMs`).
     */
    fun hasLiveAttachedJob(summary: SessionSummary, nowMs: Long?): Boolean =
        summary.jobClaim(nowMs) == AttachedJobPrimaryState.LIVE

    /**
     * `hasUnarchivedJob`: a process can outlive its session. Its meter stays
     * on the project row, but it does not move an archived conversation back
     * among the active ones.
     */
    fun hasUnarchivedJob(summary: SessionSummary): Boolean =
        summary.metadata?.lifecycleState != LIFECYCLE_ARCHIVED && hasRunningAttachedJob(summary)

    /**
     * [hasUnarchivedJob] read live: the meter is still reporting, not a
     * leftover past the stale window, and the session is not archived.
     *
     * This is the list's job exception — the row the empty-stub test lets
     * through, the duplicate the dedup keeps, the idle session the Active lens
     * keeps — and it asks it this way for one reason: a `running` row whose
     * heartbeat stopped is a record the hub cascades over, so keeping a
     * conversation the operator archived, or a "New session" stub, on the
     * strength of it would put something on the list that has no process
     * behind it. That question is the row's verdict ([hasLiveAttachedJob]):
     * the hub's own answer when the list asked for it, the shared protocol
     * predicate otherwise — never this client's own reading of a heartbeat.
     */
    fun hasLiveUnarchivedJob(summary: SessionSummary, nowMs: Long?): Boolean =
        summary.metadata?.lifecycleState != LIFECYCLE_ARCHIVED && hasLiveAttachedJob(summary, nowMs)

    /** `hasInProgressJobSession`: a running job whose supervisor still reports — the row's verdict, not a heartbeat count. */
    fun hasInProgressJobSession(summary: SessionSummary, nowMs: Long?): Boolean =
        hasUnarchivedJob(summary) && hasLiveAttachedJob(summary, nowMs)

    /**
     * `isAgentForegroundThinking`: the hub's `thinking` that belongs in
     * Running. A session waiting on the operator is not thinking for this
     * purpose, whatever the flag says.
     */
    fun isAgentForegroundThinking(summary: SessionSummary): Boolean =
        summary.active && summary.thinking && summary.pendingRequestsCount <= 0

    /** `hasAgentForegroundWork`: agent work for the Running bucket — background tasks, or thinking. */
    fun hasAgentForegroundWork(summary: SessionSummary): Boolean =
        summary.active && (summary.backgroundTaskCount > 0 || isAgentForegroundThinking(summary))

    /** `hasAgentInProgressActivity`: the agent is working, or waiting on the operator. */
    fun hasAgentInProgressActivity(summary: SessionSummary): Boolean =
        summary.active && (hasAgentForegroundWork(summary) || summary.pendingRequestsCount > 0)

    /**
     * `isPinnedInProgressSession` with the preference on "working & pending"
     * (the web's `all`): a live job, or an agent at work or waiting. Quiet
     * connected never floats.
     */
    fun isPinnedInProgressSession(summary: SessionSummary, nowMs: Long?): Boolean =
        hasInProgressJobSession(summary, nowMs) || hasAgentInProgressActivity(summary)

    /**
     * Which bucket a session floats into, or null when it stays where it is:
     * pins keep their pinned section and nothing else floats without work.
     * Operator action outranks the Jobs meter when both apply.
     */
    fun bucketOf(summary: SessionSummary, nowMs: Long?): RunningBucket? {
        if (summary.globalPinned == true || summary.pinned == true) return null
        if (!isPinnedInProgressSession(summary, nowMs)) return null
        val agentWorking = hasAgentForegroundWork(summary)
        val agentPending = summary.active && summary.pendingRequestsCount > 0 && !agentWorking
        return when {
            agentWorking -> RunningBucket.WORKING
            agentPending -> RunningBucket.PENDING
            hasRunningAttachedJob(summary) -> RunningBucket.JOBS
            else -> null
        }
    }

    /**
     * Split the rendered rows (canonical order, pinned prefix first — the sort
     * contract) into the pinned section, the in-progress buckets, and the
     * rest. Order-preserving: the canonical Android sort already orders the
     * rows, so within-bucket order follows it.
     */
    fun bucketSessionRows(rows: List<SessionRowUi>, nowMs: () -> Long?): SessionBucketsUi {
        val pinned = rows.takeWhile { it.summary.globalPinned == true || it.summary.pinned == true }
        val jobs = mutableListOf<SessionRowUi>()
        val working = mutableListOf<SessionRowUi>()
        val pending = mutableListOf<SessionRowUi>()
        val rest = mutableListOf<SessionRowUi>()
        for (row in rows.drop(pinned.size)) {
            when (bucketOf(row.summary, nowMs())) {
                RunningBucket.JOBS -> jobs += row
                RunningBucket.WORKING -> working += row
                RunningBucket.PENDING -> pending += row
                null -> rest += row
            }
        }
        return SessionBucketsUi(pinned = pinned, jobs = jobs, working = working, pending = pending, rest = rest)
    }

    /**
     * Web `actionOnlyGroups` (`SessionList.tsx:2754-2760`): the directory
     * groups of the same corpus the list groups, minus the ones still drawn —
     * a project whose every session floated to the pinned sections keeps a
     * header of its own, so "copy path" and "new session here" stay reachable.
     * Order follows [allGroups], and a group that is back in [visibleKeys]
     * (one session stopped floating, or never floated) is not repeated.
     */
    fun actionOnlyGroups(
        allGroups: List<SessionDirectoryGroups.GroupUi>,
        visibleKeys: Set<String>,
    ): List<SessionDirectoryGroups.GroupUi> = allGroups.filter { it.key !in visibleKeys }
}

/**
 * The list's REST fallback while the SSE pipe is down (web `eagerRefetchInterval`
 * in `web/src/hooks/queries/useSessions.ts`, which the web only lets fall to its
 * fast cadence when no stream is up).
 *
 * SSE is the list's live source: one page's list is patched sub-second while the
 * stream is up, and a poll on top of it would be a second, slower answer to the
 * same question. With the stream down that answer is all there is — but not at
 * once: an outage shorter than [LIST_FALLBACK_AFTER_MS] is a reconnect, and a
 * list that started polling on every blink would ask four times a minute for
 * data that arrives on its own a second later.
 *
 * The cadence is not fixed either. A session that is connected or thinking is
 * what the list's own spinner is about, and a stale spinner reads as a wrong
 * answer rather than a late one ([LIST_FALLBACK_ACTIVE_POLL_MS]); a list with
 * nothing under way is only a freshness floor ([LIST_FALLBACK_IDLE_POLL_MS]).
 * Nothing here runs in the background: a hidden page has no one reading its
 * spinner (web: `refetchIntervalInBackground` is off).
 */
object SessionListFallbackPoll {

    /** How long the stream may be out before the list starts asking by itself. */
    const val LIST_FALLBACK_AFTER_MS: Long = 30_000L

    /** The cadence while a session is connected or thinking: the spinner must be trustworthy. */
    const val LIST_FALLBACK_ACTIVE_POLL_MS: Long = 5_000L

    /** The cadence for a list with nothing under way: a freshness floor, no more. */
    const val LIST_FALLBACK_IDLE_POLL_MS: Long = 15_000L

    /**
     * Whether the list should be polling at all: the page is open and in front
     * of the operator, the stream is not carrying anything, and the outage has
     * outlived [LIST_FALLBACK_AFTER_MS]. A stream that comes back ends the
     * polling there and then.
     */
    fun shouldPoll(
        screenActive: Boolean,
        foreground: Boolean,
        connected: Boolean,
        outageStartedAtMs: Long?,
        nowMs: Long,
    ): Boolean {
        if (!screenActive || !foreground || connected) return false
        val startedAt = outageStartedAtMs ?: return false
        return nowMs - startedAt >= LIST_FALLBACK_AFTER_MS
    }

    /** How long one poll interval lasts for these rows: fast while anything is up to something, slow otherwise. */
    fun intervalFor(sessions: List<SessionSummary>): Long =
        if (sessions.any { it.active || it.thinking }) LIST_FALLBACK_ACTIVE_POLL_MS else LIST_FALLBACK_IDLE_POLL_MS
}
