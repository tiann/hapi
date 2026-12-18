import type { QueryClient } from '@tanstack/react-query'
import { toSessionSummary } from '@hapi/protocol'
import type { Session, SessionResponse, SessionsResponse, SessionSummary } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'
import { reconcileDelayedListSession } from '@/lib/sessionPatch'

// A row can appear and disappear between two cache snapshots. Track the
// last explicit membership event for each ID over each request's lifetime.
type Membership = Map<string, Session | null>
const pending = new WeakMap<QueryClient, Set<Membership>>()

export function observeSessionMembership(client: QueryClient, id: string, session: Session | null): void {
    pending.get(client)?.forEach(events => events.set(id, session))
}

export async function readSessionList(client: QueryClient, read: () => Promise<SessionsResponse>) {
    const requests = pending.get(client) ?? new Set<Membership>()
    pending.set(client, requests)
    const events: Membership = new Map()
    requests.add(events)
    try {
        const response = await read()
        return { response, events }
    } finally {
        requests.delete(events)
        if (!requests.size) pending.delete(client)
    }
}

export function applySessionMembership(
    client: QueryClient,
    sessions: SessionSummary[],
    cached: ReadonlyMap<string, SessionSummary>,
    events: Membership
): SessionSummary[] {
    if (!events.size) return sessions
    const rows = new Map(sessions.map(session => [session.id, session]))
    for (const [id, session] of events) {
        if (!session) {
            rows.delete(id)
            continue
        }
        // On first load, only the detail cache receives patches after the add.
        // Use it as the live side of the usual revision check even if REST
        // already includes an older snapshot of this session.
        const fetched = rows.get(id)
        const summary = cached.get(id)
        if (summary) {
            if (!fetched) rows.set(id, summary)
            continue
        }
        const live = toSessionSummary(
            client.getQueryData<SessionResponse>(queryKeys.session(id))?.session ?? session
        )
        rows.set(id, fetched ? reconcileDelayedListSession(live, fetched) : live)
    }
    return [...rows.values()]
}
