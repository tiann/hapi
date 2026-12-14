import type { QueryClient } from '@tanstack/react-query'
import type { Session, SessionPatch } from '@/types/api'

// A fetch may begin with no detail cache, or with exactly the value a later
// expiry reaffirms. Observe the wire event, not a change of cache identity.
const keys = ['active', 'activeAt', 'thinking', 'thinkingAt', 'activeTurnStartedAt',
    'backgroundTaskCount', 'backgroundTasks', 'derivedToolWork'] as const
type LivePatch = Partial<Pick<Session, typeof keys[number]>>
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
    const agentStates = new Map<string, NonNullable<SessionPatch['agentState']>>()
    const observe: Observer = (sessionId, patch) => {
        if (!trackReplacement && sessionId !== id) return
        if (trackReplacement) {
            const state = 'agentStateVersion' in patch
                ? { version: patch.agentStateVersion, value: patch.agentState }
                : patch.agentState
            if (state && state.version > (agentStates.get(sessionId)?.version ?? -1)) agentStates.set(sessionId, state)
        }
        const seen: Fields = updates.get(sessionId) ?? new Map()
        updates.set(sessionId, seen)
        for (const key of keys) {
            const value = patch[key]
            if (value === undefined) continue
            const at = patch.activeAt
            const previous = seen.get(key)?.at
            if (at !== undefined && previous !== undefined && at < previous) continue
            seen.set(key, { at, fields: { [key]: value } })
        }
    }
    observers.add(observe)
    try {
        let result = await read()
        let seen = updates.get(trackReplacement ? result.session.id : id)
        if (!seen) return result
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
        }
        // A permission patch may have arrived before the replacement had a cache entry.
        const state = agentStates.get(result.session.id)
        if (state && state.version > result.session.agentStateVersion) {
            result = { ...result, session: { ...result.session, agentState: state.value, agentStateVersion: state.version } }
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
        observers.delete(observe)
        if (!observers.size) pending.delete(client)
    }
}
