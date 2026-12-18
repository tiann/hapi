import { useQuery, useQueryClient } from '@tanstack/react-query'
import { compareSessionSummaries } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import type { SessionsResponse, SessionSummary } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'
import { reconcileDelayedListSession } from '@/lib/sessionPatch'
import { reconcileAttachedJobsFromCache } from './reconcileAttachedJobs'

export type UseSessionsOptions = {
    enabled?: boolean
}

export function useSessions(api: ApiClient | null, options: UseSessionsOptions = {}): {
    sessions: SessionSummary[]
    isLoading: boolean
    error: string | null
    refetch: () => Promise<unknown>
} {
    const queryClient = useQueryClient()
    const query = useQuery({
        queryKey: queryKeys.sessions,
        queryFn: async () => {
            if (!api) {
                throw new Error('API unavailable')
            }
            const before = queryClient.getQueryData<SessionsResponse>(queryKeys.sessions)
            const response = await api.getSessions()
            // SSE may have delivered newer input while this GET was in flight.
            // Retain its monotonic ordering clock, not deleted rows or stale data.
            const current = queryClient.getQueryData<SessionsResponse>(queryKeys.sessions)
            const cached = new Map(current?.sessions.map(s => [s.id, s]))
            let sessions = response.sessions.map(session => reconcileDelayedListSession(cached.get(session.id), session))
            // Only replay membership changes made during this GET. Keeping
            // every cached row would resurrect sessions deleted while offline.
            if (before && current && before.sessions !== current.sessions) {
                const originalIds = new Set(before.sessions.map(session => session.id))
                const fetchedIds = new Set(sessions.map(session => session.id))
                sessions = sessions.filter(session => !originalIds.has(session.id) || cached.has(session.id))
                for (const session of current.sessions) {
                    if (!originalIds.has(session.id) && !fetchedIds.has(session.id)) {
                        sessions.push(session)
                    }
                }
            }
            sessions.sort(compareSessionSummaries)
            return reconcileAttachedJobsFromCache({ ...response, sessions }, current)
        },
        enabled: Boolean(api) && (options.enabled ?? true),
    })

    return {
        sessions: query.data?.sessions ?? [],
        isLoading: query.isLoading,
        error: query.error instanceof Error ? query.error.message : query.error ? 'Failed to load sessions' : null,
        refetch: query.refetch,
    }
}
