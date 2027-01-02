/**
 * Placement memory for steered queue rows whose runtime confirms only at turn
 * end.
 *
 * `SyncEngine.steerQueuedMessage` answers `{ steered: true }` at the earliest
 * hub-observable "the CLI wrote the request to the agent" moment. For a flavor
 * whose steers are confirmed only at turn end that is the right anchor for the
 * row's `invoked_at`: the runtime never echoes steers, so the
 * `messages-consumed` confirmation only arrives at turn end and a
 * confirmation-time stamp lands the steered bubble below the reply it caused.
 *
 * The map is in-memory and self-healing: a lost confirmation (hub restart, CLI
 * crash) falls back to `Date.now()`, every cleanup path (requeue,
 * indeterminate, session end) forgets its entries, and entries older than
 * {@link STEER_SENT_AT_TTL_MS} are swept whenever the map is touched, so it
 * cannot grow without limit.
 */

const STEER_SENT_AT_TTL_MS = 60 * 60 * 1000

const steerSentAt = new Map<string, Map<string, number>>()

/** Remember when the steer request was written for `(sessionId, localId)`. */
export function rememberSteerSentAt(sessionId: string, localId: string, at: number = Date.now()): void {
    sweepExpired(at)
    let entries = steerSentAt.get(sessionId)
    if (!entries) {
        entries = new Map()
        steerSentAt.set(sessionId, entries)
    }
    entries.set(localId, at)
}

/**
 * Return the remembered send time and forget the entry — a send time anchors
 * one confirmation only.
 */
export function takeSteerSentAt(sessionId: string, localId: string): number | undefined {
    sweepExpired(Date.now())
    const at = steerSentAt.get(sessionId)?.get(localId)
    forgetSteerSentAt(sessionId, [localId])
    return at
}

/** Forget entries the row's recovery paths requeue or hold for Retry/Cancel. */
export function forgetSteerSentAt(sessionId: string, localIds: readonly string[]): void {
    const entries = steerSentAt.get(sessionId)
    if (!entries) return
    for (const localId of localIds) entries.delete(localId)
    if (entries.size === 0) steerSentAt.delete(sessionId)
}

/** Drop every entry for a session (session end). */
export function forgetSessionSteerSentAt(sessionId: string): void {
    steerSentAt.delete(sessionId)
}

function sweepExpired(at: number): void {
    for (const [sessionId, entries] of steerSentAt) {
        for (const [localId, sentAt] of entries) {
            if (at - sentAt >= STEER_SENT_AT_TTL_MS) entries.delete(localId)
        }
        if (entries.size === 0) steerSentAt.delete(sessionId)
    }
}
