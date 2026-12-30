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

/** The native message a rewind to `localId` starts at, all recorded ones, and those before it. */
export function openCodeRewindNativeMessageIds(
    metadata: {
        opencodeHistoryCheckpoint?: { messageIds: string[]; userMessageIds: string[] } | null
        conversationHistoryIndexes?: Record<string, number> | null
    } | null | undefined,
    localId: string
): { known: ReadonlySet<string>; retained: ReadonlySet<string>; nativeMessageId: string } | null {
    const checkpoint = metadata?.opencodeHistoryCheckpoint
    const index = metadata?.conversationHistoryIndexes?.[localId]
    if (!checkpoint || index === undefined) return null
    const nativeMessageId = checkpoint.userMessageIds[index]
    if (nativeMessageId === undefined) return null
    const boundary = checkpoint.messageIds.indexOf(nativeMessageId)
    if (boundary < 0) return null
    return {
        known: new Set(checkpoint.messageIds),
        retained: new Set(checkpoint.messageIds.slice(0, boundary)),
        nativeMessageId
    }
}
