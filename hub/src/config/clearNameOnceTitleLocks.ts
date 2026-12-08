/**
 * Drop stale name_once padlocks when the hub policy is allow_rename.
 * Idempotent: user/legacy locks are preserved. Safe to run on every
 * allow_rename PUT and on hub startup after a interrupted policy switch (#2831).
 */

type TitleLockMeta = {
    titleLocked?: boolean
    titleLockSource?: string
} | null | undefined

type SessionLike = {
    id: string
    metadata?: TitleLockMeta
}

export async function clearNameOnceTitleLocks(
    sessions: Iterable<SessionLike>,
    unlock: (sessionId: string) => Promise<void>
): Promise<number> {
    let cleared = 0
    for (const session of sessions) {
        const meta = session.metadata
        if (meta?.titleLocked === true && meta.titleLockSource === 'name_once') {
            await unlock(session.id)
            cleared += 1
        }
    }
    return cleared
}
