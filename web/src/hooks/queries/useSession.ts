import { mergeReadState } from '@hapi/protocol'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { Session, SessionResponse } from '@/types/api'
import { readSessionWithLiveUpdates } from '@/lib/sessionDetailRead'
import { queryKeys } from '@/lib/query-keys'

export function isSessionNotFoundError(error: unknown): boolean {
    return error instanceof Error
        && (error.message.includes('HTTP 404') || error.message.includes('Session not found'))
}

export async function readSessionDetail(
    queryClient: QueryClient, sessionId: string, read: () => Promise<SessionResponse>,
    options?: { trackReplacement: boolean },
) {
    const response = await readSessionWithLiveUpdates(queryClient, sessionId, read, options?.trackReplacement)
    const current = queryClient.getQueryData<SessionResponse>(queryKeys.session(response.session.id))?.session
    return { ...response, session: { ...response.session,
        ...(current && current.metadataVersion > response.session.metadataVersion
            ? { metadata: current.metadata, metadataVersion: current.metadataVersion } : {}),
        ...(current && current.agentStateVersion > response.session.agentStateVersion
            ? { agentState: current.agentState, agentStateVersion: current.agentStateVersion } : {}),
        contentRevision: Math.max(current?.contentRevision ?? 0, response.session.contentRevision ?? 0),
        readState: mergeReadState(current?.readState, response.session.readState)
    } }
}

// Session detail freshness is driven by SSE events (`useSSE` patches the cache
// directly on `session-updated`).  The REST endpoint is only a cold-start /
// reconnect-recovery path, so a long per-query staleTime extends the global
// default (5s, see `web/src/lib/query-client.ts`) for `useSession` only — this
// suppresses remount-refetch when the user navigates back to a recently-viewed
// session within the window, without making the UI stale.  Explicit
// `invalidateQueries` calls (SSE fallback path, reconnect-recovery in
// `App.tsx`) still refetch active observers regardless of staleTime, so live
// updates and recovery flows continue to work.  See tiann/hapi#884.
export const SESSION_DETAIL_STALE_TIME_MS = 30_000

export function useSession(api: ApiClient | null, sessionId: string | null): {
    session: Session | null
    isLoading: boolean
    isFetching: boolean
    error: string | null
    notFound: boolean
    refetch: () => Promise<unknown>
} {
    const queryClient = useQueryClient()
    const resolvedSessionId = sessionId ?? 'unknown'
    const query = useQuery({
        queryKey: queryKeys.session(resolvedSessionId),
        queryFn: async () => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            return readSessionDetail(queryClient, sessionId, () => api.getSession(sessionId))
        },
        enabled: Boolean(api && sessionId),
        staleTime: SESSION_DETAIL_STALE_TIME_MS,
        // A cached disconnect can outlive a short reconnect. Verify it on entry,
        // without refetching every active session or archived transcript.
        refetchOnMount: query => query.state.data?.session.active === false
            && query.state.data.session.metadata?.lifecycleState !== 'archived' ? 'always' : true,
        retry: (failureCount, error) => {
            if (isSessionNotFoundError(error)) {
                return false
            }
            return failureCount < 2
        },
    })

    return {
        session: query.data?.session ?? null,
        isLoading: query.isLoading,
        isFetching: query.isFetching,
        error: query.error instanceof Error ? query.error.message : query.error ? 'Failed to load session' : null,
        notFound: isSessionNotFoundError(query.error) && !query.isFetching,
        refetch: query.refetch,
    }
}
