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

function lastUsedAt(session: Session): number {
    // Agent output does not move updatedAt; activeAt is when the session was last running.
    return Math.max(session.updatedAt, session.activeAt, session.lastUserMessageAt ?? 0)
}

function unusedForDays(session: Session, days: number, now: number): boolean {
    return now - lastUsedAt(session) > days * DAY_MS
}

function ageOf(session: Session, now: number): StorageAge {
    if (unusedForDays(session, 90, now)) return 'over90'
    if (unusedForDays(session, 30, now)) return '30to90'
    if (unusedForDays(session, 7, now)) return '7to30'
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
    private bytesBySession: Map<string, number> | null = null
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
        const canDelete = (session: Session): boolean => isArchivedAndIdle(session)
            && unusedForDays(session, request.olderThanDays, Date.now())
            && (!request.agent || agentOf(session) === request.agent)
            && !engine.getPrimaryAttachedJob(session.id)
        const ids = engine.getSessionsByNamespace(namespace).filter(canDelete).map((session) => session.id)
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
        canDelete: (session: Session) => boolean,
        status: StorageCleanupStatus
    ): Promise<void> {
        for (const id of ids) {
            await yieldToEventLoop()
            let session: Session | undefined
            try {
                session = engine.getSession(id)
                // It may have been used, pinned or deleted since the clean-up started.
                if (!session || !canDelete(session)) {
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
            const sizes = new Map<string, number>()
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
                sizes.set(id, bytes)
            }
            this.bytesBySession = sizes
            this.scan = 'done'
        } catch (error) {
            console.error('[Storage] Failed to measure message sizes:', error)
            this.scan = 'failed'
        }
        this.scanFinishedAt = Date.now()
    }

    private summarize(engine: SyncEngine, namespace: string): StorageUsageResponse['usage'] {
        const sizes = this.bytesBySession
        if (!sizes) return null
        const now = Date.now()
        const sessions = engine.getSessionsByNamespace(namespace)
            .map((session) => ({ session, bytes: sizes.get(session.id) ?? 0 }))
        const jobs = engine.getPrimaryAttachedJobsBySessionIds(sessions.map(({ session }) => session.id))
        const groups = new Map<string, StorageUsageGroup>()
        for (const { session, bytes } of sessions) {
            const age = ageOf(session, now)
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
                .map(({ session, bytes }) => ({
                    id: session.id,
                    title: getSessionTitle(session),
                    agent: agentOf(session),
                    active: session.active,
                    lastUsedAt: lastUsedAt(session),
                    bytes
                }))
        }
    }
}
