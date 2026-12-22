import Foundation

/// `metadata.lifecycleState` vocabulary (`shared/src/sessionLifecycle.ts`).
public enum SessionLifecycle {
    public static let running = "running"
    public static let idle = "idle"
    public static let archived = "archived"

    /// True for lifecycle states that mean a CLI/runner still owns the session.
    public static func isLive(_ value: String?) -> Bool {
        value == running || value == idle
    }
}

public extension SessionSummary {
    /// A spawned session the hub created whose agent has not connected yet
    /// (web `STARTING_MEMBER_WINDOW_MS`, 2 minutes).
    static let startingMemberWindowMs = 2 * 60 * 1000

    /// Same liveness the hub archive route accepts (`web/src/components/ProjectGroupRow.tsx`).
    var isArchivable: Bool {
        active
            || SessionLifecycle.isLive(metadata?.lifecycleState)
            || metadata?.archiveCleanupUnconfirmed == true
    }

    /// True when the hub created the row recently and its agent has not connected yet.
    func isStarting(nowMs: Int) -> Bool {
        !active
            && metadata?.lifecycleState == nil
            && nowMs - (createdAt ?? 0) < Self.startingMemberWindowMs
    }

    /// Agent foreground work (`web/src/lib/sessionInProgress.ts` `hasAgentForegroundWork`).
    var hasAgentForegroundWork: Bool {
        guard active else { return false }
        if backgroundTaskCount > 0 { return true }
        return thinking && pendingRequestsCount == 0
    }

    /// Running attached job on an unarchived session (`web/src/lib/sessionInProgress.ts`).
    var hasUnarchivedRunningJob: Bool {
        metadata?.lifecycleState != SessionLifecycle.archived && attachedJob?.isRunning == true
    }

    /// Fresh (non-stale) running attached job on an unarchived session
    /// (`web/src/lib/sessionInProgress.ts` `hasInProgressJobSession`).
    func hasInProgressJob(nowMs: Int) -> Bool {
        guard hasUnarchivedRunningJob, let job = attachedJob else { return false }
        return nowMs - job.effectiveHeartbeatAt <= AttachedJob.staleAfterMs
    }
}
