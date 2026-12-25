import type { QueryClient } from '@tanstack/react-query'
import type { Session, SessionPatch } from '@/types/api'
import { isStaleThinkingSnapshot } from '@/lib/sessionPatch'

// A fetch may begin with no detail cache, or with exactly the value a later
// expiry reaffirms. Observe the wire event, not a change of cache identity.
const keys = ['active', 'activeAt', 'thinking', 'thinkingConfirmed', 'thinkingAt', 'thinkingRevision',
    'hubGeneration', 'activeTurnStartedAt',
    'backgroundTaskCount', 'backgroundTasks', 'derivedToolWork'] as const
const noBackgroundWork = { backgroundTaskCount: 0, backgroundTasks: [], derivedToolWork: false }
type LivePatch = Partial<Pick<Session, typeof keys[number]>>
type Revision = Pick<Session, 'thinkingRevision' | 'hubGeneration'>
type Observer = (patch: LivePatch) => void
const pending = new WeakMap<QueryClient, Map<string, Set<Observer>>>()

export function observeSessionDetail(client: QueryClient, id: string, patch: SessionPatch | Session): void {
    pending.get(client)?.get(id)?.forEach(observe => observe(patch))
}

export async function readSessionWithLiveUpdates<T extends { session: Session }>(client: QueryClient, id: string, read: () => Promise<T>): Promise<T> {
    const sessions = pending.get(client) ?? new Map<string, Set<Observer>>()
    pending.set(client, sessions)
    const observers = sessions.get(id) ?? new Set<Observer>()
    sessions.set(id, observers)
    // Bounded to one observation per field, even across a very slow request.
    const seen = new Map<typeof keys[number], { at?: number; revision: Revision; fields: LivePatch }>()
    let newest: Revision = {}
    let stop: Revision | undefined
    const observe: Observer = patch => {
        // A late event can share its clock with newer ones (#2710). Only its
        // clock still counts, because the hub never lowers `activeAt`.
        const stale = isStaleThinkingSnapshot(newest, patch)
        const revision = { thinkingRevision: patch.thinkingRevision, hubGeneration: patch.hubGeneration }
        if (!stale && patch.thinkingRevision !== undefined) newest = revision
        if (patch.active === false && !isStaleThinkingSnapshot(stop ?? {}, patch)) stop = revision
        for (const key of stale ? ['activeAt'] as const : keys) {
            const value = patch[key]
            if (value === undefined) continue
            const at = patch.activeAt
            const previous = seen.get(key)?.at
            if (at !== undefined && previous !== undefined && at < previous) continue
            seen.set(key, { at, revision, fields: { [key]: value } })
        }
    }
    const readLatest = async () => {
        const result = await read()
        for (const [key, { revision }] of seen) {
            if (isStaleThinkingSnapshot(result.session, revision)) seen.delete(key)
        }
        return result
    }
    // A stop also ends background work, and what started since carries neither
    // clock nor revision. Once the session is back online, a response from
    // before the stop cannot tell which of its tasks are still running.
    const cameBackAfter = (session: Session) => stop !== undefined
        && isStaleThinkingSnapshot(stop, session) && seen.get('active')?.fields.active === true
    observers.add(observe)
    try {
        let result = await readLatest()
        const live = seen.get('active')
        // Expiry and its preceding keepalive deliberately share the Hub clock.
        // Refetch *after* seeing both contradictory observations; the answer no
        // longer depends on which stream was delayed. Bound this to one retry.
        const unclockedConflict = [...seen].some(([key, observation]) => observation.at === undefined
            && observation.fields[key] !== result.session[key])
        if (unclockedConflict || cameBackAfter(result.session)
            || (live && live.at === result.session.activeAt && live.fields.active !== result.session.active)) {
            seen.clear()
            stop = undefined
            result = await readLatest()
        }
        if (!seen.size) return result
        const session = { ...result.session, ...(cameBackAfter(result.session) ? noBackgroundWork : {}) }
        const isNewer = (revision: Revision) => isStaleThinkingSnapshot(revision, result.session)
        const repeated = seen.get('active')
        // If the exact tie recurs during verification, retain a confirmed stop
        // over an indistinguishable replayed keepalive until a fresh connect.
        if (!session.active && repeated?.at === session.activeAt && repeated?.fields.active === true
            && !isNewer(repeated.revision)) return result
        for (const { at, revision, fields } of seen.values()) {
            // Contradictory unclocked observations already triggered verification.
            // A replay during that verification cannot outrank its snapshot, unless
            // its revision proves it is newer.
            if (isNewer(revision) || (at !== undefined && at >= result.session.activeAt)) Object.assign(session, fields)
        }
        // A queued-turn or tool update may carry no presence clock. It cannot
        // reopen a turn after expiry; only an observed reconnect can do that.
        if (!session.active && !result.session.active) {
            const { activeAt, thinkingRevision, hubGeneration } = session
            return { ...result, session: { ...result.session, activeAt, thinkingRevision, hubGeneration } }
        }
        if (!session.active) {
            session.thinking = false
            session.activeTurnStartedAt = null
            Object.assign(session, noBackgroundWork)
        }
        return { ...result, session }
    } finally {
        observers.delete(observe)
        if (!observers.size) sessions.delete(id)
    }
}
