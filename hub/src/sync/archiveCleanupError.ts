/** Why archive-session-working refused — guides the caller past a useless /abort. */
export type ArchiveWorkingHint = 'turn' | 'waiting' | 'exempt'

function workingMessage(hint: ArchiveWorkingHint | undefined): string {
    if (hint === 'waiting') {
        return 'Session is waiting on external work (metadata.waiting). Clear waiting via MCP session_waiting / CLI when the wait ends, then archive.'
    }
    if (hint === 'exempt') {
        return 'Session is idleReconcileExempt. Remove the exemption when it no longer applies, then archive.'
    }
    return 'Session is still working. Stop the turn first, then archive.'
}

/** Cleanup is unconfirmed; an inactive realtime update does not prove success. */
export class ArchiveCleanupError extends Error {
    readonly status: 409 | 503
    readonly code:
        | 'archive-cleanup-unconfirmed'
        | 'archive-cleanup-unavailable'
        | 'archive-cleanup-timeout'
        | 'archive-session-working'

    constructor(
        reason: 'unconfirmed' | 'unavailable' | 'timeout' | 'working',
        cause?: unknown,
        workingHint?: ArchiveWorkingHint
    ) {
        super(
            reason === 'working'
                ? workingMessage(workingHint)
                : reason === 'timeout'
                    ? 'Timed out waiting for Runner to confirm session cleanup. Cleanup may still be running; retry to verify its result.'
                    : reason === 'unavailable'
                        ? 'Runner did not confirm session cleanup. Reconnect the Runner and retry to verify its result.'
                        : 'Session cleanup is not yet confirmed. Retry after the remaining processes have stopped. If the Runner gave no attempt-scoped answer (unknown / unreachable), POST with confirmUnverified=true to archive the hub row; that override never applies when the Runner reports the worker still alive.',
            { cause }
        )
        this.name = 'ArchiveCleanupError'
        // tiann/hapi#2422: not 504 — Cloudflare Tunnel replaces 502/504 bodies; `code` tells timeout apart.
        this.status = reason === 'unconfirmed' || reason === 'working' ? 409 : 503
        this.code = reason === 'working'
            ? 'archive-session-working'
            : `archive-cleanup-${reason}`
    }
}
