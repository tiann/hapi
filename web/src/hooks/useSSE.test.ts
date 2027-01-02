import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { useMachines } from '@/hooks/queries/useMachines'
import { useSessions } from '@/hooks/queries/useSessions'
import type { AgentState, Session, SessionsResponse, SessionSummary } from '@/types/api'
import { CodexQuestionSubmissionProvider, getCodexQuestionSubmission, useCodexQuestionSubmission, type CodexQuestionSubmission } from '@/components/ToolCard/CodexQuestionSubmission'
import { createQueryClient } from '@/lib/query-client'
import { readSessionWithLiveUpdates } from '@/lib/sessionDetailRead'
import { queryKeys } from '@/lib/query-keys'
import { getAppSseResyncQueryKeys, resyncAppQuery } from '@/lib/sseResync'
import { reconcileDelayedListSession } from '@/lib/sessionPatch'
import { findLatestCompletedBoundaryId } from '@/lib/assistant-runtime'
import type { VisibleChatBlock } from '@/chat/toolGroups'
import {
    applySessionDetailPatch,
    isGlobalScopedMessageStreamEvent,
    isNewerVersionedPatch,
    isRenderIrrelevantPatch,
    isRenderIrrelevantSessionPatch,
    sameSessionSummaryMetadata,
    shouldInvalidateSessionListForEvent,
    useSSE
} from './useSSE'

describe('session summary metadata equality', () => {
    it('detects capability changes that control list actions', () => {
        const base = { path: '/p', host: 'h' }
        expect(sameSessionSummaryMetadata(base, { ...base, conversationHistory: { forkCurrent: true } })).toBe(false)
        expect(sameSessionSummaryMetadata(
            { ...base, conversationHistory: { forkCurrent: true } },
            { ...base, conversationHistory: { forkCurrent: true } },
        )).toBe(true)
    })

    it('detects a dedup identity change that keeps the shown id', () => {
        const identity = { field: 'codexSessionId', value: 'thread-1', machineId: 'm1', bindingId: null } as const
        const base = { path: '/p', machineId: 'm1', flavor: 'codex', agentSessionId: 'thread-1', nativeIdDedup: identity }
        expect(sameSessionSummaryMetadata(base, { ...base, nativeIdDedup: { ...identity } })).toBe(true)
        expect(sameSessionSummaryMetadata(base, { ...base, nativeIdDedup: { ...identity, bindingId: 'binding-1' } })).toBe(false)
        expect(sameSessionSummaryMetadata(base, { ...base, nativeIdDedup: undefined })).toBe(false)
    })
})

class FakeEventSource {
    static instances: FakeEventSource[] = []
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSED = 2
    readonly url: string
    readyState = FakeEventSource.CONNECTING
    onopen: (() => void) | null = null
    onmessage: ((event: MessageEvent<string>) => void) | null = null
    onerror: ((error: unknown) => void) | null = null

    constructor(url: string) {
        this.url = url
        FakeEventSource.instances.push(this)
    }

    close(): void {
        this.readyState = FakeEventSource.CLOSED
    }

    simulateOpen(): void {
        this.readyState = FakeEventSource.OPEN
        this.onopen?.()
    }

    simulateMessage(data: unknown, lastEventId = ''): void {
        this.onmessage?.({ data: JSON.stringify(data), lastEventId } as MessageEvent<string>)
    }
}

type SseOptions = Parameters<typeof useSSE>[0]

function renderUseSSE(options: Partial<SseOptions> = {}, queryClient = createQueryClient()) {
    const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children)
    const initialProps: SseOptions = {
        enabled: true,
        token: 'test-token',
        baseUrl: 'http://hub.test',
        subscription: { all: true },
        onEvent: () => {},
        ...options
    }
    const hook = renderHook(useSSE, { wrapper, initialProps })
    return { ...hook, queryClient, wrapper, initialProps }
}

it('patches a newer schedule and refetches when the event cannot be applied', () => {
    vi.useFakeTimers()
    vi.stubGlobal('EventSource', FakeEventSource)
    FakeEventSource.instances = []
    const { queryClient, unmount } = renderUseSSE({ scope: 'global' })
    const row = { id: 'scheduled', futureScheduledMessageCount: 0, nextScheduledAt: null } as SessionSummary
    queryClient.setQueryData(queryKeys.sessions, { sessions: [row], sessionScheduleCursor: 'epoch:2:ns' })
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    const cached = () => queryClient.getQueryData<SessionsResponse>(queryKeys.sessions)!.sessions[0]!
    const emit = (
        id: string,
        sessionSchedule?: { futureScheduledMessageCount: number; nextScheduledAt: number | null },
        scheduleOnly = false
    ) => {
        act(() => {
            const event = scheduleOnly
                ? { type: 'session-schedule-updated', sessionId: row.id, sessionSchedule }
                : { type: 'messages-consumed', sessionId: row.id, localIds: ['prompt'], invokedAt: 5, sessionSchedule }
            FakeEventSource.instances[0]?.simulateMessage(event, id)
            vi.advanceTimersByTime(16)
        })
    }
    try {
        const schedule = { futureScheduledMessageCount: 2, nextScheduledAt: 200 }
        emit('epoch:3:ns', schedule, true)
        expect(cached()).toMatchObject(schedule)
        emit('epoch:2:ns', { futureScheduledMessageCount: 0, nextScheduledAt: null })
        expect(cached()).toMatchObject(schedule)
        expect(invalidate).not.toHaveBeenCalled()

        const stale = { futureScheduledMessageCount: 1, nextScheduledAt: 100 }
        emit('old-epoch:4:ns', stale)
        emit('epoch:5:other-ns', stale)
        emit('epoch:6:ns')
        expect(cached()).toMatchObject(schedule)
        expect(invalidate).toHaveBeenCalledTimes(3)
        expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.sessions })

        const queryState = queryClient.getQueryState(queryKeys.sessions)!
        const getQueryState = vi.spyOn(queryClient, 'getQueryState').mockReturnValueOnce({
            ...queryState, fetchStatus: 'fetching'
        })
        emit('epoch:7:ns', schedule)
        getQueryState.mockRestore()
        expect(cached()).toMatchObject({ sessionScheduleEventId: 'epoch:7:ns' })
    } finally {
        unmount()
        vi.unstubAllGlobals()
        vi.useRealTimers()
    }
})

describe('useSSE connection liveness (mobile suspend/resume)', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.useRealTimers()
    })

    it.each(['add then remove', 'add and remove different rows'])(
        'preserves SSE membership during a delayed list refetch: %s', async scenario => {
            const { queryClient } = renderUseSSE()
            const source = FakeEventSource.instances[0]!
            source.simulateOpen()
            const leader = makeSummary({ id: 'leader', pinned: true })
            const child = makeSummary({ id: 'child', metadata: { path: '/project', groupLeaderId: leader.id } })
            const transient = scenario === 'add then remove'
            const removed = transient ? child : makeSummary({ id: 'removed' })
            const discovered = makeSummary({ id: 'discovered' })
            queryClient.setQueryData(queryKeys.sessions, { sessions: transient ? [leader] : [leader, removed] })
            let resolve!: (response: SessionsResponse) => void
            const getSessions = () => new Promise<SessionsResponse>(done => { resolve = done })
            const api = { getSessions } as unknown as ApiClient
            const wrapper = ({ children }: { children: ReactNode }) =>
                createElement(QueryClientProvider, { client: queryClient }, children)
            const { result } = renderHook(() => useSessions(api, { enabled: false }), { wrapper })
            const ids = () => queryClient.getQueryData<SessionsResponse>(queryKeys.sessions)!.sessions.map(s => s.id)

            await act(async () => {
                const pending = result.current.refetch()
                source.simulateMessage({
                    type: 'session-added', sessionId: child.id,
                    data: {
                        ...child, namespace: 'test', seq: 1, createdAt: 1, thinkingAt: 0,
                        metadata: { ...child.metadata, host: 'test' }, agentState: null
                    }
                })
                expect(ids()).toContain(child.id)
                source.simulateMessage({ type: 'session-removed', sessionId: removed.id })
                expect(ids()).not.toContain(removed.id)
                resolve({ sessions: [leader, removed, discovered] })
                await pending
            })
            expect(ids().sort()).toEqual(transient ? ['discovered', 'leader'] : ['child', 'discovered', 'leader'])
        }
    )

    it.each(['missing', 'inactive'])('keeps a live addition active on first load when REST reports it as %s', async state => {
        const { queryClient } = renderUseSSE()
        const source = FakeEventSource.instances[0]!
        source.simulateOpen()
        const child = makeSummary({ id: 'child', active: false, thinkingRevision: 1, hubGeneration: 'hub' })
        let resolve!: (response: SessionsResponse) => void
        const getSessions = () => new Promise<SessionsResponse>(done => { resolve = done })
        const api = { getSessions } as unknown as ApiClient
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)
        const { result } = renderHook(() => useSessions(api, { enabled: false }), { wrapper })

        await act(async () => {
            const pending = result.current.refetch()
            source.simulateMessage({
                type: 'session-added', sessionId: child.id,
                data: { ...child, namespace: 'test', seq: 1, createdAt: 1, thinkingAt: 0, agentState: null }
            })
            source.simulateMessage({
                type: 'session-updated', sessionId: child.id,
                data: { active: true, activeAt: 3000, thinkingRevision: 2, hubGeneration: 'hub' }
            })
            expect(queryClient.getQueryData(queryKeys.sessions)).toBeUndefined()
            resolve({ sessions: state === 'missing' ? [] : [child] })
            await pending
        })
        expect(queryClient.getQueryData<SessionsResponse>(queryKeys.sessions)?.sessions).toMatchObject([
            { id: child.id, active: true, activeAt: 3000, thinkingRevision: 2 }
        ])
    })

    it('keeps newer list metadata when the other stream delivers an older snapshot', () => {
        const { queryClient, unmount } = renderUseSSE()
        const selected = renderUseSSE({ subscription: { sessionId: 'moved' } }, queryClient)
        const [globalStream, selectedStream] = FakeEventSource.instances
        const snapshot = (groupLeaderId: string, metadataVersion: number) => ({
            type: 'session-updated', sessionId: 'moved',
            data: {
                ...makeSummary({ id: 'moved', metadataVersion }),
                metadata: { path: '/p', host: 'h', groupLeaderId },
                namespace: 'test', seq: 1, createdAt: 1, thinkingAt: 0, agentState: null
            }
        })
        const row = () => queryClient.getQueryData<SessionsResponse>(queryKeys.sessions)!.sessions[0]
        queryClient.setQueryData(queryKeys.sessions, { sessions: [] })

        act(() => globalStream!.simulateMessage(snapshot('leader-new', 6)))
        act(() => selectedStream!.simulateMessage(snapshot('leader-old', 5)))
        expect(row()).toMatchObject({ metadata: { groupLeaderId: 'leader-new' }, metadataVersion: 6 })

        act(() => selectedStream!.simulateMessage(snapshot('leader-next', 7)))
        expect(row()).toMatchObject({ metadata: { groupLeaderId: 'leader-next' }, metadataVersion: 7 })
        selected.unmount()
        unmount()
    })

    it.each([
        ['aaaaaaaa:9:cccccccc', false],
        ['aaaaaaaa:11:cccccccc', true],
        ['bbbbbbbb:1:dddddddd', true]
    ] as const)('orders membership across two streams during refetch (add %s)', async (cursor, present) => {
        const { queryClient } = renderUseSSE()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [] })
        let resolve!: (response: SessionsResponse) => void
        const getSessions = () => new Promise<SessionsResponse>(done => { resolve = done })
        const api = { getSessions } as unknown as ApiClient
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)
        const { result } = renderHook(() => {
            useSSE({
                enabled: true, token: 'test-token', baseUrl: 'http://hub.test',
                subscription: { sessionId: 'child' }, onEvent: () => {}
            })
            return useSessions(api, { enabled: false })
        }, { wrapper })
        const [globalStream, selectedStream] = FakeEventSource.instances
        globalStream!.simulateOpen()
        selectedStream!.simulateOpen()
        const ids = () => queryClient.getQueryData<SessionsResponse>(queryKeys.sessions)!.sessions.map(s => s.id)
        await act(async () => {
            const pending = result.current.refetch()
            selectedStream!.simulateMessage({ type: 'session-removed', sessionId: 'child' }, 'aaaaaaaa:10:cccccccc')
            globalStream!.simulateMessage({
                type: 'session-added', sessionId: 'child',
                data: { ...makeSummary({ id: 'child' }), namespace: 'test', seq: 1, createdAt: 1, thinkingAt: 0, agentState: null }
            }, cursor)
            resolve({ sessions: [] })
            await pending
        })
        expect(ids()).toEqual(present ? ['child'] : [])
    })

    it('reconnects on visibility resume when a heartbeat interval was missed', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        expect(FakeEventSource.instances).toHaveLength(1)
        act(() => { FakeEventSource.instances[0]?.simulateOpen() })

        // Silence for 70s: more than one 30s heartbeat missed, but below the
        // 90s watchdog threshold. A resume from background must not trust
        // this connection.
        act(() => { vi.advanceTimersByTime(70_000) })
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })

        expect(onDisconnect).toHaveBeenCalledWith('visibility-recovery')
        expect(FakeEventSource.instances[0]?.readyState).toBe(FakeEventSource.CLOSED)

        // First reconnect attempt is immediate (jitter only)
        act(() => { vi.advanceTimersByTime(600) })
        expect(FakeEventSource.instances).toHaveLength(2)

        unmount()
    })

    it('keeps a fresh connection on visibility resume', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        act(() => { FakeEventSource.instances[0]?.simulateOpen() })
        act(() => { vi.advanceTimersByTime(20_000) })
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })

        expect(onDisconnect).not.toHaveBeenCalled()
        expect(FakeEventSource.instances).toHaveLength(1)

        unmount()
    })

    it('holds reconnects back while paused and keeps an open stream', () => {
        const { rerender, initialProps, unmount } = renderUseSSE()
        const first = FakeEventSource.instances[0]!
        act(() => { first.simulateOpen() })

        rerender({ ...initialProps, paused: true })
        expect(first.readyState).toBe(FakeEventSource.OPEN)

        act(() => { first.onerror?.({}) })
        act(() => { vi.advanceTimersByTime(120_000) })
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })
        expect(FakeEventSource.instances).toHaveLength(1)

        rerender({ ...initialProps, paused: false })
        expect(FakeEventSource.instances).toHaveLength(2)

        // Paused while a retry is already scheduled
        act(() => { FakeEventSource.instances[1]!.onerror?.({}) })
        rerender({ ...initialProps, paused: true })
        act(() => { vi.advanceTimersByTime(120_000) })
        expect(FakeEventSource.instances).toHaveLength(2)
        rerender({ ...initialProps, paused: false })
        expect(FakeEventSource.instances).toHaveLength(3)

        unmount()
    })

    it('keeps an open stream while paused although its token is renewed, and replaces it afterwards', () => {
        const { rerender, initialProps, unmount } = renderUseSSE()
        act(() => { FakeEventSource.instances[0]!.simulateOpen() })

        rerender({ ...initialProps, paused: true })
        rerender({ ...initialProps, paused: true, token: 'new-token' })
        expect(FakeEventSource.instances[0]!.readyState).toBe(FakeEventSource.OPEN)

        rerender({ ...initialProps, paused: false, token: 'new-token' })
        expect(FakeEventSource.instances).toHaveLength(2)
        expect(FakeEventSource.instances[0]!.readyState).toBe(FakeEventSource.CLOSED)
        expect(FakeEventSource.instances[1]!.url).toContain('token=new-token')

        // The stream fails only after its token was renewed
        act(() => { FakeEventSource.instances[1]!.simulateOpen() })
        rerender({ ...initialProps, paused: true, token: 'newer-token' })
        act(() => { FakeEventSource.instances[1]!.onerror?.({}) })
        act(() => { vi.advanceTimersByTime(120_000) })
        expect(FakeEventSource.instances).toHaveLength(2)
        rerender({ ...initialProps, paused: false, token: 'newer-token' })
        expect(FakeEventSource.instances).toHaveLength(3)
        expect(FakeEventSource.instances[2]!.url).toContain('token=newer-token')

        unmount()
    })

    it('opens the stream of another chat only once unpaused', () => {
        const { rerender, initialProps, unmount } = renderUseSSE({ subscription: { sessionId: 'a' }, paused: true })
        expect(FakeEventSource.instances).toHaveLength(0)

        rerender({ ...initialProps, subscription: { sessionId: 'b' } })
        rerender({ ...initialProps, subscription: { sessionId: 'c' } })
        expect(FakeEventSource.instances).toHaveLength(0)

        // The token was refreshed in the same step
        rerender({ ...initialProps, subscription: { sessionId: 'c' }, token: 'new-token', paused: false })
        expect(FakeEventSource.instances).toHaveLength(1)
        expect(FakeEventSource.instances[0]!.url).toContain('sessionId=c')

        unmount()
    })

    it('abandons a connection attempt that does not open in time', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        expect(FakeEventSource.instances).toHaveLength(1)
        // never opens (e.g. request hung on a dead pooled socket)
        act(() => { vi.advanceTimersByTime(10_100) })

        expect(onDisconnect).toHaveBeenCalledWith('connect-timeout')
        expect(FakeEventSource.instances[0]?.readyState).toBe(FakeEventSource.CLOSED)

        act(() => { vi.advanceTimersByTime(600) })
        expect(FakeEventSource.instances).toHaveLength(2)

        unmount()
    })

    it('does not time out a connection that opens promptly', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        act(() => { FakeEventSource.instances[0]?.simulateOpen() })
        act(() => { vi.advanceTimersByTime(30_000) })

        expect(onDisconnect).not.toHaveBeenCalled()
        expect(FakeEventSource.instances).toHaveLength(1)

        unmount()
    })

    it('abandons a hung reconnect attempt even after a prior reconnect request', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        act(() => { FakeEventSource.instances[0]?.simulateOpen() })
        // First cycle: transport error while the source is up routes through
        // requestReconnect, which is one-shot per EventSource instance.
        act(() => { FakeEventSource.instances[0]?.onerror?.({}) })
        expect(onDisconnect).toHaveBeenCalledWith('transport-error')

        act(() => { vi.advanceTimersByTime(600) })
        expect(FakeEventSource.instances).toHaveLength(2)

        // Second cycle never opens — the connect deadline must still fire
        // (force path) instead of being swallowed by the one-shot guard.
        act(() => { vi.advanceTimersByTime(10_100) })
        expect(onDisconnect).toHaveBeenCalledWith('connect-timeout')
        expect(FakeEventSource.instances[1]?.readyState).toBe(FakeEventSource.CLOSED)

        unmount()
    })
})

describe('useSSE pending refreshes', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        vi.spyOn(Math, 'random').mockReturnValue(0)
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
    })

    afterEach(() => {
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        vi.useRealTimers()
    })

    function renderGlobalStream() {
        const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0, staleTime: 5000 } } })
        return renderUseSSE({
            scope: 'global',
            onConnect: info => {
                const keys = getAppSseResyncQueryKeys(info, false)
                for (const key of keys) void resyncAppQuery(client, key)
                return keys
            }
        }, client)
    }

    function queueUpdates(source: FakeEventSource, sessionId: string) {
        source.simulateMessage({ type: 'session-updated', sessionId, data: { scratchlistUpdatedAt: 1234 } })
        source.simulateMessage({ type: 'machine-updated', machineId: 'mint' }, 'hub:42:team')
    }

    function reconnect(resume: 'ok' | 'gap') {
        const sources = FakeEventSource.instances
        const previous = sources.length
        act(() => {
            sources[previous - 1].onerror?.({})
            vi.advanceTimersByTime(1)
        })
        expect(sources).toHaveLength(previous + 1)
        const next = sources[previous]
        expect(new URL(next.url).searchParams.get('lastEventId')).toBe('hub:42:team')
        act(() => {
            next.simulateOpen()
            next.simulateMessage({ type: 'connection-changed', data: { subscriptionId: 'new', resume } })
        })
        return next
    }

    it('batches updates across repeated reconnects without delaying or duplicating the refresh', () => {
        const { queryClient } = renderGlobalStream()
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
        act(() => {
            queueUpdates(FakeEventSource.instances[0], 'first')
            vi.advanceTimersByTime(5)
        })
        const next = reconnect('ok')
        act(() => queueUpdates(next, 'second'))
        reconnect('ok')
        expect(invalidate).not.toHaveBeenCalled()
        act(() => vi.advanceTimersByTime(9))
        const keys = [
            queryKeys.sessions, queryKeys.machines, queryKeys.scratchlistSessionIds,
            queryKeys.session('first'), queryKeys.session('second'),
            queryKeys.scratchlist('first'), queryKeys.scratchlist('second')
        ]
        expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual(expect.arrayContaining(keys))
        act(() => vi.advanceTimersByTime(5000))
        expect(invalidate).toHaveBeenCalledTimes(keys.length)
    })

    it('refreshes an invalidated list even when the next event only removes one machine', async () => {
        const { wrapper, queryClient } = renderGlobalStream()
        queryClient.setQueryData(queryKeys.machines, { machines: [{ id: 'mint' }, { id: 'teemo' }] })
        const getMachines = vi.fn().mockResolvedValue({ machines: [] })
        const api = { getMachines } as unknown as ApiClient
        const { result } = renderHook(() => useMachines(api, true), { wrapper })
        await queryClient.invalidateQueries({ queryKey: queryKeys.machines, refetchType: 'none' })
        expect(getMachines).not.toHaveBeenCalled()
        act(() => FakeEventSource.instances[0].simulateMessage({ type: 'machine-updated', machineId: 'mint', data: null }))
        await act(async () => { await vi.advanceTimersByTimeAsync(100) })
        expect(getMachines).toHaveBeenCalledTimes(1)
        expect(result.current.machines).toEqual([])
    })

    it.each(['resume', 'retry', 'gap', 'failure'] as const)('bounds machine requests after reconnect (%s)', async scenario => {
        const { wrapper } = renderGlobalStream()
        const getMachines = vi.fn().mockRejectedValue(new Error('Unavailable'))
        const api = { getMachines } as unknown as ApiClient
        const { result } = renderHook(() => useMachines(api, true), { wrapper })
        await act(async () => { await vi.advanceTimersByTimeAsync(100) })
        expect(result.current.listState).toBe('error')
        expect(getMachines).toHaveBeenCalledTimes(2)
        if (scenario !== 'failure') getMachines.mockResolvedValue({ machines: [{ id: 'mint', active: true }] })
        act(() => FakeEventSource.instances[0].simulateMessage({ type: 'machine-updated', machineId: 'mint' }, 'hub:42:team'))
        reconnect(scenario === 'gap' ? 'gap' : 'ok')
        if (scenario === 'retry') await act(async () => { await result.current.refetch() })
        await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
        if (scenario === 'failure') {
            expect(result.current.listState).toBe('error')
            expect(getMachines).toHaveBeenCalledTimes(4)
            return
        }
        expect(result.current.machines.map(machine => machine.id)).toEqual(['mint'])
        expect(result.current.listState).toBe('ready')
        expect(getMachines).toHaveBeenCalledTimes(3)
    })

    it('keeps scratchlist details on a global gap without repeating the full sync', async () => {
        const { wrapper, queryClient } = renderGlobalStream()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [] })
        const getSessions = vi.fn().mockResolvedValue({ sessions: [] })
        const api = { getSessions } as unknown as ApiClient
        renderHook(() => useSessions(api), { wrapper })
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
        act(() => queueUpdates(FakeEventSource.instances[0], 'first'))
        reconnect('gap')
        await act(async () => { await vi.advanceTimersByTimeAsync(100) })
        expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.scratchlist('first') })
        expect(getSessions).toHaveBeenCalledTimes(1)
        expect(invalidate).toHaveBeenCalledTimes(getAppSseResyncQueryKeys({ resumed: false }, false).length + 1)
    })

    it('refreshes updates received after the global sync starts in the same batch', async () => {
        const { queryClient } = renderGlobalStream()
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
        act(() => queueUpdates(FakeEventSource.instances[0], 'first'))
        const next = reconnect('gap')
        await act(async () => { await vi.advanceTimersByTimeAsync(1) })
        invalidate.mockClear()
        act(() => {
            queueUpdates(next, 'second')
            vi.advanceTimersByTime(100)
        })
        expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.session('second') })
        expect(invalidate).not.toHaveBeenCalledWith({ queryKey: queryKeys.session('first') })
        expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.scratchlist('first') })
        expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.scratchlist('second') })
        expect(invalidate).toHaveBeenCalledTimes(6)
    })

    it('keeps session details on a session stream gap without a global sync', () => {
        const { queryClient } = renderUseSSE({ subscription: { sessionId: 'first' } })
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
        act(() => FakeEventSource.instances[0].simulateMessage({
            type: 'session-updated', sessionId: 'first', data: { scratchlistUpdatedAt: 1234 }
        }, 'hub:42:team'))
        reconnect('gap')
        act(() => vi.advanceTimersByTime(100))
        expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.session('first') })
        expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.scratchlist('first') })
        expect(invalidate).toHaveBeenCalledTimes(4)
    })

    it('keeps a pending update when a hidden tab reconnects on visibility change', () => {
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
        const { queryClient } = renderGlobalStream()
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
        act(() => {
            queueUpdates(FakeEventSource.instances[0], 'first')
            FakeEventSource.instances[0].onerror?.({})
        })
        expect(FakeEventSource.instances).toHaveLength(1)
        visibility.mockReturnValue('visible')
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })
        expect(FakeEventSource.instances).toHaveLength(2)
        act(() => vi.advanceTimersByTime(100))
        expect(invalidate).toHaveBeenCalledTimes(5)
    })

    it.each([
        ['disable', { enabled: false }],
        ['token', { token: 'another-token' }],
        ['hub', { baseUrl: 'http://other.test' }],
        ['subscription', { subscription: { sessionId: 'second' } }],
        ['unmount', null]
    ] as const)('discards the old batch on %s', (_reason, change) => {
        const { queryClient, initialProps, rerender, unmount } = renderUseSSE()
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
        act(() => queueUpdates(FakeEventSource.instances[0], 'first'))
        if (change) rerender({ ...initialProps, ...change })
        else unmount()
        act(() => vi.advanceTimersByTime(100))
        expect(invalidate).not.toHaveBeenCalled()
        if (change && !('enabled' in change)) {
            act(() => {
                FakeEventSource.instances[1].simulateMessage({ type: 'session-updated', sessionId: 'second' })
                vi.advanceTimersByTime(100)
            })
            expect(invalidate).toHaveBeenCalledTimes(2)
            expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.session('second') })
        }
    })
})

describe('useSSE scratchlist status invalidation', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.useRealTimers()
    })

    it('invalidates both the session scratchlist and batch status queries', () => {
        const { unmount, queryClient } = renderUseSSE()
        const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined)

        act(() => {
            FakeEventSource.instances[0]?.simulateMessage({
                type: 'session-updated',
                sessionId: 'session-1',
                data: { scratchlistUpdatedAt: 1234 }
            })
            vi.advanceTimersByTime(20)
        })

        expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.scratchlist('session-1') })
        expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.scratchlistSessionIds })
        unmount()
    })
})

describe('useSSE session-removed receipt cleanup', () => {
    beforeEach(() => {
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
    })
    afterEach(() => vi.unstubAllGlobals())

    it('clears Codex question receipts when the hub removes the session', () => {
        const client = createQueryClient()
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client },
                createElement(CodexQuestionSubmissionProvider, null, children))
        const { result, unmount } = renderHook(() => {
            useSSE({
                enabled: true,
                token: 'test-token',
                baseUrl: 'http://hub.test',
                subscription: { all: true },
                onEvent: () => {}
            })
            return useCodexQuestionSubmission('session-1')
        }, { wrapper })

        const agentState = {
            requests: { question: { tool: 'request_user_input', arguments: {}, instanceId: 'issuance' } }
        } as AgentState
        act(() => {
            client.setQueryData(queryKeys.session('session-1'), {
                session: { id: 'session-1', agentStateVersion: 1, agentState }
            })
        })
        const receipt: CodexQuestionSubmission = { status: 'answered', answers: { q: { answers: ['Web'] } } }
        act(() => { result.current.record!('session-1', 'question', 'issuance', receipt) })
        expect(getCodexQuestionSubmission(result.current.submissions, 'question', 'issuance')).toEqual(receipt)

        act(() => {
            FakeEventSource.instances[0]?.simulateMessage({ type: 'session-removed', sessionId: 'session-1' })
        })
        expect(getCodexQuestionSubmission(result.current.submissions, 'question', 'issuance')).toBeUndefined()
        unmount()
    })
})

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
    return {
        id: 'session-1',
        active: true,
        thinking: false,
        activeAt: 1_000,
        updatedAt: 2_000,
        metadata: null,
        metadataVersion: 0,
        agentStateVersion: 0,
        todosUpdatedAt: 0,
        todoProgress: null,
        pendingRequestsCount: 0,
        pendingRequestKinds: [],
        pendingRequests: [],
        backgroundTaskCount: 0,
        futureScheduledMessageCount: 0,
        nextScheduledAt: null,
        attachedJob: null,
        attachedJobUpdatedAt: 0,
        model: null,
        effort: null,
        ...overrides
    } as SessionSummary
}

describe('isNewerVersionedPatch (PR #897 review, HAPI Bot 2026-06-16 Major)', () => {
    // Pin the version-monotonicity contract for structured metadata /
    // agentState patches. Without this gate, an SSE reconnect that replays
    // a buffered older patch after a fresh REST refetch would regress the
    // cache (e.g. drop a newer resume id / pending request). Mirrors the
    // hub's CLI room handler check (`incoming.version > currentVersion`).
    it('accepts a strictly newer patch', () => {
        expect(isNewerVersionedPatch(5, 4)).toBe(true)
    })

    it('rejects an older patch (the bug case: stale buffered patch on reconnect)', () => {
        expect(isNewerVersionedPatch(4, 5)).toBe(false)
    })

    it('rejects a same-version patch (idempotent / duplicate replay)', () => {
        expect(isNewerVersionedPatch(5, 5)).toBe(false)
    })

    it('accepts the first write into a freshly-cached session (currentVersion=0)', () => {
        expect(isNewerVersionedPatch(1, 0)).toBe(true)
    })
})

describe('useSSE scope handling', () => {
    it('invalidates the global session list when message ownership changes', () => {
        expect(shouldInvalidateSessionListForEvent('global', 'messages-invalidated')).toBe(true)
        expect(shouldInvalidateSessionListForEvent('full', 'messages-invalidated')).toBe(false)
    })

    it('treats message stream events as global-scoped skips', () => {
        expect(isGlobalScopedMessageStreamEvent('global', 'message-received')).toBe(true)
        expect(isGlobalScopedMessageStreamEvent('global', 'messages-consumed')).toBe(true)
        expect(isGlobalScopedMessageStreamEvent('global', 'message-cancelled')).toBe(true)
        expect(isGlobalScopedMessageStreamEvent('global', 'scheduled-matured')).toBe(true)
    })

    it('does not skip session lifecycle events on the global connection', () => {
        expect(isGlobalScopedMessageStreamEvent('global', 'session-updated')).toBe(false)
        expect(isGlobalScopedMessageStreamEvent('global', 'session-added')).toBe(false)
        expect(isGlobalScopedMessageStreamEvent('global', 'session-removed')).toBe(false)
    })

    it('processes message stream events on full-scoped connections', () => {
        expect(isGlobalScopedMessageStreamEvent('full', 'message-received')).toBe(false)
    })
})

describe('isRenderIrrelevantPatch', () => {
    it('treats a keep-alive that only moves activeAt as irrelevant', () => {
        const current = makeSummary({ activeAt: 1_000 })
        const next = makeSummary({ activeAt: 11_000 })

        expect(isRenderIrrelevantPatch(current, next)).toBe(true)
    })

    it('treats an identical summary as irrelevant', () => {
        expect(isRenderIrrelevantPatch(makeSummary(), makeSummary())).toBe(true)
    })

    it.each([
        ['active', { active: false }],
        ['thinking', { thinking: true }],
        ['updatedAt', { updatedAt: 9_999 }],
        ['backgroundTaskCount', { backgroundTaskCount: 3 }],
        ['model', { model: 'opus' }],
        ['modelReasoningEffort', { modelReasoningEffort: 'high' }],
        ['effort', { effort: 'medium' }],
        ['pendingRequestsCount', { pendingRequestsCount: 2 }],
        ['metadata.path', { metadata: { path: '/other', name: undefined } }],
        ['metadata.flavor', { metadata: { path: '/tmp', flavor: 'claude' as const } }],
        ['metadata.machineId', { metadata: { path: '/tmp', machineId: 'Teemo' } }],
        ['metadata.worktree.branch', {
            metadata: {
                path: '/tmp',
                worktree: {
                    basePath: '/tmp',
                    branch: 'feat/x',
                    name: 'x',
                    worktreePath: '/tmp/x'
                }
            }
        }]
    ] as Array<[string, Partial<SessionSummary>]>)('reports %s changes as relevant', (_field, change) => {
        const current = makeSummary()
        const next = makeSummary({ ...change, activeAt: 11_000 })

        expect(isRenderIrrelevantPatch(current, next)).toBe(false)
    })

    it('reports a thinkingRevision-only move as relevant even when thinking itself is unchanged (#1717)', () => {
        // A revision bump with no visible change still has to persist into
        // the cache: skipping it here leaves the cache holding a STALE
        // revision, which lets a later, out-of-order patch (dated between
        // the two) win a comparison it should have lost and drag `thinking`
        // back to a stale value.
        const current = makeSummary({ thinking: false, thinkingRevision: 10 })
        const next = makeSummary({ thinking: false, thinkingRevision: 12, activeAt: 11_000 })

        expect(isRenderIrrelevantPatch(current, next)).toBe(false)
    })

    it('reports a hubGeneration-only move as relevant even when nothing else changes (#1717 cold-review round 30)', () => {
        // Same reasoning as the revision-only case above: skipping this
        // leaves the cache holding a STALE hubGeneration, which could mask
        // a later patch's own thinkingRevision gate from recognizing a
        // restart it should.
        const current = makeSummary({ thinking: false, hubGeneration: 'process-a' })
        const next = makeSummary({ thinking: false, hubGeneration: 'process-b', activeAt: 11_000 })

        expect(isRenderIrrelevantPatch(current, next)).toBe(false)
    })

    it('reports attachedJob.startedAt changes as relevant', () => {
        const job = {
            key: 'beets',
            label: 'beets',
            status: 'running' as const,
            heartbeatAt: 100,
            startedAt: 100,
            updatedAt: 100
        }
        const current = makeSummary({ attachedJob: job })
        const next = makeSummary({
            attachedJob: { ...job, startedAt: 50 },
            activeAt: 11_000
        })
        expect(isRenderIrrelevantPatch(current, next)).toBe(false)
    })
})

describe('isRenderIrrelevantSessionPatch', () => {
    const session = {
        id: 'session-1',
        active: true,
        thinking: false,
        activeAt: 1_000,
        updatedAt: 2_000,
        model: 'opus',
        effort: null,
        permissionMode: 'default',
        serviceTier: null
    } as unknown as Session

    it('treats a sub-minute activeAt keep-alive as irrelevant', () => {
        // Relative age stays in the `just now` bucket until 60s; accepting
        // every ~10s heartbeat would thrash the full chat tree for no visible change.
        expect(isRenderIrrelevantSessionPatch(session, {
            active: true,
            thinking: false,
            activeAt: 11_000,
            model: 'opus',
            effort: null,
            permissionMode: 'default',
            serviceTier: null
        })).toBe(true)
    })

    it('treats an activeAt move of at least one minute as render-relevant', () => {
        // Live sessions need the cached stamp to advance so the header does
        // not flip from `just now` to `1m ago` while keep-alives continue.
        expect(isRenderIrrelevantSessionPatch(session, {
            active: true,
            thinking: false,
            activeAt: 1_000 + 60_000,
            model: 'opus',
            effort: null,
            permissionMode: 'default',
            serviceTier: null
        })).toBe(false)
    })

    it('reports a changed field as relevant even alongside a new activeAt', () => {
        expect(isRenderIrrelevantSessionPatch(session, {
            thinking: true,
            activeAt: 11_000
        })).toBe(false)
    })

    it('reports a field the session does not carry yet as relevant', () => {
        // scratchlistUpdatedAt is absent from the cached session, so the patch
        // genuinely adds information and must not be dropped.
        expect(isRenderIrrelevantSessionPatch(session, {
            activeAt: 11_000,
            scratchlistUpdatedAt: 5_000
        })).toBe(false)
    })

    it('treats an empty patch as irrelevant', () => {
        expect(isRenderIrrelevantSessionPatch(session, {})).toBe(true)
    })
})

describe('applySessionDetailPatch (PR #897 review, Copilot keep-alive)', () => {
    const session = {
        id: 'session-1',
        active: true,
        thinking: false,
        activeAt: 1_000,
        updatedAt: 2_000,
        model: 'gpt-5',
        effort: null,
        permissionMode: 'default',
        collaborationMode: undefined,
        copilotAgentMode: 'interactive',
        serviceTier: null,
        metadataVersion: 1,
        agentStateVersion: 1,
        todosUpdatedAt: 0,
        teamStateUpdatedAt: 0
    } as unknown as Session

    it('applies a copilotAgentMode keep-alive change to the detail session', () => {
        // Hub emits copilotAgentMode from markSessionActive keep-alives. The
        // field-by-field mapper must copy it — otherwise detailPatched=true
        // suppresses invalidation and SessionChat keeps the stale mode.
        const next = applySessionDetailPatch(session, {
            active: true,
            thinking: false,
            activeAt: 11_000,
            copilotAgentMode: 'plan'
        })
        expect(next).not.toBeNull()
        expect(next?.copilotAgentMode).toBe('plan')
        expect(next?.activeAt).toBe(11_000)
    })

    it('returns null for a keep-alive that only repeats the current Copilot mode', () => {
        expect(applySessionDetailPatch(session, {
            active: true,
            thinking: false,
            activeAt: 11_000,
            copilotAgentMode: 'interactive'
        })).toBeNull()
    })

    it('ignores a stale thinking patch that arrived after a fresher one on the other SSE stream (cold-review round 27)', () => {
        // Incremental patches ride the same two unordered streams a full
        // session snapshot does, so without an ordering value a stale
        // `thinking` patch could still overwrite a fresher one.
        const thinkingSession = { ...session, thinking: false, thinkingRevision: 2 } as unknown as Session
        expect(applySessionDetailPatch(thinkingSession, {
            thinking: true,
            thinkingRevision: 1
        })).toBeNull()
    })

    it('still applies a genuinely newer thinking patch', () => {
        const thinkingSession = { ...session, thinking: false, thinkingRevision: 2 } as unknown as Session
        const next = applySessionDetailPatch(thinkingSession, {
            thinking: true,
            thinkingRevision: 3
        })
        expect(next?.thinking).toBe(true)
        expect(next?.thinkingRevision).toBe(3)
    })

    it('does not get fooled by an identical thinkingAt across two distinct transitions', () => {
        // `thinkingAt` is the CLI's clamped alive-report time, not a
        // hub-issued revision — two transitions can carry the identical
        // value. `thinkingRevision` orders them correctly regardless.
        const thinkingSession = { ...session, thinking: false, thinkingAt: 1_000, thinkingRevision: 4 } as unknown as Session
        expect(applySessionDetailPatch(thinkingSession, {
            thinking: true,
            thinkingAt: 1_000,
            thinkingRevision: 3
        })).toBeNull()
    })

    it('applies a reported thinkingRevision of 0 even when the cached one is higher (#1717)', () => {
        // `thinkingRevision` lives only in the hub's in-memory cache — a
        // restart resets every session's counter to 0, but this cached
        // Session keeps whatever higher value it saw from the previous
        // process. A reported 0 must win outright, or a genuinely current
        // post-restart `thinking: false` stays hidden behind the stale one.
        const thinkingSession = { ...session, thinking: true, thinkingRevision: 47 } as unknown as Session
        const next = applySessionDetailPatch(thinkingSession, {
            thinking: false,
            thinkingRevision: 0
        })
        expect(next?.thinking).toBe(false)
        expect(next?.thinkingRevision).toBe(0)
    })

    it('trusts a patch from a different hubGeneration even with a small positive revision (#1717 cold-review round 30)', () => {
        // The revision-0 exception above only covers the instant nothing
        // has ticked yet after a restart. If some OTHER session's activity
        // bumps the restarted hub's counter before this patch lands, a
        // small positive revision can still lose to this cached session's
        // much higher pre-restart value — unless the patch's
        // `hubGeneration` differs from the cached session's own, which
        // makes the cached revision stale regardless of its number.
        const thinkingSession = {
            ...session, thinking: true, thinkingRevision: 47, hubGeneration: 'process-a'
        } as unknown as Session
        const next = applySessionDetailPatch(thinkingSession, {
            thinking: false,
            thinkingRevision: 2,
            hubGeneration: 'process-b'
        })
        expect(next?.thinking).toBe(false)
        expect(next?.thinkingRevision).toBe(2)
        expect(next?.hubGeneration).toBe('process-b')
    })

    it('rejects a reported thinkingRevision of 0 when hubGeneration CONFIRMS no restart happened (#1717 cold-review round 32)', () => {
        // Same generation means a reported 0 is just a number — a
        // genuinely stale, delayed patch from earlier in this same
        // process must not roll back a later revision already applied.
        const thinkingSession = {
            ...session, thinking: true, thinkingRevision: 47, hubGeneration: 'process-a'
        } as unknown as Session
        const next = applySessionDetailPatch(thinkingSession, {
            thinking: false,
            thinkingRevision: 0,
            hubGeneration: 'process-a'
        })
        expect(next).toBeNull()
    })

    it('does not revive active:true via applySessionDetailPatch from a patch stale enough to lose the thinking comparison (#1717 cold-review round 33)', () => {
        // `active`/`activeAt` are presence, not thinking state, but the hub
        // bumps `thinkingRevision` on every path that touches them too
        // (handleSessionAlive, handleSessionEnd, expireInactive) — so a
        // patch too stale to move thinking is too stale to move presence.
        const stoppedSession = {
            ...session, active: false, thinking: false, thinkingRevision: 50, hubGeneration: 'process-a'
        } as unknown as Session
        const next = applySessionDetailPatch(stoppedSession, {
            active: true,
            thinking: true,
            thinkingRevision: 40,
            hubGeneration: 'process-a'
        })
        expect(next).toBeNull()
    })
})

describe('activeTurnStartedAt session patches (#2783)', () => {
    const idle = {
        id: 'session-1',
        active: true,
        thinking: false,
        activeAt: 1_000,
        updatedAt: 11_000,
        activeTurnStartedAt: null,
        metadataVersion: 1,
        agentStateVersion: 1,
        todosUpdatedAt: 0,
        teamStateUpdatedAt: 0
    } as unknown as Session
    const queuedTurnPatch = { thinking: true, activeTurnStartedAt: 20_000, updatedAt: 20_000 }

    beforeEach(() => {
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
    })
    afterEach(() => vi.unstubAllGlobals())

    it('sets the turn start, keeps it when omitted, and clears it on null', () => {
        const started = applySessionDetailPatch(idle, queuedTurnPatch)
        expect(started?.activeTurnStartedAt).toBe(20_000)
        const kept = applySessionDetailPatch(started!, { updatedAt: 21_000 })
        expect(kept?.activeTurnStartedAt).toBe(20_000)
        const cleared = applySessionDetailPatch(kept!, { thinking: false, activeTurnStartedAt: null })
        expect(cleared?.activeTurnStartedAt).toBeNull()
    })

    it('keeps Fork/Branch on the completed turn while a queued prompt has not been invoked yet', () => {
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.session('session-1'), { session: idle })
        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1', data: queuedTurnPatch
        }))
        const cached = queryClient.getQueryData<{ session: Session }>(queryKeys.session('session-1'))!.session
        expect(cached.activeTurnStartedAt).toBe(20_000)
        // The queued prompt is not in the visible blocks yet: only the
        // completed turn is. With a stale null turn start the running check
        // would anchor on u1 and report no safe boundary at all.
        const blocks = [
            { kind: 'user-text', id: 'u1', localId: null, createdAt: 10_000, invokedAt: 10_000, text: 'hi' },
            { kind: 'agent-text', id: 'a1', localId: null, createdAt: 11_000, text: 'done' }
        ] as unknown as VisibleChatBlock[]
        expect(findLatestCompletedBoundaryId(blocks, cached.thinking, cached.activeTurnStartedAt ?? null))
            .toBe('agent-text:a1')
        unmount()
    })
})

describe('full session snapshots that arrive late (#2710)', () => {
    const snapshot = (overrides: Record<string, unknown>) => ({
        ...makeSummary({ id: 'session-1' }), namespace: 'default', seq: 1, createdAt: 1,
        agentState: null, thinkingAt: 1_000, active: true, activeAt: 1_000, thinking: true,
        activeTurnStartedAt: 1_000, thinkingRevision: 2, hubGeneration: 'process-a',
        ...overrides
    })
    const receive = (data: unknown) => act(() => FakeEventSource.instances[0]?.simulateMessage({
        type: 'session-updated', sessionId: 'session-1', data
    }))
    const footer = { status: 'done', at: 2_000, note: null }

    function renderRunningSession() {
        const hook = renderUseSSE()
        hook.queryClient.setQueryData(queryKeys.sessions, { sessions: [] })
        receive(snapshot({}))
        return {
            ...hook,
            chat: () => hook.queryClient.getQueryData<{ session: Session }>(queryKeys.session('session-1'))!.session,
            listRow: () => hook.queryClient.getQueryData<SessionsResponse>(queryKeys.sessions)!.sessions[0]!
        }
    }

    beforeEach(() => {
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
    })
    afterEach(() => vi.unstubAllGlobals())

    it('keeps chat and list idle but still applies the footer', () => {
        const { chat, listRow, unmount } = renderRunningSession()
        receive({
            thinking: false, thinkingConfirmed: true, thinkingAt: 3_000, thinkingRevision: 3,
            hubGeneration: 'process-a', activeTurnStartedAt: null, activeAt: 3_000
        })
        receive(snapshot({ lastNotify: footer, notifyUpdatedAt: 2_000 }))

        expect(chat()).toMatchObject({
            thinking: false, thinkingConfirmed: true, thinkingAt: 3_000, thinkingRevision: 3,
            activeTurnStartedAt: null, activeAt: 3_000, lastNotify: footer
        })
        expect(listRow()).toMatchObject({ thinking: false, lastNotify: footer })
        unmount()
    })

    const ended = {
        active: false, activeAt: 1_000, thinking: false, activeTurnStartedAt: null,
        thinkingRevision: 3, hubGeneration: 'process-a',
        backgroundTaskCount: 0, backgroundTasks: [], derivedToolWork: false
    }
    const working = {
        backgroundTaskCount: 1, backgroundTasks: [{ id: 'task-1', type: 'shell', description: 'build' }], derivedToolWork: true
    }

    it('does not bring an ended session or its background work back in the chat', () => {
        const { chat, listRow, unmount } = renderRunningSession()
        receive(ended)
        receive(snapshot({ ...working, lastNotify: footer }))

        expect(chat()).toMatchObject({ ...ended, lastNotify: footer })
        expect(listRow().active).toBe(false)
        unmount()
    })

    it('does not let a chat fetch already under way bring the session back', async () => {
        const { queryClient, chat, unmount } = renderRunningSession()
        const captured = chat()
        const read = vi.fn(async (): Promise<{ session: Session }> => ({ session: { ...captured, ...ended } }))
            .mockImplementationOnce(async () => {
                receive(ended)
                receive(snapshot({ ...working, lastNotify: footer }))
                expect(chat().lastNotify).toEqual(footer)
                return { session: captured }
            })

        const { session } = await readSessionWithLiveUpdates(queryClient, 'session-1', read)
        expect(session).toMatchObject(ended)
        unmount()
    })

    const idle = {
        thinking: false, thinkingConfirmed: true, thinkingRevision: 3,
        hubGeneration: 'process-a', activeTurnStartedAt: null
    }

    it('does not let a late footer override a chat fetch that already has the next turn', async () => {
        const { queryClient, chat, unmount } = renderRunningSession()
        receive(idle)
        const nextTurn = { thinking: true, thinkingConfirmed: false, thinkingRevision: 4, activeTurnStartedAt: 4_000 }
        const response = { session: { ...chat(), ...nextTurn } }

        const { session } = await readSessionWithLiveUpdates(queryClient, 'session-1', async () => {
            receive(snapshot({ lastNotify: footer }))
            expect(chat().lastNotify).toEqual(footer)
            return response
        })
        expect(session).toMatchObject(nextTurn)
        unmount()
    })

    it('still ignores a late snapshot after a chat fetch that saw the turn end', async () => {
        const { queryClient, chat, unmount } = renderRunningSession()
        const captured = chat()
        const result = await readSessionWithLiveUpdates(queryClient, 'session-1', async () => {
            receive({ ...idle, activeAt: 3_000 })
            return { session: captured }
        })
        queryClient.setQueryData(queryKeys.session('session-1'), result)
        receive(snapshot({ lastNotify: footer }))

        expect(chat()).toMatchObject({ ...idle, activeAt: 3_000, lastNotify: footer })
        unmount()
    })

    it('still ignores a late snapshot after a chat fetch that saw a reconnect and a second stop', async () => {
        const { queryClient, chat, unmount } = renderRunningSession()
        receive(snapshot({ ...ended, thinkingRevision: 2 }))
        const captured = chat()
        const reconnect = { active: true, activeAt: 2_000, thinkingRevision: 3 }
        const result = await readSessionWithLiveUpdates(queryClient, 'session-1', async () => {
            receive({ ...reconnect, hubGeneration: 'process-a' })
            receive({ ...ended, activeAt: 2_000, thinkingRevision: 4 })
            return { session: captured }
        })
        queryClient.setQueryData(queryKeys.session('session-1'), result)
        receive(snapshot({ ...reconnect, lastNotify: footer }))

        expect(chat()).toMatchObject({ ...ended, activeAt: 2_000, thinkingRevision: 4, lastNotify: footer })
        unmount()
    })

    const reconnect = { active: true, activeAt: 3_000, thinking: false, thinkingRevision: 4, hubGeneration: 'process-a' }
    const queuedTurn = {
        active: true, thinking: true, thinkingConfirmed: false,
        activeTurnStartedAt: 4_000, thinkingRevision: 5, hubGeneration: 'process-a'
    }

    it.each([
        ['in order', [reconnect, queuedTurn]],
        ['out of order', [queuedTurn, reconnect]]
    ])('keeps a reconnect and its queued turn that arrive %s while a chat fetch is verifying a stop', async (_name, updates) => {
        const { queryClient, chat, unmount } = renderRunningSession()
        const captured = chat()
        const read = vi.fn(async (): Promise<{ session: Session }> => {
            updates.forEach(receive)
            return { session: { ...captured, ...ended } }
        }).mockImplementationOnce(async () => {
            receive(ended)
            return { session: captured }
        })
        const result = await readSessionWithLiveUpdates(queryClient, 'session-1', read)
        expect(read).toHaveBeenCalledTimes(2)
        queryClient.setQueryData(queryKeys.session('session-1'), result)
        receive(snapshot({ ...ended, lastNotify: footer }))

        expect(chat()).toMatchObject({ ...queuedTurn, activeAt: 3_000, lastNotify: footer })
        unmount()
    })

    it.each([
        ['in order', [ended, reconnect]],
        ['out of order', [reconnect, ended]]
    ])('does not bring background work back when a stop and a reconnect arrive %s during a chat fetch', async (_name, updates) => {
        const { queryClient, chat, unmount } = renderRunningSession()
        receive(working)
        const captured = chat()
        const started = { derivedToolWork: true }
        const read = vi.fn(async (): Promise<{ session: Session }> => ({
            session: { ...captured, ...ended, ...reconnect, ...started }
        })).mockImplementationOnce(async () => {
            updates.forEach(receive)
            receive(started)
            return { session: captured }
        })

        const { session } = await readSessionWithLiveUpdates(queryClient, 'session-1', read)
        expect(session).toMatchObject({ ...reconnect, backgroundTaskCount: 0, backgroundTasks: [], ...started })
        expect(read).toHaveBeenCalledTimes(2)
        unmount()
    })

    it('drops ended background work even if the session restarts again while a chat fetch is verified', async () => {
        const { queryClient, chat, unmount } = renderRunningSession()
        receive(working)
        const captured = chat()
        const read = vi.fn(async () => {
            receive(reconnect)
            receive(ended)
            return { session: captured }
        })

        const { session } = await readSessionWithLiveUpdates(queryClient, 'session-1', read)
        expect(session).toMatchObject({ ...reconnect, backgroundTaskCount: 0, backgroundTasks: [], derivedToolWork: false })
        expect(read).toHaveBeenCalledTimes(2)
        unmount()
    })

    it.each([
        ['reconnect patch', reconnect],
        // Resuming moves presence but not the revision.
        ['resume snapshot', snapshot({ ...ended, active: true, activeAt: 3_000 })],
        ['resume snapshot from the moment it stopped', snapshot({ ...ended, active: true })]
    ])('keeps a returning session online, and later stopped, when its next turn overtakes the %s', (_name, update) => {
        const { chat, unmount } = renderRunningSession()
        receive(ended)
        receive(queuedTurn)
        receive(update)
        expect(chat()).toMatchObject(queuedTurn)
        // A late snapshot still moves the clock forward; a late patch does not.
        if ('id' in update) expect(chat().activeAt).toBe(update.activeAt)

        receive({ ...ended, activeAt: update.activeAt, thinkingRevision: 6 })
        receive(update)
        expect(chat().active).toBe(false)
        unmount()
    })

    it.each([
        ['a newer revision', { thinkingRevision: 3 }],
        ['another hub process', { thinkingRevision: 1, hubGeneration: 'process-b' }],
        ['revision 0 when a restart cannot be ruled out', { thinkingRevision: 0, hubGeneration: undefined }]
    ])('applies a snapshot with %s', (_name, order) => {
        const { chat, listRow, unmount } = renderRunningSession()
        receive(snapshot({ ...order, thinking: false, active: false }))

        expect(chat()).toMatchObject({ thinking: false, active: false, thinkingRevision: order.thinkingRevision })
        expect(listRow()).toMatchObject({ thinking: false, active: false })
        unmount()
    })
})

describe('useSSE user-activity ordering', () => {
    beforeEach(() => {
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
    })
    afterEach(() => vi.unstubAllGlobals())

    it('ignores agent/status updates, promotes new input, and rejects stale replay', () => {
        const { queryClient, unmount } = renderUseSSE()
        const sessions = [
            makeSummary({ id: 'new', createdAt: 3_000, lastUserMessageAt: 8_000 }),
            makeSummary({ id: 'old', createdAt: 1_000, lastUserMessageAt: 5_000 })
        ]
        queryClient.setQueryData(queryKeys.sessions, { sessions })
        const patch = (sessionId: string, data: Record<string, unknown>) => act(() => {
            FakeEventSource.instances[0]?.simulateMessage({ type: 'session-updated', sessionId, data })
        })
        const read = () => queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)!.sessions
        for (let i = 0; i < 10; i++) {
            patch('old', { updatedAt: 90_000 + i, thinking: true, active: true })
            patch('new', { updatedAt: 100_000 + i, thinking: false, active: false })
            expect(read().map(s => s.id)).toEqual(['new', 'old'])
        }
        patch('old', { lastUserMessageAt: 200_000 })
        expect(read().map(s => s.id)).toEqual(['old', 'new'])
        patch('old', { lastUserMessageAt: 4_000 })
        expect(read()[0]!.lastUserMessageAt).toBe(200_000)
        expect(read().map(s => s.id)).toEqual(['old', 'new'])
        unmount()
    })

    it('preserves the issued question across an older full snapshot, then accepts its removal', () => {
        const { queryClient, unmount } = renderUseSSE()
        const id = 'session-1'
        const detail = queryKeys.session(id)
        const initial = {
            ...makeSummary(), namespace: 'default', seq: 1, createdAt: 1, thinkingAt: 0,
            agentStateVersion: 1, agentState: {}
        }
        const pending = { requests: { question: { tool: 'request_user_input', arguments: {}, instanceId: 'issued' } } }
        const deliver = (data: unknown) => act(() => {
            FakeEventSource.instances[0]?.simulateMessage({ type: 'session-updated', sessionId: id, data })
        })
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary()] })
        deliver(initial)
        deliver({ agentState: { version: 2, value: pending } })
        expect(queryClient.getQueryData(detail)).toMatchObject({ session: { agentStateVersion: 2, agentState: pending } })

        deliver({ ...initial, pinned: true })
        expect(queryClient.getQueryData(detail)).toMatchObject({
            session: { pinned: true, agentStateVersion: 2, agentState: pending }
        })
        expect(queryClient.getQueryData(queryKeys.sessions)).toMatchObject({
            sessions: [{ pinned: true, agentStateVersion: 2, pendingRequestsCount: 1 }]
        })

        deliver({ ...initial, agentStateVersion: 3, agentState: { requests: {} } })
        expect(queryClient.getQueryData(detail)).toMatchObject({
            session: { agentStateVersion: 3, agentState: { requests: {} } }
        })
        unmount()
    })

    it('observes an expiry even without a detail row to patch during a cold fetch', async () => {
        const { queryClient, unmount } = renderUseSSE()
        let resolve!: (value: { session: Session }) => void
        const stopped = { active: false, activeAt: 10, thinking: false, activeTurnStartedAt: null } as Session
        const fetch = vi.fn().mockImplementationOnce(() => new Promise(done => { resolve = done })).mockResolvedValue({ session: stopped })
        const read = readSessionWithLiveUpdates(queryClient, 'cold', fetch)
        act(() => FakeEventSource.instances[0]?.simulateMessage({ type: 'session-updated', sessionId: 'cold',
            data: { active: false, activeAt: 10, thinking: false, activeTurnStartedAt: null } }))
        resolve({ session: { active: true, activeAt: 10, thinking: true, activeTurnStartedAt: 5 } as Session })
        expect((await read).session).toMatchObject({ active: false, activeAt: 10, thinking: false, activeTurnStartedAt: null })
        unmount()
    })

    it('preserves the user timestamp through a stale full-session event', () => {
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({ id: 'session-1', lastUserMessageAt: 9_000 })] })
        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: {
                ...makeSummary(), id: 'session-1', namespace: 'default', seq: 1,
                createdAt: 1, agentState: null, thinkingAt: 0, lastUserMessageAt: 1_000
            }
        }))
        const data = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        expect(data?.sessions[0]?.lastUserMessageAt).toBe(9_000)
        unmount()
    })

    it('keeps an overflow request visible through an SSE agentState patch, after its oldest 200 siblings are dismissed (cold-review round 24)', () => {
        // The REST projection already passes dismissal keys into
        // computePendingRequestRefs, prioritizing an undismissed request
        // over a dismissed one past the 200-ref cap. This incremental SSE
        // patch path recomputed the same field without them, so it reverted
        // to plain oldest-first truncation — a 201st request arriving by
        // patch, genuinely unanswered, dropped off the capped list the web
        // actually reads until the next full refresh.
        const { queryClient, unmount } = renderUseSSE()
        // Explicit, strictly-ascending `createdAt` so oldest-first truncation
        // has an unambiguous newest-of-201 to drop — ids alone sort
        // lexicographically ('r200' < 'r3'), which would mask the bug.
        const requests: Record<string, { tool: string; arguments: Record<string, never>; createdAt: number }> = {}
        for (let i = 0; i < 200; i++) requests[`r${i}`] = { tool: 'Bash', arguments: {}, createdAt: i }
        const dismissedKeys = Array.from({ length: 200 }, (_, i) => `request:r${i}`)
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({
            id: 'session-1',
            pendingRequestsCount: 200,
            agentStateVersion: 1,
            blockedAck: { at: Date.now(), reason: 'handled', keys: dismissedKeys }
        })] })

        // A new, 201st (and NEWEST) request arrives via an incremental
        // agentState patch — not a full-session refresh.
        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: { agentState: { version: 2, value: { requests: { ...requests, r200: { tool: 'Bash', arguments: {}, createdAt: 300 } } } } }
        }))

        const data = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        const refs = data?.sessions[0]?.pendingRequestRefs ?? []
        expect(refs.map((r) => r.id)).toContain('r200')
        unmount()
    })

    it('keeps an overflow request visible through a delayed full-session SSE snapshot (cold-review round 26)', () => {
        // Round 25 fixed this gap in the REST list path
        // (`reconcileDelayedListSession`). The SAME gap exists in THIS path
        // — a full session object can arrive on either the global or the
        // session-scoped SSE stream with no ordering between them, and
        // `pendingRequestRefs` was only re-gated by `agentStateVersion`, not
        // by the notify/dismissal revision a delayed snapshot can also be
        // stale on.
        const { queryClient, unmount } = renderUseSSE()
        const richerRefs = [
            { id: 'r0', kind: 'permission' as const, since: 0 },
            { id: 'r200', kind: 'input' as const, since: 300 }
        ]
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({
            id: 'session-1',
            agentStateVersion: 1,
            notifyUpdatedAt: 10,
            pendingRequestRefs: richerRefs
        })] })

        // A full-session snapshot arrives with the SAME agentStateVersion
        // (the underlying requests never changed) but an OLDER notify
        // revision — captured before the dismissal that surfaced r200 — and
        // its own (stale) refs computed without it.
        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: {
                ...makeSummary(), id: 'session-1', namespace: 'default', seq: 1,
                createdAt: 1, agentState: null, thinkingAt: 0,
                agentStateVersion: 1, notifyUpdatedAt: 8,
                pendingRequestRefs: [{ id: 'r0', kind: 'permission', since: 0 }]
            }
        }))

        const data = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        const refs = data?.sessions[0]?.pendingRequestRefs ?? []
        expect(refs.map((r) => r.id)).toContain('r200')
        unmount()
    })

    it('keeps pendingRequestRefs in sync with a newer agentState rather than pinned to a stale notify revision (#1717)', () => {
        // `pendingRequestRefs`' CONTENT describes the same request set
        // `pendingRequestsCount`/`pendingRequestKinds` do, which move on
        // `agentStateVersion` — gating refs on EITHER staleness signal
        // alone (#1717 bot review) kept EXISTING's refs even when
        // incoming's `agentStateVersion` was strictly newer, describing a
        // request the fresher agentState had already replaced.
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({
            id: 'session-1',
            agentStateVersion: 5,
            notifyUpdatedAt: 20,
            pendingRequestRefs: [{ id: 'answered-request', kind: 'permission', since: 1 }]
        })] })

        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: {
                ...makeSummary(), id: 'session-1', namespace: 'default', seq: 1,
                createdAt: 1, thinkingAt: 0,
                // `pendingRequestRefs` is never carried on the wire for a
                // full snapshot — `toSessionSummary` always recomputes it
                // from `agentState`, so the fixture has to describe the
                // underlying request, not the derived ref list.
                agentState: { requests: { 'new-request': { tool: 'Bash', arguments: {}, createdAt: 2 } } },
                agentStateVersion: 6, notifyUpdatedAt: 10
            }
        }))

        const data2 = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        const refs2 = data2?.sessions[0]?.pendingRequestRefs ?? []
        expect(refs2.map((r) => r.id)).toEqual(['new-request'])
        unmount()
    })

    it('keeps a newer thinking=false when a delayed full-session SSE snapshot still shows thinking=true (cold-review round 26)', () => {
        // Same gap as `reconcileDelayedListSession`'s Major, in this OTHER
        // path that populates the list: a full-session snapshot can arrive
        // on either SSE stream with no ordering between them, so one stream
        // can deliver a stale `thinking: true` after the other already
        // delivered the idle patch that ended the turn.
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({
            id: 'session-1', thinking: false, thinkingConfirmed: true, thinkingRevision: 2
        })] })

        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: {
                ...makeSummary(), id: 'session-1', namespace: 'default', seq: 1,
                createdAt: 1, agentState: null, thinkingAt: 0,
                thinking: true, thinkingConfirmed: false, thinkingRevision: 1
            }
        }))

        const data = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        expect(data?.sessions[0]?.thinking).toBe(false)
        expect(data?.sessions[0]?.thinkingRevision).toBe(2)
        unmount()
    })

    it('applies a reported thinkingRevision of 0 in a full-session snapshot even when the cached one is higher (#1717)', () => {
        // `thinkingRevision` lives only in the hub's in-memory cache — a
        // restart resets every session's counter to 0, but this cached row
        // keeps whatever higher value it saw from the previous process. A
        // reported 0 must win outright, or a genuinely current post-restart
        // `thinking: false` stays hidden behind the stale cached one.
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({
            id: 'session-1', thinking: true, thinkingConfirmed: true, thinkingRevision: 47
        })] })

        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: {
                ...makeSummary(), id: 'session-1', namespace: 'default', seq: 1,
                createdAt: 1, agentState: null, thinkingAt: 0,
                thinking: false, thinkingConfirmed: true, thinkingRevision: 0
            }
        }))

        const data = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        expect(data?.sessions[0]?.thinking).toBe(false)
        expect(data?.sessions[0]?.thinkingRevision).toBe(0)
        unmount()
    })

    it('trusts a full-session snapshot from a different hubGeneration even with a small positive revision (#1717 cold-review round 30)', () => {
        // The revision-0 exception alone only covers the instant nothing
        // has ticked yet after a restart — a small positive revision from
        // the new process can still lose to a much higher cached
        // pre-restart value unless `hubGeneration` itself is compared.
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({
            id: 'session-1', thinking: true, thinkingConfirmed: true, thinkingRevision: 47, hubGeneration: 'process-a'
        })] })

        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: {
                ...makeSummary(), id: 'session-1', namespace: 'default', seq: 1,
                createdAt: 1, agentState: null, thinkingAt: 0,
                thinking: false, thinkingConfirmed: true, thinkingRevision: 2, hubGeneration: 'process-b'
            }
        }))

        const data = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        expect(data?.sessions[0]?.thinking).toBe(false)
        expect(data?.sessions[0]?.thinkingRevision).toBe(2)
        unmount()
    })

    it('rejects a reported thinkingRevision of 0 in a full-session snapshot when hubGeneration CONFIRMS no restart happened (#1717 cold-review round 32)', () => {
        // The revision-0 exception exists for when a restart cannot be
        // ruled out. When `hubGeneration` confirms the opposite — the
        // cached row and the snapshot are the SAME process — a reported 0
        // is just a number: a genuinely stale, delayed snapshot from
        // earlier in this same process must not roll back a later
        // revision already applied.
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({
            id: 'session-1', thinking: true, thinkingConfirmed: true, thinkingRevision: 47, hubGeneration: 'process-a'
        })] })

        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: {
                ...makeSummary(), id: 'session-1', namespace: 'default', seq: 1,
                createdAt: 1, agentState: null, thinkingAt: 0,
                thinking: false, thinkingConfirmed: true, thinkingRevision: 0, hubGeneration: 'process-a'
            }
        }))

        const data = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        expect(data?.sessions[0]?.thinking).toBe(true)
        expect(data?.sessions[0]?.thinkingRevision).toBe(47)
        unmount()
    })

    it('does not revive active:true via a full-session snapshot stale enough to lose the thinking comparison (#1717 cold-review round 33)', () => {
        // `active`/`activeAt` are presence, not thinking state, but the hub
        // bumps `thinkingRevision` on every path that touches them too
        // (handleSessionAlive, handleSessionEnd, expireInactive) — so a
        // snapshot too stale to move thinking is too stale to move
        // presence either.
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({
            id: 'session-1', active: false, thinking: false, thinkingRevision: 50, hubGeneration: 'process-a'
        })] })

        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: {
                ...makeSummary(), id: 'session-1', namespace: 'default', seq: 1,
                createdAt: 1, agentState: null, thinkingAt: 0,
                active: true, thinking: true, thinkingRevision: 40, hubGeneration: 'process-a'
            }
        }))

        const data = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        expect(data?.sessions[0]?.active).toBe(false)
        unmount()
    })

    it('does not get fooled by an identical thinkingAt across two distinct transitions in a full-session snapshot (cold-review round 27)', () => {
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({
            id: 'session-1', thinking: false, thinkingAt: 1_000, thinkingRevision: 4
        })] })

        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: {
                ...makeSummary(), id: 'session-1', namespace: 'default', seq: 1,
                createdAt: 1, agentState: null,
                thinking: true, thinkingAt: 1_000, thinkingRevision: 3
            }
        }))

        const data = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        expect(data?.sessions[0]?.thinking).toBe(false)
        unmount()
    })

    it('ignores a stale thinking patch that arrived after a fresher one on the other SSE stream (cold-review round 27)', () => {
        // The incremental patch path has the SAME exposure as the full
        // snapshot above — it rides the same two unordered streams — but
        // had no mechanism to detect staleness at all until `thinkingRevision`
        // was added to `SessionPatchSchema`.
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({
            id: 'session-1', thinking: false, thinkingConfirmed: true, thinkingRevision: 2
        })] })

        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: { thinking: true, thinkingConfirmed: false, thinkingRevision: 1 }
        }))

        const data = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        expect(data?.sessions[0]?.thinking).toBe(false)
        expect(data?.sessions[0]?.thinkingRevision).toBe(2)
        unmount()
    })

    it('applies an incremental patch reporting thinkingRevision 0 even when the cached one is higher (#1717)', () => {
        // Same restart exposure as the full-snapshot path above: a reported
        // 0 must win outright, since it can only mean either a never-bumped
        // session or a hub process that no longer exists to be "fresher"
        // than.
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({
            id: 'session-1', thinking: true, thinkingConfirmed: true, thinkingRevision: 47
        })] })

        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: { thinking: false, thinkingConfirmed: true, thinkingRevision: 0 }
        }))

        const data = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        expect(data?.sessions[0]?.thinking).toBe(false)
        expect(data?.sessions[0]?.thinkingRevision).toBe(0)
        unmount()
    })

    it('trusts an incremental patch from a different hubGeneration even with a small positive revision (#1717 cold-review round 30)', () => {
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({
            id: 'session-1', thinking: true, thinkingConfirmed: true, thinkingRevision: 47, hubGeneration: 'process-a'
        })] })

        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: { thinking: false, thinkingConfirmed: true, thinkingRevision: 2, hubGeneration: 'process-b' }
        }))

        const data = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        expect(data?.sessions[0]?.thinking).toBe(false)
        expect(data?.sessions[0]?.thinkingRevision).toBe(2)
        unmount()
    })

    it('rejects a reported thinkingRevision of 0 in an incremental patch when hubGeneration CONFIRMS no restart happened (#1717 cold-review round 32)', () => {
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({
            id: 'session-1', thinking: true, thinkingConfirmed: true, thinkingRevision: 47, hubGeneration: 'process-a'
        })] })

        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: { thinking: false, thinkingConfirmed: true, thinkingRevision: 0, hubGeneration: 'process-a' }
        }))

        const data = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        expect(data?.sessions[0]?.thinking).toBe(true)
        expect(data?.sessions[0]?.thinkingRevision).toBe(47)
        unmount()
    })

    it('does not revive active:true via an incremental patch stale enough to lose the thinking comparison (#1717 cold-review round 33)', () => {
        // `active`/`activeAt` are presence, not thinking state, but the hub
        // bumps `thinkingRevision` on every path that touches them too
        // (handleSessionAlive, handleSessionEnd, expireInactive) — so a
        // patch too stale to move thinking is too stale to move presence.
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({
            id: 'session-1', active: false, thinking: false, thinkingRevision: 50, hubGeneration: 'process-a'
        })] })

        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: { active: true, thinking: true, thinkingRevision: 40, hubGeneration: 'process-a' }
        }))

        const data = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        expect(data?.sessions[0]?.active).toBe(false)
        unmount()
    })

    it('still takes a genuinely newer thinking patch through the incremental path', () => {
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({
            id: 'session-1', thinking: false, thinkingRevision: 1
        })] })

        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: { thinking: true, thinkingRevision: 2 }
        }))

        const data = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        expect(data?.sessions[0]?.thinking).toBe(true)
        expect(data?.sessions[0]?.thinkingRevision).toBe(2)
        unmount()
    })

    it('does not get fooled by an identical thinkingAt across two distinct transitions, through either path (cold-review round 27)', () => {
        // `thinkingAt` is the CLI's own clamped alive-report time: two
        // transitions processed within the same clamped-to-"now"
        // millisecond can carry the IDENTICAL value, which a strict `>`
        // check on it could not tell apart. `thinkingRevision` is a counter
        // issued by the hub, not a clock, so it still orders them correctly.
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({
            id: 'session-1', thinking: false, thinkingAt: 1_000, thinkingRevision: 4
        })] })

        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: { thinking: true, thinkingAt: 1_000, thinkingRevision: 3 }
        }))

        const data = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        expect(data?.sessions[0]?.thinking).toBe(false)
        unmount()
    })

    it('end to end: a real idle SSE patch then a delayed, pre-idle GET response keep the blocker visible (cold-review round 27)', () => {
        // The bot's own methodological note on the earlier version of this
        // fix: seeding `thinkingAt`/`thinkingRevision` directly on a hand
        // built fixture tests the GUARD, not the SYSTEM — it never proves
        // the hub's real idle-transition patch actually carries a value the
        // guard can use. This test drives the mechanism instead: a real SSE
        // patch, shaped exactly as `handleSessionAlive`'s emit produces it,
        // lands on the cache FIRST; only THEN does a delayed REST response
        // (captured earlier, while still thinking, with the footer that
        // made it blocked) get reconciled against whatever that real patch
        // left behind.
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({
            id: 'session-1', thinking: true, thinkingConfirmed: true,
            thinkingAt: 1_000, thinkingRevision: 1,
            lastNotify: { status: 'blocked', at: 1_000, note: 'stuck' },
            notifyUpdatedAt: 1
        })] })

        // The real idle-transition patch shape (handleSessionAlive's main
        // emit, round 26/27): the turn ends while the browser's delayed GET
        // (below) is still in flight.
        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: {
                active: true, activeAt: 5_000, thinking: false, thinkingAt: 5_000,
                thinkingRevision: 2, thinkingConfirmed: true, activeTurnStartedAt: null,
                model: null, modelReasoningEffort: null, effort: null, serviceTier: null
            }
        }))

        const afterIdlePatch = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
            ?.sessions[0]
        expect(afterIdlePatch?.thinking).toBe(false)

        // The delayed GET: captured BEFORE the idle transition, while still
        // thinking, carrying the same blocked footer and the OLDER revision.
        const delayedGet = makeSummary({
            id: 'session-1', thinking: true, thinkingConfirmed: true,
            thinkingAt: 1_000, thinkingRevision: 1,
            lastNotify: { status: 'blocked', at: 1_000, note: 'stuck' },
            notifyUpdatedAt: 1
        })
        const reconciled = reconcileDelayedListSession(afterIdlePatch, delayedGet)

        expect(reconciled.thinking).toBe(false)
        unmount()
    })
})
