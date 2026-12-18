import type { QueryClient } from '@tanstack/react-query'
import { toSessionSummary } from '@hapi/protocol'
import type { Session, SessionsResponse, SessionSummary } from '@/types/api'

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
    sessions: SessionSummary[],
    cached: ReadonlyMap<string, SessionSummary>,
    events: Membership
): SessionSummary[] {
    if (!events.size) return sessions
    const rows = new Map(sessions.map(session => [session.id, session]))
    for (const [id, session] of events) {
        if (!session) {
            rows.delete(id)
        } else if (!rows.has(id)) {
            rows.set(id, cached.get(id) ?? toSessionSummary(session))
        }
    }
    return [...rows.values()]
}
