import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { getSessionTitle } from '@hapi/protocol/sessionTitle'
import type {
    StorageAge,
    StorageCleanupRequest,
    StorageCleanupStatus,
    StorageUsageGroup,
    StorageUsageResponse
} from '@hapi/protocol/apiTypes'
import type { Store } from '../store'
import type { Session, SyncEngine } from './syncEngine'

const DAY_MS = 24 * 60 * 60 * 1000
const SCAN_PAGE_SIZE = 2_000
const SCAN_MAX_AGE_MS = 60_000
const LARGEST_SESSIONS = 20

/**
 * Agent output does not move updatedAt, and activeAt is out of date for a
 * session that was running when the hub stopped, so the newest message counts too.
 */
function lastUsedAt(session: Session, newestMessageAt: number): number {
    return Math.max(session.updatedAt, session.activeAt, newestMessageAt)
}

function ageOf(usedAt: number, now: number): StorageAge {
    const days = (now - usedAt) / DAY_MS
    if (days > 90) return 'over90'
    if (days > 30) return '30to90'
    if (days > 7) return '7to30'
    return 'under7'
}

function agentOf(session: Session): string {
    return session.metadata?.flavor?.trim() || 'unknown'
}

/** A running attached job also keeps a session, but callers look jobs up separately. */
function isArchivedAndIdle(session: Session): boolean {
    return !session.active
        && !session.pinned
        && !session.globalPinned
        && session.metadata?.lifecycleState === 'archived'
}

/**
 * Message sizes and age-based clean-up for one hub database. Both run in the
 * background and give other clients a turn between steps, because SQLite calls
 * block the event loop.
 */
export class StorageUsageService {
    private measured: Map<string, { bytes: number; newestMessageAt: number }> | null = null
    private scan: StorageUsageResponse['scan'] = 'done'
    private scanFinishedAt = 0
    private cleanup: StorageCleanupStatus | null = null

    constructor(private readonly store: Store) {}

    getUsage(engine: SyncEngine, namespace: string): Pick<StorageUsageResponse, 'scan' | 'usage' | 'cleanup'> {
        if (this.scan !== 'running' && Date.now() - this.scanFinishedAt > SCAN_MAX_AGE_MS) {
            this.scan = 'running'
            void this.measure(engine, namespace)
        }
        return { scan: this.scan, usage: this.summarize(engine, namespace), cleanup: this.cleanup }
    }

    startCleanup(
        engine: SyncEngine,
        namespace: string,
        request: StorageCleanupRequest
    ): StorageCleanupStatus | { error: string } {
        if (this.cleanup?.running) return { error: 'A clean-up is already running' }
        const canDelete = (session: Session, newestMessageAt: number): boolean => isArchivedAndIdle(session)
            && Date.now() - lastUsedAt(session, newestMessageAt) > request.olderThanDays * DAY_MS
            && (!request.agent || agentOf(session) === request.agent)
            && !engine.getPrimaryAttachedJob(session.id)
        // The page counted with the measured times; deleteSessions() reads the current ones.
        const ids = engine.getSessionsByNamespace(namespace)
            .filter((session) => canDelete(session, this.measured?.get(session.id)?.newestMessageAt ?? 0))
            .map((session) => session.id)
        if (ids.length > request.sessions) {
            return { error: 'More sessions match now. Check the new number and confirm again.' }
        }
        const status: StorageCleanupStatus = { running: ids.length > 0, total: ids.length, deleted: 0, failed: [] }
        this.cleanup = status
        void this.deleteSessions(engine, ids, canDelete, status)
        return status
    }

    private async deleteSessions(
        engine: SyncEngine,
        ids: string[],
        canDelete: (session: Session, newestMessageAt: number) => boolean,
        status: StorageCleanupStatus
    ): Promise<void> {
        for (const id of ids) {
            await yieldToEventLoop()
            let session: Session | undefined
            try {
                session = engine.getSession(id)
                // It may have been used, pinned or deleted since the clean-up started.
                if (!session || !canDelete(session, this.newestMessageAt(id))) {
                    status.total -= 1
                    continue
                }
                await engine.deleteSession(id)
                status.deleted += 1
            } catch (error) {
                status.failed.push({
                    id,
                    title: session ? getSessionTitle(session) : id,
                    error: error instanceof Error ? error.message : String(error)
                })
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

    private summarize(engine: SyncEngine, namespace: string): StorageUsageResponse['usage'] {
        const measured = this.measured
        if (!measured) return null
        const now = Date.now()
        const sessions = engine.getSessionsByNamespace(namespace)
            .map((session) => {
                const { bytes, newestMessageAt } = measured.get(session.id) ?? { bytes: 0, newestMessageAt: 0 }
                return { session, bytes, usedAt: lastUsedAt(session, newestMessageAt) }
            })
        const jobs = engine.getPrimaryAttachedJobsBySessionIds(sessions.map(({ session }) => session.id))
        const groups = new Map<string, StorageUsageGroup>()
        for (const { session, bytes, usedAt } of sessions) {
            const age = ageOf(usedAt, now)
            const agent = agentOf(session)
            const key = `${age}:${agent}`
            const group = groups.get(key)
                ?? { age, agent, sessions: 0, bytes: 0, deletableSessions: 0, deletableBytes: 0 }
            groups.set(key, group)
            group.sessions += 1
            group.bytes += bytes
            if (isArchivedAndIdle(session) && !jobs.has(session.id)) {
                group.deletableSessions += 1
                group.deletableBytes += bytes
            }
        }
        return {
            groups: [...groups.values()],
            largest: sessions
                .filter(({ bytes }) => bytes > 0)
                .sort((a, b) => b.bytes - a.bytes)
                .slice(0, LARGEST_SESSIONS)
                .map(({ session, bytes, usedAt }) => ({
                    id: session.id,
                    title: getSessionTitle(session),
                    agent: agentOf(session),
                    active: session.active,
                    lastUsedAt: usedAt,
                    bytes
                }))
        }
    }
}
