import type { QueryClient } from '@tanstack/react-query'
import type { Session, SessionPatch } from '@/types/api'
import { acceptsTurnUpdate, applySessionDetailPatch } from './sessionPatch'

// A fetch may begin with no detail cache, or with exactly the value a later
// expiry reaffirms. Observe the wire event, not a change of cache identity.
const keys = ['active', 'activeAt', 'thinking', 'thinkingConfirmed', 'thinkingAt', 'activeTurnStartedAt',
    'backgroundTaskCount', 'backgroundTasks', 'derivedToolWork'] as const
type LivePatch = Partial<Pick<Session, typeof keys[number] | 'thinkingRevision' | 'hubGeneration'>>
type Observer = (id: string, patch: SessionPatch | Session) => void
const pending = new WeakMap<QueryClient, Set<Observer>>()

export function observeSessionDetail(client: QueryClient, id: string, patch: SessionPatch | Session): void {
    pending.get(client)?.forEach(observe => observe(id, patch))
}

export async function readSessionWithLiveUpdates<T extends { session: Session }>(
    client: QueryClient, id: string, read: () => Promise<T>, trackReplacement = false,
): Promise<T> {
    const observers = pending.get(client) ?? new Set<Observer>()
    pending.set(client, observers)
    // A merged ID is only known once the response arrives. Keep the latest fields
    // separately for each session observed during this request.
    type Fields = Map<typeof keys[number], { at?: number; fields: LivePatch }>
    const updates = new Map<string, Fields>()
    const versioned = new Map<string, Pick<SessionPatch, 'metadata' | 'agentState'>>()
    const observe: Observer = (sessionId, patch) => {
        if (!trackReplacement && sessionId !== id) return
        if (trackReplacement) {
            const latest = versioned.get(sessionId) ?? {}
            const { agentState, metadata } = 'agentStateVersion' in patch ? {
                agentState: { version: patch.agentStateVersion, value: patch.agentState },
                metadata: { version: patch.metadataVersion, value: patch.metadata },
            } : patch
            if (agentState && agentState.version > (latest.agentState?.version ?? -1)) latest.agentState = agentState
            if (metadata && metadata.version > (latest.metadata?.version ?? -1)) latest.metadata = metadata
            versioned.set(sessionId, latest)
        }
        const seen: Fields = updates.get(sessionId) ?? new Map()
        updates.set(sessionId, seen)
        for (const key of keys) {
            if (!trackReplacement && key === 'thinkingConfirmed') continue
            const value = patch[key]
            if (value === undefined) continue
            const at = patch.activeAt
            const previous = seen.get(key)
            if (at !== undefined && previous?.at !== undefined && at < previous.at) continue
            const fields: LivePatch = { [key]: value }
            if (trackReplacement) {
                if (previous && !acceptsTurnUpdate(previous.fields, patch)) continue
                if (patch.thinkingRevision !== undefined) fields.thinkingRevision = patch.thinkingRevision
                if (patch.hubGeneration !== undefined) fields.hubGeneration = patch.hubGeneration
            }
            seen.set(key, { at, fields })
        }
    }
    observers.add(observe)
    try {
        let result = await read()
        let seen = updates.get(trackReplacement ? result.session.id : id)
        if (!seen) return result
        const discardStale = (fields: Fields) => {
            for (const [key, update] of fields) {
                if (!acceptsTurnUpdate(result.session, update.fields)) fields.delete(key)
            }
        }
        if (trackReplacement) discardStale(seen)
        const live = seen.get('active')
        // Expiry and its preceding keepalive deliberately share the Hub clock.
        // Refetch *after* seeing both contradictory observations; the answer no
        // longer depends on which stream was delayed. Bound this to one retry.
        const unclockedConflict = [...seen].some(([key, observation]) => observation.at === undefined
            && observation.fields[key] !== result.session[key])
        if (unclockedConflict || (live && live.at === result.session.activeAt && live.fields.active !== result.session.active)) {
            updates.clear()
            result = await read()
            seen = updates.get(trackReplacement ? result.session.id : id)
            if (trackReplacement && seen) discardStale(seen)
        }
        // A replacement may not have a cache entry when its versioned patches arrive.
        const patch = versioned.get(result.session.id)
        if (patch) {
            const updated = applySessionDetailPatch(result.session, patch)
            if (updated) result = { ...result, session: updated }
        }
        if (!seen?.size) return result
        const session = { ...result.session }
        const repeated = seen.get('active')
        // If the exact tie recurs during verification, retain a confirmed stop
        // over an indistinguishable replayed keepalive until a fresh connect.
        if (!session.active && repeated?.at === session.activeAt && repeated?.fields.active === true) return result
        for (const { at, fields } of seen.values()) {
            // Contradictory unclocked observations already triggered verification.
            // A replay during that verification cannot outrank its snapshot.
            if (at !== undefined && at >= result.session.activeAt && acceptsTurnUpdate(session, fields)) {
                Object.assign(session, fields)
            }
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
        observers.delete(observe)
        if (!observers.size) pending.delete(client)
    }
}
