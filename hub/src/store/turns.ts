import type { Database } from 'bun:sqlite'

/**
 * Owning temporal invariant for blocker provenance (#2967): evidence must not
 * postdate the subject it validates. Every confirm/delivery/start bound should
 * go through this (or the SQL `<=` mirror) — do not add a fifth inline site.
 */
export function evidenceNotAfter(evidenceAt: number, subjectAt: number): boolean {
    return evidenceAt <= subjectAt
}

/** Why a turn stopped: the agent went idle, the session ended, its keepalives
 *  stopped, or the hub restarted while it was open. */
export type SessionTurnEndReason = 'idle' | 'session_end' | 'expired' | 'hub_restart'

/** What started a turn: a prompt sent through the hub, the agent reporting
 *  that it is thinking (e.g. a prompt typed in a local terminal), or a
 *  session patch. */
export type SessionTurnTrigger = 'hub_prompt' | 'agent' | 'patch'

export type SessionTurn = {
    id: number
    sessionId: string
    namespace: string
    startedAt: number
    endedAt: number | null
    endReason: SessionTurnEndReason | null
    trigger: SessionTurnTrigger
}

type SessionTurnRow = {
    id: number
    session_id: string
    namespace: string
    started_at: number
    ended_at: number | null
    end_reason: SessionTurnEndReason | null
    started_by: SessionTurnTrigger
}

function toSessionTurn(row: SessionTurnRow): SessionTurn {
    return {
        id: row.id,
        sessionId: row.session_id,
        namespace: row.namespace,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        endReason: row.end_reason,
        trigger: row.started_by
    }
}

/** Opens a turn unless one is already open for the session. */
export function openSessionTurn(
    db: Database,
    sessionId: string,
    namespace: string,
    startedAt: number,
    trigger: SessionTurnTrigger
): boolean {
    // agent/patch start as confirmed execution; hub_prompt waits for CLI
    // thinking confirm or closes with only durable delivery evidence (#2967).
    const confirmedAt = trigger === 'hub_prompt' ? null : startedAt
    const result = db.prepare(`
        INSERT OR IGNORE INTO session_turns (session_id, namespace, started_at, started_by, confirmed_at)
        VALUES (?, ?, ?, ?, ?)
    `).run(sessionId, namespace, startedAt, trigger, confirmedAt)
    return result.changes > 0
}

/** Closes the session's open turn, never before it started. */
export function closeSessionTurn(db: Database, sessionId: string, endedAt: number, reason: SessionTurnEndReason): boolean {
    const result = db.prepare(`
        UPDATE session_turns
        SET ended_at = MAX(started_at, ?), end_reason = ?
        WHERE session_id = ? AND ended_at IS NULL
    `).run(endedAt, reason, sessionId)
    return result.changes > 0
}

/**
 * Closes turns left open by a previous hub process. Nobody knows when they
 * really ended, so each ends at its session's newest message, which is the
 * last sign of the agent working that survived the restart. Until
 * `now + recoveryWindowMs` the agent can still continue the turn (see
 * `resumeInterruptedSessionTurn`); that deadline counts from the restart, not
 * from the newest message, which may be long before it.
 *
 * @returns the ids of the sessions whose turns were closed.
 */
export function closeDanglingSessionTurns(db: Database, now: number, recoveryWindowMs: number): string[] {
    const rows = db.prepare(`
        UPDATE session_turns
        SET ended_at = MAX(started_at, MIN(?, COALESCE((
                SELECT MAX(COALESCE(m.invoked_at, m.created_at))
                FROM messages m
                WHERE m.session_id = session_turns.session_id
            ), started_at))),
            end_reason = 'hub_restart',
            recover_until = ?
        WHERE ended_at IS NULL
        RETURNING session_id
    `).all(now, now + recoveryWindowMs) as Array<{ session_id: string }>
    return rows.map((row) => row.session_id)
}

/**
 * Reopens the session's turn a restart interrupted, so the agent carrying on
 * with it doesn't split it in two. Only before its recovery deadline, and
 * only while it is still the session's latest turn.
 */
export function resumeInterruptedSessionTurn(db: Database, sessionId: string, now: number): boolean {
    const result = db.prepare(`
        UPDATE session_turns
        SET ended_at = NULL, end_reason = NULL, recover_until = NULL
        WHERE id = (
                SELECT id FROM session_turns
                WHERE session_id = ?
                ORDER BY started_at DESC, id DESC
                LIMIT 1
            )
            AND recover_until >= ?
    `).run(sessionId, now)
    return result.changes > 0
}

/** The agent was seen idle or got a new prompt: the interrupted turn is over for good. */
export function abandonSessionTurnRecovery(db: Database, sessionId: string): void {
    db.prepare('UPDATE session_turns SET recover_until = NULL WHERE session_id = ? AND recover_until IS NOT NULL').run(sessionId)
}

/** Turns in `namespace` that overlap [since, until), oldest first. */
export function listSessionTurns(db: Database, namespace: string, since: number, until: number): SessionTurn[] {
    const rows = db.prepare(`
        SELECT id, session_id, namespace, started_at, ended_at, end_reason, started_by
        FROM session_turns
        WHERE namespace = ?
          AND started_at < ?
          AND (ended_at IS NULL OR ended_at > ?)
        ORDER BY started_at, id
    `).all(namespace, until, since) as SessionTurnRow[]
    return rows.map(toSessionTurn)
}

/**
 * True when this session opened a turn at or after `atOrAfter` (hub clock).
 * Prefer {@link sessionHadProvenanceTurnForCompletion} for blocker clearance.
 */
export function sessionHadTurnStartingAtOrAfter(
    db: Database,
    sessionId: string,
    atOrAfter: number
): boolean {
    const row = db.prepare(`
        SELECT 1 AS ok
        FROM session_turns
        WHERE session_id = ?
          AND started_at >= ?
        LIMIT 1
    `).get(sessionId, atOrAfter) as { ok: number } | null
    return row != null
}

/**
 * Record confirmation time on an open hub-queued prompt turn.
 * Keeps `started_by = hub_prompt` so the activity API still shows who
 * opened the turn; only {@link confirmedAt} changes (#2967).
 */
export function confirmOpenHubPromptTurn(
    db: Database,
    sessionId: string,
    confirmedAt: number
): boolean {
    const result = db.prepare(`
        UPDATE session_turns
        SET confirmed_at = ?
        WHERE session_id = ?
          AND ended_at IS NULL
          AND started_by = 'hub_prompt'
          AND confirmed_at IS NULL
    `).run(confirmedAt, sessionId)
    return result.changes > 0
}

/**
 * Work-provenance for a peer completion: a turn that could have produced it.
 *
 * Accepts:
 * - a *closed* turn with {@link confirmed_at} predating the completion and
 *   linked to the completion message via `messages.received_at` (any
 *   started_by, including confirmed hub_prompt - enqueue alone is not
 *   confirmation; an open later turn cannot clear a delayed done)
 * - a closed `hub_prompt` with durable delivery bound to that turn (thinking
 *   heartbeat dropped); delivery may precede the wait when the turn overlaps it
 *
 * Accepts turn windows:
 * - a turn that started at/after the wait and at/before the completion arrival
 * - a turn already running when the wait began that was still open past the wait
 *
 * Identity-binding to the subject footer:
 * - {@link completionAuthorAt} must be at/after `started_at` so a later turn
 *   cannot validate an older delayed done (#2967)
 * - confirm path also requires a message with `created_at = completionAuthorAt`
 *   whose hub `received_at` is at/after confirm
 *
 * Rejects a turn that only starts *after* the completion was ingested (e.g.
 * queued prompt after a replayed done) - that is not work that produced the
 * footer (#2967). Evidence must bind to the subject completion, not merely
 * to "some activity after the wait."
 */
export function sessionHadProvenanceTurnForCompletion(
    db: Database,
    sessionId: string,
    waitHubAt: number,
    completionHubAt: number,
    completionAuthorAt: number
): boolean {
    const row = db.prepare(`
        SELECT 1 AS ok
        FROM session_turns
        WHERE session_id = ?
          AND started_at <= ?
          AND started_at <= ?
          AND (
            (started_at >= ? AND started_at <= ?)
            OR (
              started_at < ?
              AND (ended_at IS NULL OR ended_at > ?)
            )
          )
          AND (
            (
              -- Confirmed turn must be closed and linked to the completion
              -- message (hub received_at). Open later turns cannot validate a
              -- delayed done via timestamps alone (#2967).
              confirmed_at IS NOT NULL
              AND ended_at IS NOT NULL
              AND confirmed_at <= ?
              AND confirmed_at <= ?
              AND EXISTS (
                SELECT 1 FROM messages f
                WHERE f.session_id = session_turns.session_id
                  AND f.created_at = ?
                  AND f.received_at IS NOT NULL
                  AND f.received_at >= session_turns.started_at
                  AND confirmed_at <= f.received_at
              )
            )
            OR (
              -- Closed hub_prompt with delivery bound to THIS turn window.
              -- Cap invoked_at at ended_at so a cancelled turn cannot borrow
              -- a later prompt's delivery before that turn closes (#2967).
              -- Cap at completionAuthorAt so queue/delivery after the footer
              -- was written cannot validate a delayed done (#2967).
              -- Delivery may precede waitHub when the turn overlaps the wait;
              -- ended_at may be after the footer.
              -- Merge may clear local_id while keeping agent_delivered = 1.
              started_by = 'hub_prompt'
              AND ended_at IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM messages m
                WHERE m.session_id = session_turns.session_id
                  AND m.invoked_at IS NOT NULL
                  AND (
                    (
                      m.local_id IS NOT NULL
                      AND COALESCE(m.agent_delivered, 1) != 0
                    )
                    OR m.agent_delivered = 1
                  )
                  AND m.invoked_at >= session_turns.started_at
                  AND m.invoked_at <= session_turns.ended_at
                  AND m.invoked_at <= ?
                  AND m.invoked_at <= ?
              )
            )
          )
        LIMIT 1
    `).get(
        sessionId,
        completionHubAt,
        completionAuthorAt,
        waitHubAt,
        completionHubAt,
        waitHubAt,
        waitHubAt,
        completionHubAt,
        completionAuthorAt,
        completionAuthorAt,
        completionHubAt,
        completionAuthorAt
    ) as { ok: number } | null
    return row != null
}

/** Moves a merged session's turns to the session that replaces it. */
export function transferSessionTurns(db: Database, fromSessionId: string, toSessionId: string, now: number): void {
    if (fromSessionId === toSessionId) return

    db.transaction(() => {
        // Only one turn per session may be open; the destination's wins.
        db.prepare(`
            UPDATE session_turns
            SET ended_at = MAX(started_at, ?), end_reason = 'session_end'
            WHERE session_id = ? AND ended_at IS NULL
              AND EXISTS (SELECT 1 FROM session_turns WHERE session_id = ? AND ended_at IS NULL)
        `).run(now, fromSessionId, toSessionId)
        db.prepare('UPDATE session_turns SET session_id = ? WHERE session_id = ?').run(toSessionId, fromSessionId)
    })()
}
