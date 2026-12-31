import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { getSessionTitle } from '@hapi/protocol/sessionTitle'
import type {
    StorageCleanupRequest,
    StorageCleanupStatus,
    StorageUsageResponse,
    StorageUsageSession
} from '@hapi/protocol/apiTypes'
import type { Store } from '../store'
import type { Session, SyncEngine } from './syncEngine'

const DAY_MS = 24 * 60 * 60 * 1000
// Each row can cost a disk read, so a large page would block the hub for seconds.
const SCAN_PAGE_SIZE = 100
const SESSION_BATCH_SIZE = 500
const SCAN_MAX_AGE_MS = 10 * 60_000

/**
 * Agent output does not move updatedAt, and activeAt is out of date for a
 * session that was running when the hub stopped, so the newest message counts too.
 */
function lastUsedAt(session: Session, newestMessageAt: number): number {
    return Math.max(session.updatedAt, session.activeAt, newestMessageAt)
}

function isDeletable(session: Session, hasPendingWork: boolean): boolean {
    return !session.active
        && !session.pinned
        && !session.globalPinned
        && session.metadata?.lifecycleState === 'archived'
        && !hasPendingWork
}

/**
 * Message sizes and clean-up of old sessions. Both run in the background and
 * give other clients a turn between steps, because SQLite calls block the event loop.
 */
export class StorageUsageService {
    private measured: Map<string, { bytes: number; newestMessageAt: number }> | null = null
    private scan: StorageUsageResponse['scan'] = 'done'
    private scanFinishedAt = 0
    private cleanup: StorageCleanupStatus | null = null

    constructor(private readonly store: Store) {}

    getUsage(engine: SyncEngine, namespace: string): Pick<StorageUsageResponse, 'scan' | 'sessions' | 'cleanup'> {
        if (this.scan !== 'running' && Date.now() - this.scanFinishedAt > SCAN_MAX_AGE_MS) {
            this.scan = 'running'
            void this.measure(engine, namespace)
        }
        return { scan: this.scan, sessions: this.listSessions(engine, namespace), cleanup: this.cleanup }
    }

    /** Returns null when a clean-up is already running. */
    startCleanup(engine: SyncEngine, namespace: string, request: StorageCleanupRequest): StorageCleanupStatus | null {
        if (this.cleanup?.running) return null
        const confirmed = new Set(request.sessionIds)
        const ids = engine.getSessionsByNamespace(namespace).map(({ id }) => id).filter((id) => confirmed.has(id))
        this.cleanup = { running: true, total: ids.length, deleted: 0, failed: [] }
        void this.deleteSessions(engine, ids, Date.now() - request.olderThanDays * DAY_MS, this.cleanup)
        return this.cleanup
    }

    /** Both preview and deletion must use live job and schedule state, not the size scan. */
    private sessionsWithPendingWork(engine: SyncEngine, ids: string[]): Set<string> {
        const pending = new Set<string>()
        for (let i = 0; i < ids.length; i += SESSION_BATCH_SIZE) {
            const batch = ids.slice(i, i + SESSION_BATCH_SIZE)
            for (const id of engine.getPrimaryAttachedJobsBySessionIds(batch).keys()) pending.add(id)
            for (const id of this.store.messages.getPendingScheduledSessionIds(batch)) pending.add(id)
        }
        return pending
    }

    private async deleteSessions(
        engine: SyncEngine,
        ids: string[],
        lastUsedBefore: number,
        status: StorageCleanupStatus
    ): Promise<void> {
        for (const id of ids) {
            await yieldToEventLoop()
            let title = id
            try {
                // A merge can renumber recent receipts behind the scan cursor.
                // Skip any changed transcript rather than deleting on a stale scan.
                const epoch = this.store.messages.getMessageEpoch(id)
                if (await this.receivedSince(id, lastUsedBefore)) continue
                if (this.store.messages.getMessageEpoch(id) !== epoch) continue
                const session = engine.getSession(id)
                // It may have been used, pinned or deleted since the user confirmed.
                if (
                    !session
                    || !isDeletable(session, this.sessionsWithPendingWork(engine, [id]).has(id))
                    || lastUsedAt(session, this.newestMessageAt(id)) >= lastUsedBefore
                    || (this.store.sessions.getSession(id)?.updatedAt ?? Infinity) >= lastUsedBefore
                ) continue
                title = getSessionTitle(session)
                await engine.deleteSession(id)
                status.deleted += 1
            } catch (error) {
                status.failed.push({ id, title, error: error instanceof Error ? error.message : String(error) })
            }
        }
        status.running = false
    }

    private async measure(engine: SyncEngine, namespace: string): Promise<void> {
        try {
            const measured = new Map<string, { bytes: number; newestMessageAt: number }>()
            for (const { id } of engine.getSessionsByNamespace(namespace)) {
                let bytes = 0
                let afterSeq = -1
                for (;;) {
                    await yieldToEventLoop()
                    const page = this.store.messages.getContentBytesPage(id, afterSeq, SCAN_PAGE_SIZE)
                    if (!page) break
                    bytes += page.bytes
                    afterSeq = page.lastSeq
                }
                measured.set(id, { bytes, newestMessageAt: this.newestMessageAt(id) })
            }
            this.measured = measured
            this.scan = 'done'
        } catch (error) {
            console.error('[Storage] Failed to measure message sizes:', error)
            this.scan = 'failed'
        }
        this.scanFinishedAt = Date.now()
    }

    private newestMessageAt(sessionId: string): number {
        return this.store.messages.getNewestMessagePosition(sessionId)?.at ?? 0
    }

    /**
     * A CLI that was offline can deliver old output late, with its old time. This
     * reads every row, about as much work as the delete that follows, so it also
     * goes in steps. The last step finds no more rows and does not yield after that.
     */
    private async receivedSince(sessionId: string, since: number): Promise<boolean> {
        let afterSeq = -1
        for (;;) {
            const page = this.store.messages.getReceivedAtPage(sessionId, afterSeq, SCAN_PAGE_SIZE)
            if (!page) return false
            if (page.newest >= since) return true
            afterSeq = page.lastSeq
            await yieldToEventLoop()
        }
    }

    private listSessions(engine: SyncEngine, namespace: string): StorageUsageSession[] | null {
        const measured = this.measured
        if (!measured) return null
        const sessions = engine.getSessionsByNamespace(namespace)
        const pending = this.sessionsWithPendingWork(engine, sessions.map(({ id }) => id))
        return sessions.map((session) => {
            const { bytes, newestMessageAt } = measured.get(session.id) ?? { bytes: 0, newestMessageAt: 0 }
            return {
                id: session.id,
                title: getSessionTitle(session),
                agent: session.metadata?.flavor?.trim() || 'unknown',
                active: session.active,
                lastUsedAt: lastUsedAt(session, newestMessageAt),
                bytes,
                deletable: isDeletable(session, pending.has(session.id))
            }
        })
    }
}
