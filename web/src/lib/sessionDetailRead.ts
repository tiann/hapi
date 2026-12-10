import type { QueryClient } from '@tanstack/react-query'
import type { Session, SessionPatch } from '@/types/api'

// A fetch may begin with no detail cache, or with exactly the value a later
// expiry reaffirms. Observe the wire event, not a change of cache identity.
const keys = ['active', 'activeAt', 'thinking', 'thinkingAt', 'activeTurnStartedAt',
    'backgroundTaskCount', 'backgroundTasks', 'derivedToolWork'] as const
type LivePatch = Partial<Pick<Session, typeof keys[number]>>
type Observer = (patch: SessionPatch | Session | null, id: string) => void
const pending = new WeakMap<QueryClient, Map<string | null, Set<Observer>>>()

export function observeSessionDetail(client: QueryClient, id: string, patch: SessionPatch | Session | null): void {
    const sessions = pending.get(client)
    sessions?.get(id)?.forEach(observe => observe(patch, id))
    sessions?.get(null)?.forEach(observe => observe(patch, id))
}

export function subscribeToSessionRemoval(client: QueryClient, id: string, onRemove: () => void): () => void {
    return subscribe(client, id, patch => { if (!patch) onRemove() })
}

function subscribe(client: QueryClient, id: string | null, observe: Observer): () => void {
    const sessions = pending.get(client) ?? new Map<string | null, Set<Observer>>()
    pending.set(client, sessions)
    const observers = sessions.get(id) ?? new Set<Observer>()
    sessions.set(id, observers)
    observers.add(observe)
    return () => {
        observers.delete(observe)
        if (!observers.size) sessions.delete(id)
    }
}

type ReopenLiveUpdate = Pick<SessionPatch, 'active' | 'activeAt' | 'metadata'> & { removal?: symbol }

// The resolved ID may be unknown until the Hub responds.
export async function withReopenLiveUpdates<T>(client: QueryClient, operation: (updates: ReadonlyMap<string, ReopenLiveUpdate>) => Promise<T>): Promise<T> {
    const updates = new Map<string, ReopenLiveUpdate>()
    const unsubscribe = subscribe(client, null, (event, id) => {
        if (!event) {
            updates.set(id, { removal: Symbol() })
            return
        }
        const metadata = 'id' in event ? { version: event.metadataVersion, value: event.metadata } : event.metadata
        const { active, activeAt } = event
        if (!metadata && (active === undefined || activeAt === undefined)) return
        const latest = updates.get(id) ?? {}
        if (metadata && (!latest.metadata || metadata.version > latest.metadata.version)) latest.metadata = metadata
        if (active !== undefined && activeAt !== undefined && (activeAt > (latest.activeAt ?? -Infinity)
            || (activeAt === latest.activeAt && !active))) {
            latest.activeAt = activeAt
            latest.active = active
        }
        updates.set(id, latest)
    })
    try {
        return await operation(updates)
    } finally {
        unsubscribe()
    }
}

export async function readReopenWithLiveUpdates<T extends { session: Session }>(
    client: QueryClient,
    read: (updates: ReadonlyMap<string, ReopenLiveUpdate>) => Promise<T>,
): Promise<T> {
    return await withReopenLiveUpdates(client, async updates => {
        const result = await read(updates)
        const latest = updates.get(result.session.id)
        if (!latest) return result
        const session = { ...result.session }
        if (latest.metadata && latest.metadata.version > session.metadataVersion) {
            session.metadata = latest.metadata.value
            session.metadataVersion = latest.metadata.version
        }
        // A disconnect can share the preceding keepalive's timestamp.
        if (latest.active !== undefined && latest.activeAt !== undefined
            && (latest.activeAt > session.activeAt || (latest.activeAt === session.activeAt && !latest.active))) {
            session.active = latest.active
            session.activeAt = latest.activeAt
        }
        return { ...result, session }
    })
}

export async function readSessionWithLiveUpdates<T extends { session: Session }>(client: QueryClient, id: string, read: () => Promise<T>): Promise<T> {
    // Bounded to one observation per field, even across a very slow request.
    const seen = new Map<typeof keys[number], { at?: number; fields: LivePatch }>()
    const observe = (patch: LivePatch | null) => {
        if (!patch) return
        for (const key of keys) {
            const value = patch[key]
            if (value === undefined) continue
            const at = patch.activeAt
            const previous = seen.get(key)?.at
            if (at !== undefined && previous !== undefined && at < previous) continue
            seen.set(key, { at, fields: { [key]: value } })
        }
    }
    const unsubscribe = subscribe(client, id, observe)
    try {
        let result = await read()
        const live = seen.get('active')
        // Expiry and its preceding keepalive deliberately share the Hub clock.
        // Refetch *after* seeing both contradictory observations; the answer no
        // longer depends on which stream was delayed. Bound this to one retry.
        const unclockedConflict = [...seen].some(([key, observation]) => observation.at === undefined
            && observation.fields[key] !== result.session[key])
        if (unclockedConflict || (live && live.at === result.session.activeAt && live.fields.active !== result.session.active)) {
            seen.clear()
            result = await read()
        }
        if (!seen.size) return result
        const session = { ...result.session }
        const repeated = seen.get('active')
        // If the exact tie recurs during verification, retain a confirmed stop
        // over an indistinguishable replayed keepalive until a fresh connect.
        if (!session.active && repeated?.at === session.activeAt && repeated?.fields.active === true) return result
        for (const { at, fields } of seen.values()) {
            // Contradictory unclocked observations already triggered verification.
            // A replay during that verification cannot outrank its snapshot.
            if (at !== undefined && at >= result.session.activeAt) Object.assign(session, fields)
        }
        // A queued-turn or tool update may carry no presence clock. It cannot
        // reopen a turn after expiry; only an observed reconnect can do that.
        if (!session.active && !result.session.active) {
            return { ...result, session: { ...result.session, activeAt: session.activeAt } }
        }
        if (!session.active) {
            session.thinking = false
            session.activeTurnStartedAt = null
            session.backgroundTaskCount = 0
            session.backgroundTasks = []
            session.derivedToolWork = false
        }
        return { ...result, session }
    } finally {
        unsubscribe()
    }
}
