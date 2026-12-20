/**
 * True while an OpenCode rewind owns the transcript without a settled
 * outcome: the hub has reserved the operation (before the CLI RPC), prepared
 * it natively, or lost track of its outcome. Backfilled tool calls must not
 * be stored in this window — the changed transcript fails the reservation's
 * source-hash/max-seq check when preparation reports.
 */
export function isOpenCodeRewindPending(metadata: unknown): boolean {
    const phase = (metadata as { opencodeRewind?: { phase?: string } } | null | undefined)?.opencodeRewind?.phase
    return phase === 'reserved' || phase === 'prepared' || phase === 'unknown'
}