/**
 * `metadata.lifecycleState` vocabulary.
 *
 * Two different liveness signals travel on a Session and they answer
 * different questions (tiann/hapi#1820):
 *
 * - `active` / `activeAt` — **transport** liveness. The CLI socket is
 *   connected and its `session-alive` keepalive is landing. It says nothing
 *   about whether the agent behind that socket is doing, or has recently
 *   done, any work.
 * - `metadata.lifecycleState` — **agent** liveness. `running` while the
 *   session is a live working session, `idle` once the hub has observed
 *   keepalives with no agent progress for the configured window, `archived`
 *   once the session is closed.
 *
 * `idle` is a reversible, non-destructive marker: the session stays `active`
 * (its CLI really is reachable and a turn would be served immediately), it is
 * simply flagged as keepalive-only so operators and the session list can tell
 * a working fleet from a pile of zombies.
 */

export const SESSION_LIFECYCLE_RUNNING = 'running'
export const SESSION_LIFECYCLE_IDLE = 'idle'
export const SESSION_LIFECYCLE_ARCHIVED = 'archived'

/**
 * True for the lifecycle values that mean "a CLI still owns this session".
 *
 * Call sites that used to compare against `'running'` literally must use this
 * instead, otherwise a session that the hub reconciled to `idle` reads as a
 * dead row and becomes eligible for archive-as-stale / migrate-over paths.
 */
export function isLiveLifecycleState(value: unknown): boolean {
    return value === SESSION_LIFECYCLE_RUNNING || value === SESSION_LIFECYCLE_IDLE
}

/**
 * Whether archiving does something for this session. An inactive one with an
 * unconfirmed Codex start has no live lifecycle, but archiving is the only way
 * to confirm that no process is left and make it resumable again.
 */
export function canArchiveSession(session: {
    active: boolean
    metadata?: { lifecycleState?: string; codexResumePending?: unknown } | null
}): boolean {
    return session.active || isLiveLifecycleState(session.metadata?.lifecycleState)
        || Boolean(session.metadata?.codexResumePending)
}

const STARTING_SESSION_WINDOW_MS = 2 * 60_000

/** A spawned session the hub has created whose agent has not connected yet. */
export function isStartingSession(
    session: { active: boolean; createdAt?: number; metadata?: { lifecycleState?: string } | null },
    now: number
): boolean {
    return !session.active
        && !session.metadata?.lifecycleState
        && now - (session.createdAt ?? 0) < STARTING_SESSION_WINDOW_MS
}
