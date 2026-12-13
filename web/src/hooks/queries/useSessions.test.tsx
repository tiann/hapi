import { createElement, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { SessionsResponse, SessionSummary } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'
import { useSSE } from '../useSSE'
import { useSessions } from './useSessions'

afterEach(cleanup)

function row(id: string, at: number): SessionSummary {
    return {
        id, createdAt: 1, lastUserMessageAt: at, updatedAt: at,
        active: false, thinking: false, activeAt: 0, metadata: null,
        metadataVersion: 0, agentStateVersion: 0, todosUpdatedAt: 0,
        todoProgress: null, pendingRequestsCount: 0, pendingRequestKinds: [], pendingRequests: [],
        backgroundTaskCount: 0, futureScheduledMessageCount: 0, nextScheduledAt: null,
        attachedJob: null, attachedJobUpdatedAt: 0,
        model: null, effort: null
    }
}

it('does not let a delayed REST snapshot undo newer user input from SSE', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const initial = { sessions: [row('b', 200), row('a', 100), row('removed', 50)] }
    client.setQueryData(queryKeys.sessions, initial)
    let resolve!: (response: SessionsResponse) => void
    const getSessions = vi.fn(() => new Promise<SessionsResponse>(done => { resolve = done }))
    const api = { getSessions } as unknown as ApiClient
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
    const { result } = renderHook(() => useSessions(api, { enabled: false }), { wrapper })
    await act(async () => {
        const pending = result.current.refetch()
        client.setQueryData(queryKeys.sessions, { sessions: [row('a', 300), row('b', 200), row('removed', 50)] })
        resolve({ sessions: [row('b', 200), row('a', 100)] })
        await pending
    })
    const data = client.getQueryData<SessionsResponse>(queryKeys.sessions)!
    expect(data.sessions.map(s => s.id)).toEqual(['a', 'b'])
    expect(data.sessions[0]!.lastUserMessageAt).toBe(300)
})

it.each([
    ['matching scope', 'epoch:2:ns', 'epoch:3:ns', 0],
    ['different epoch', 'epoch:2:ns', 'older-epoch:3:ns', 1],
    ['different namespace', 'epoch:2:ns', 'epoch:3:other-ns', 1]
])('reconciles a delayed scheduled-message snapshot with %s', async (_case, snapshotCursor, eventId, expectedCount) => {
    const client = new QueryClient()
    const session = row('scheduled', 100)
    client.setQueryData(queryKeys.sessions, { sessions: [session], sessionScheduleCursor: snapshotCursor })
    let resolve!: (response: SessionsResponse) => void
    const api = { getSessions: () => new Promise<SessionsResponse>(done => { resolve = done }) } as unknown as ApiClient
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
    const { result } = renderHook(() => useSessions(api, { enabled: false }), { wrapper })
    await act(async () => {
        const pending = result.current.refetch()
        // A cancellation restored the prior visible values after the hub took this snapshot.
        client.setQueryData(queryKeys.sessions, {
            sessions: [{ ...session, sessionScheduleEventId: eventId }],
            sessionScheduleCursor: snapshotCursor
        })
        resolve({
            sessions: [{ ...session, futureScheduledMessageCount: 1, nextScheduledAt: 200 }],
            sessionScheduleCursor: snapshotCursor
        })
        await pending
    })
    expect(client.getQueryData<SessionsResponse>(queryKeys.sessions)?.sessions[0]).toMatchObject({
        futureScheduledMessageCount: expectedCount,
        nextScheduledAt: expectedCount ? 200 : null
    })
})

it.each([false, true])('retains an SSE-inserted row across an older list snapshot (scheduled: %s)', async (scheduled) => {
    let receive: (event: object, eventId: string) => void = () => { throw new Error('No event stream') }
    vi.stubGlobal('EventSource', class {
        onmessage: ((event: MessageEvent<string>) => void) | null = null
        constructor() {
            receive = (event, eventId) => this.onmessage?.(new MessageEvent('message', {
                data: JSON.stringify(event), lastEventId: eventId
            }))
        }
        close() {}
    })
    const client = new QueryClient()
    const initial = row('existing', 100)
    client.setQueryData(queryKeys.sessions, {
        sessions: [initial, row('removed', 50)],
        sessionScheduleCursor: 'epoch:1:ns'
    })
    let resolve!: (response: SessionsResponse) => void
    const api = { getSessions: () => new Promise<SessionsResponse>(done => { resolve = done }) } as unknown as ApiClient
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
    const { result, unmount } = renderHook(() => {
        useSSE({ enabled: true, token: 'test', baseUrl: 'http://hub.test', scope: 'global', subscription: { all: true }, onEvent: () => {} })
        return useSessions(api, { enabled: false })
    }, { wrapper })
    const read = () => client.getQueryData<SessionsResponse>(queryKeys.sessions)!.sessions
    const future = { futureScheduledMessageCount: 1, nextScheduledAt: 1_000 }
    const added = {
        ...row('new', 200), namespace: 'default', seq: 0, thinkingAt: 0, agentState: null
    }
    try {
        await act(async () => {
            const pending = result.current.refetch()
            receive({ type: 'session-added', sessionId: added.id, data: added }, 'epoch:3:ns')
            if (scheduled) {
                receive({
                    type: 'message-received', sessionId: added.id,
                    message: { id: 'prompt', seq: 1, localId: 'local-prompt', content: {}, createdAt: 200, invokedAt: null, scheduledAt: 1_000 },
                    sessionSchedule: future
                }, 'epoch:4:ns')
            }
            expect(read()[0]).toMatchObject({
                id: added.id, ...(scheduled ? future : { futureScheduledMessageCount: 0, nextScheduledAt: null })
            })
            resolve({ sessions: [initial], sessionScheduleCursor: 'epoch:2:ns' })
            await pending
        })
        expect(read().map(session => session.id)).toEqual([added.id, initial.id])
        expect(read()[0]).toMatchObject(scheduled ? future : { futureScheduledMessageCount: 0, nextScheduledAt: null })

        await act(async () => {
            const pending = result.current.refetch()
            resolve({ sessions: [initial], sessionScheduleCursor: 'epoch:5:ns' })
            await pending
        })
        expect(read().map(session => session.id)).toEqual([initial.id])
    } finally {
        unmount()
        vi.unstubAllGlobals()
    }
})

it.each(['matched', 'incomparable', 'absent', 'both', 'missing patch', 'mixed invalidations'] as const)(
    'reconciles schedule events from the initial list request (%s)',
    async (scenario) => {
        let receive: (event: object, eventId: string) => void = () => { throw new Error('No event stream') }
        vi.stubGlobal('EventSource', class {
            onmessage: ((event: MessageEvent<string>) => void) | null = null
            constructor() {
                receive = (event, eventId) => this.onmessage?.(new MessageEvent('message', {
                    data: JSON.stringify(event), lastEventId: eventId
                }))
            }
            close() {}
        })
        const client = new QueryClient()
        let resolve!: (response: SessionsResponse) => void
        const getSessions = vi.fn(() => new Promise<SessionsResponse>(done => { resolve = done }))
        const api = { getSessions } as unknown as ApiClient
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
        const { unmount } = renderHook(() => {
            useSSE({ enabled: true, token: 'test', baseUrl: 'http://hub.test', scope: 'global', subscription: { all: true }, onEvent: () => {} })
            return useSessions(api)
        }, { wrapper })
        try {
            const pending = client.getQueryCache().find({ queryKey: queryKeys.sessions })!.promise!
            await act(async () => {
                const events = [['due', 'epoch:3:ns'], ['stale', 'epoch:1:ns']]
                if (scenario === 'incomparable' || scenario === 'both') events.push(['due', 'epoch:4:other'])
                if (scenario === 'absent' || scenario === 'both') events.push(['missing', 'epoch:5:ns'])
                for (const [id, cursor] of events) {
                    receive({
                        type: 'session-schedule-updated', sessionId: id,
                        sessionSchedule: { futureScheduledMessageCount: 0, nextScheduledAt: null }
                    }, cursor)
                }
                if (scenario === 'missing patch' || scenario === 'mixed invalidations') {
                    receive({ type: 'session-schedule-updated', sessionId: 'stale' }, 'epoch:6:ns')
                }
                if (scenario === 'mixed invalidations') {
                    receive({ type: 'messages-invalidated', sessionId: 'stale' }, 'epoch:7:ns')
                    receive({ type: 'session-updated', sessionId: 'stale', data: { active: true } }, 'epoch:8:ns')
                    receive({ type: 'session-updated', sessionId: 'stale' }, 'epoch:9:ns')
                    receive({
                        type: 'session-schedule-updated', sessionId: 'missing',
                        sessionSchedule: { futureScheduledMessageCount: 0, nextScheduledAt: null }
                    }, 'epoch:10:ns')
                }
                // Give a queued invalidation time to join the still-pending initial request.
                await new Promise(done => setTimeout(done, 25))
                resolve({
                    sessionScheduleCursor: 'epoch:2:ns',
                    sessions: ['due', 'stale', 'foreign'].map(id => ({
                        ...row(id, 100), futureScheduledMessageCount: 1, nextScheduledAt: 1_000
                    }))
                })
                await pending
            })
            const sessions = client.getQueryData<SessionsResponse>(queryKeys.sessions)!.sessions
            expect(sessions.find(session => session.id === 'due'))
                .toMatchObject({ futureScheduledMessageCount: 0, nextScheduledAt: null })
            expect(sessions.filter(session => session.id !== 'due').map(session => session.futureScheduledMessageCount))
                .toEqual([1, 1])
            if (scenario !== 'matched') {
                await waitFor(() => expect(getSessions).toHaveBeenCalledTimes(2))
                const recovery = client.getQueryCache().find({ queryKey: queryKeys.sessions })!.promise!
                await act(async () => {
                    resolve({
                        sessions: sessions.map(session => session.id === 'stale'
                            ? { ...session, futureScheduledMessageCount: 0, nextScheduledAt: null }
                            : session),
                        sessionScheduleCursor: 'epoch:11:ns'
                    })
                    await recovery
                })
                expect(client.getQueryData<SessionsResponse>(queryKeys.sessions)?.sessions.find(session => session.id === 'stale'))
                    .toMatchObject({ futureScheduledMessageCount: 0, nextScheduledAt: null })
            }
            await act(async () => { await new Promise(done => setTimeout(done, 25)) })
            expect(getSessions).toHaveBeenCalledTimes(scenario === 'matched' ? 1 : 2)
        } finally {
            unmount()
            vi.unstubAllGlobals()
        }
    }
)

it('discards a cached thinkingRevision across a detected hub restart, even a small positive one (#1717 cold-review round 29)', async () => {
    // `reconcileDelayedListSession`'s zero-exception alone only covers the
    // instant nothing has ticked yet post-restart; a session whose counter
    // already advanced before this tab's first post-restart GET lands
    // needs `hubGeneration` itself to recognize the restart and discard
    // the stale cached revision regardless of its number. Carried on each
    // session row (matching the real wire shape — the hub's `toSessionSummary`
    // stamps it per-row, not only on the response envelope).
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const getSessions = vi.fn()
    const api = { getSessions } as unknown as ApiClient
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
    const { result } = renderHook(() => useSessions(api, { enabled: false }), { wrapper })

    getSessions.mockResolvedValueOnce({
        sessions: [{ ...row('a', 100), thinking: true, thinkingConfirmed: true, thinkingRevision: 47, hubGeneration: 'process-a' }]
    })
    await act(async () => { await result.current.refetch() })

    getSessions.mockResolvedValueOnce({
        sessions: [{ ...row('a', 100), thinking: false, thinkingConfirmed: true, thinkingRevision: 2, hubGeneration: 'process-b' }]
    })
    await act(async () => { await result.current.refetch() })

    const data = client.getQueryData<SessionsResponse>(queryKeys.sessions)!
    expect(data.sessions[0]!.thinking).toBe(false)
    expect(data.sessions[0]!.thinkingRevision).toBe(2)
})

it('detects a hub restart even across an unmount/remount of the hook, not just within one hook instance (#1717 cold-review round 31)', async () => {
    // A connection-level "last generation seen" ref lives as long as the
    // HOOK INSTANCE does. The QueryClient cache it is meant to protect
    // lives as long as the QueryClient does, which outlives an
    // unmount/remount (navigating away and back, or a tree remount). A
    // fresh hook instance's ref starts at `undefined` regardless of what
    // the still-cached row actually holds, so the FIRST post-remount
    // response was always treated as "no restart" even when the cache it
    // is about to compare against is genuinely stale from a prior process.
    // Reading the generation off the cached ROW itself (not a ref) cannot
    // desync this way, because the row has the SAME lifetime as the data
    // it is protecting.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const getSessionsA = vi.fn().mockResolvedValue({
        sessions: [{ ...row('a', 100), thinking: true, thinkingConfirmed: true, thinkingRevision: 47, hubGeneration: 'process-a' }]
    })
    const apiA = { getSessions: getSessionsA } as unknown as ApiClient
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)

    const first = renderHook(() => useSessions(apiA, { enabled: false }), { wrapper })
    await act(async () => { await first.result.current.refetch() })
    first.unmount()

    const getSessionsB = vi.fn().mockResolvedValue({
        sessions: [{ ...row('a', 100), thinking: false, thinkingConfirmed: true, thinkingRevision: 2, hubGeneration: 'process-b' }]
    })
    const apiB = { getSessions: getSessionsB } as unknown as ApiClient
    const second = renderHook(() => useSessions(apiB, { enabled: false }), { wrapper })
    await act(async () => { await second.result.current.refetch() })

    const data = client.getQueryData<SessionsResponse>(queryKeys.sessions)!
    expect(data.sessions[0]!.thinking).toBe(false)
    expect(data.sessions[0]!.thinkingRevision).toBe(2)
})
