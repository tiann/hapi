import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState, type ComponentProps, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import type { ApiClient } from '@/api/client'
import type { Machine, SessionSummary } from '@/types/api'
import { useMachines } from '@/hooks/queries/useMachines'
import { useMachineLabels } from '@/hooks/useMachineLabels'
import { useSSE } from '@/hooks/useSSE'
import { updateSessionListView } from '@/hooks/useSessionListView'
import { I18nProvider } from '@/lib/i18n-context'
import { queryKeys } from '@/lib/query-keys'
import { ToastProvider } from '@/lib/toast-context'
import { SessionList, SessionListSearch } from './SessionList'
import { SessionListScrollAnchor } from './SessionListScrollAnchor'

const SEARCH_LABEL = 'Search sessions (title, path, Agent, machine name, ID, and more)'
const SEARCH_PLACEHOLDER = 'Search title/path/Agent/machine/ID…'
const SEARCH_SCOPE_LABEL = 'Search scope'

afterEach(() => cleanup())
beforeEach(() => window.localStorage.clear())

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
    return {
        active: false,
        thinking: false,
        activeAt: 0,
        updatedAt: 0,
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
    }
}

function renderWithProviders(children: ReactNode, client?: QueryClient) {
    const queryClient = client ?? new QueryClient({
        defaultOptions: {
            queries: { retry: false },
            mutations: { retry: false },
        }
    })

    const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
            <ToastProvider>
                <I18nProvider>
                    {children}
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
    return render(children, { wrapper })
}

function makeMachine(overrides: Partial<Machine> & { id: string }): Machine {
    return {
        namespace: 'default',
        seq: 1,
        createdAt: 0,
        updatedAt: 0,
        active: true,
        activeAt: 0,
        metadata: null,
        metadataVersion: 0,
        runnerState: null,
        runnerStateVersion: 0,
        health: null,
        ...overrides
    }
}

function renderSessionList(
    sessions: SessionSummary[],
    apiOrMachinesById?: ApiClient | null | Record<string, Machine>,
    onRefresh: () => Promise<unknown> | void = vi.fn(),
    options: Partial<ComponentProps<typeof SessionList>> = {}
) {
    const isApiClient = Boolean(
        apiOrMachinesById &&
        ('getScratchlistSessionIds' in apiOrMachinesById || typeof (apiOrMachinesById as any).fetch === 'function')
    )
    const api = isApiClient ? (apiOrMachinesById as ApiClient) : null
    const machinesById = isApiClient
        ? options.machinesById
        : (apiOrMachinesById && !('getScratchlistSessionIds' in apiOrMachinesById)
            ? (apiOrMachinesById as Record<string, Machine>)
            : undefined)
    const list = (overrides: typeof options) => (
        <SessionList
            sessions={sessions}
            selectedSessionId={null}
            onSelect={vi.fn()}
            onNewSession={vi.fn()}
            onRefresh={onRefresh}
            isLoading={false}
            renderHeader={false}
            api={api}
            machineLabelsById={{ 'machine-1': 'Mint', 'machine-2': 'Teemo' }}
            machinesById={machinesById}
            {...options}
            {...overrides}
        />
    )
    const rendered = renderWithProviders(list({}))
    return { ...rendered, update: (overrides: typeof options) => rendered.rerender(list(overrides)) }
}

const multiMachineSessions = [
    makeSession({
        id: 'session-m1',
        updatedAt: 100,
        metadata: { path: '/work/hapi', machineId: 'machine-1', agentSessionId: 'thread-1' }
    }),
    makeSession({
        id: 'session-m2',
        updatedAt: 90,
        metadata: { path: '/work/docs', machineId: 'machine-2', agentSessionId: 'thread-2' }
    })
]

function pullToRefresh() {
    const scrollContainer = document.querySelector('.session-list-scrollbar-left') as HTMLElement
    fireEvent.touchStart(scrollContainer, { touches: [{ clientY: 100 }] })
    fireEvent.touchMove(scrollContainer, { touches: [{ clientY: 180 }] })
    fireEvent.touchEnd(scrollContainer)
}

describe('online machine refresh', () => {
    const mint = makeMachine({ id: 'machine-1' })
    const teemo = makeMachine({ id: 'machine-2' })

    beforeEach(() => {
        vi.useFakeTimers()
        localStorage.setItem('hapi-session-list-online-machines-only', 'true')
    })

    afterEach(() => {
        vi.useRealTimers()
        vi.unstubAllGlobals()
    })

    function renderRefresh(getMachines: ApiClient['getMachines'], cached?: Machine[], onRefresh = vi.fn()) {
        const client = new QueryClient({ defaultOptions: { queries: { retry: 3, retryDelay: 100 } } })
        if (cached) client.setQueryData(queryKeys.machines, { machines: cached })
        const source = { onmessage: vi.fn<(event: MessageEvent<string>) => void>(), close: vi.fn() }
        vi.stubGlobal('EventSource', vi.fn(function () { return source }))
        const api = { getMachines } as ApiClient
        function Sidebar() {
            useSSE({ enabled: true, token: 'test', baseUrl: 'http://hub.test', subscription: { all: true }, onEvent: vi.fn() })
            const { machines, listState, refetch } = useMachines(api, true)
            const labels = useMachineLabels(machines)
            return <SessionList
                sessions={multiMachineSessions}
                machineLabelsById={labels}
                machinesById={Object.fromEntries(machines.map(machine => [machine.id, machine]))}
                machineListState={listState}
                onRetryMachines={refetch}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={onRefresh}
                isLoading={false}
                api={null}
            />
        }
        renderWithProviders(<Sidebar />, client)
        return (machineId: string, data?: Machine | { active: boolean } | null) => {
            const event = { type: 'machine-updated', machineId, data }
            source.onmessage(new MessageEvent('message', { data: JSON.stringify(event) }))
        }
    }

    async function advance(milliseconds: number) {
        await act(async () => { await vi.advanceTimersByTimeAsync(milliseconds) })
    }

    it('refreshes the online filter on pull without restarting a pending request', async () => {
        const first = Promise.withResolvers<{ machines: Machine[] }>()
        const getMachines = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({ machines: [teemo] })
        renderRefresh(getMachines, [mint])
        pullToRefresh()
        await advance(100)
        expect(getMachines).toHaveBeenCalledTimes(1)
        first.resolve({ machines: [mint] })
        await advance(100)
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
        act(() => updateSessionListView({ onlineMachinesOnly: false }))
        pullToRefresh()
        await advance(100)
        expect(getMachines).toHaveBeenCalledTimes(1)
        act(() => updateSessionListView({ onlineMachinesOnly: true }))
        pullToRefresh()
        await advance(100)
        expect(getMachines).toHaveBeenCalledTimes(2)
        expect(screen.queryByTitle('/work/hapi')).toBeNull()
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
    })

    it.each([true, false])('allows another pull while a machine refresh stalls (filter enabled=%s)', async enabled => {
        const stalled = Promise.withResolvers<{ machines: Machine[] }>()
        const getMachines = vi.fn().mockResolvedValueOnce({ machines: [mint] }).mockReturnValue(stalled.promise)
        const onRefresh = vi.fn().mockResolvedValue(undefined)
        renderRefresh(getMachines, undefined, onRefresh)
        await advance(100)

        pullToRefresh()
        await advance(100)
        expect(onRefresh).toHaveBeenCalledTimes(1)
        expect(getMachines).toHaveBeenCalledTimes(2)
        if (!enabled) act(() => updateSessionListView({ onlineMachinesOnly: false }))
        expect(screen.queryByText('Refreshing…')).toBeNull()

        pullToRefresh()
        await advance(100)
        expect(onRefresh).toHaveBeenCalledTimes(2)
        expect(getMachines).toHaveBeenCalledTimes(2)
        stalled.resolve({ machines: [teemo] })
        await advance(100)
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
    })

    it.each([false, true])('loads machines without AbortSignal.any (filter enabled=%s)', async enabled => {
        vi.stubGlobal('AbortSignal', class LegacyAbortSignal {})
        localStorage.setItem('hapi-session-list-online-machines-only', String(enabled))
        const getMachines = vi.fn().mockResolvedValue({ machines: [mint] })
        renderRefresh(getMachines)
        await advance(1000)
        expect(getMachines).toHaveBeenCalledTimes(1)
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
        expect(Boolean(screen.queryByTitle('/work/docs'))).toBe(!enabled)
        expect(screen.queryByRole('alert')).toBeNull()
    })

    const recoveryCases = [
        { cached: true, recovery: 'manual' },
        { cached: false, recovery: 'manual' },
        { cached: true, recovery: 'SSE' },
        { cached: false, recovery: 'SSE' }
    ]

    it.each(recoveryCases)('recovers after two timeouts via $recovery (cached=$cached)', async ({ cached, recovery }) => {
        const getMachines = vi.fn<ApiClient['getMachines']>(signal => new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        }))
        const emit = renderRefresh(getMachines, cached ? [mint] : undefined)
        await advance(14_000)
        expect(getMachines).toHaveBeenCalledTimes(1)
        expect(getMachines.mock.calls[0][0]?.aborted).toBe(false)

        await advance(2_000)
        expect(getMachines).toHaveBeenCalledTimes(2)
        expect(getMachines.mock.calls[0][0]?.aborted).toBe(true)
        expect(getMachines.mock.calls[1][0]?.aborted).toBe(false)
        expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()

        await advance(15_000)
        expect(getMachines.mock.calls[1][0]?.aborted).toBe(true)
        expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
        if (cached) expect(screen.getByTitle('/work/hapi')).toBeTruthy()
        await advance(60_000)
        expect(getMachines).toHaveBeenCalledTimes(2)

        getMachines.mockResolvedValue({ machines: [teemo] })
        if (recovery === 'manual') fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
        else emit(teemo.id, teemo)
        await advance(100)
        expect(getMachines).toHaveBeenCalledTimes(3)
        expect(screen.queryByTitle('/work/hapi')).toBeNull()
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
        expect(screen.queryByRole('alert')).toBeNull()
    })

    it('keeps the sidebar loading while the first machine retry is paused offline', async () => {
        const getMachines = vi.fn().mockRejectedValueOnce(new Error('Unavailable'))
            .mockResolvedValue({ machines: [mint] })
        renderRefresh(getMachines)
        await advance(10)
        try {
            onlineManager.setOnline(false)
            await advance(1000)
            expect(getMachines).toHaveBeenCalledTimes(1)
            expect(screen.queryByText('No sessions match your filters.')).toBeNull()
            expect(screen.getByText('Loading machines…')).toBeTruthy()
        } finally {
            onlineManager.setOnline(true)
        }
        await advance(1000)
        expect(getMachines).toHaveBeenCalledTimes(2)
        expect(screen.queryByText('Loading machines…')).toBeNull()
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
    })

    it('retains cached rows and offers Retry when a background refresh fails', async () => {
        const getMachines = vi.fn().mockRejectedValue(new Error('Unavailable'))
        renderRefresh(getMachines, [mint])
        await advance(1000)
        expect(getMachines).toHaveBeenCalledTimes(2)
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
        expect(screen.getByRole('alert')).toHaveTextContent('Machine list may be outdated')
        getMachines.mockResolvedValue({ machines: [teemo] })
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
        await advance(1000)
        expect(screen.queryByRole('alert')).toBeNull()
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
        expect(screen.queryByTitle('/work/hapi')).toBeNull()
    })

    it('keeps an offline machine hidden when a later refresh fails', async () => {
        const getMachines = vi.fn().mockResolvedValueOnce({ machines: [mint, teemo] })
            .mockRejectedValue(new TypeError('Failed to fetch'))
        const emit = renderRefresh(getMachines)
        await advance(100)
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
        emit(mint.id, { active: false })
        await advance(100)
        expect(screen.queryByTitle('/work/hapi')).toBeNull()

        pullToRefresh()
        await advance(1000)
        expect(getMachines).toHaveBeenCalledTimes(3)
        expect(screen.queryByTitle('/work/hapi')).toBeNull()
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
        expect(screen.getByRole('alert')).toHaveTextContent('Machine list may be outdated')
        expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    })

    it('keeps cached sessions visible and signals a paused retry until reconnect', async () => {
        const getMachines = vi.fn().mockRejectedValue(new Error('Unavailable'))
        const emit = renderRefresh(getMachines, [mint])
        await advance(1000)
        getMachines.mockResolvedValue({ machines: [teemo] })
        try {
            onlineManager.setOnline(false)
            fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
            emit(mint.id, mint)
            emit(teemo.id)
            await advance(1000)
            expect(screen.getByTitle('/work/hapi')).toBeTruthy()
            expect(screen.getByText('Loading machines…')).toBeTruthy()
            expect(getMachines).toHaveBeenCalledTimes(2)
        } finally {
            onlineManager.setOnline(true)
        }
        await advance(1000)
        expect(getMachines).toHaveBeenCalledTimes(3)
        expect(screen.queryByText('Loading machines…')).toBeNull()
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
    })

    it.each(['empty', 'paused', 'unrelated', 'offline before retry', 'offline during retry'])(
        'waits for a successful refresh before reporting no matches (%s)',
        async scenario => {
            const cached = scenario === 'unrelated' ? [makeMachine({ id: 'other' })]
                : scenario.startsWith('offline') ? [mint] : []
            const getMachines = vi.fn().mockRejectedValue(new Error('Unavailable'))
            const emit = renderRefresh(getMachines, cached)
            await advance(1000)
            if (scenario === 'offline before retry') emit(mint.id, { active: false })
            await advance(10)
            expect(screen.getByRole('alert')).toHaveTextContent('Machine list may be outdated')

            const retry = Promise.withResolvers<{ machines: Machine[] }>()
            getMachines.mockReturnValue(retry.promise)
            try {
                if (scenario === 'paused') onlineManager.setOnline(false)
                fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
                await advance(10)
                if (scenario === 'offline during retry') emit(mint.id, { active: false })
                await advance(1000)
                expect(getMachines).toHaveBeenCalledTimes(scenario === 'paused' ? 2 : 3)
                expect(screen.queryByText('No sessions match your filters.')).toBeNull()
                expect(screen.getByText('Loading machines…')).toBeTruthy()
            } finally {
                onlineManager.setOnline(true)
            }
            retry.resolve({ machines: [] })
            await advance(1000)
            expect(getMachines).toHaveBeenCalledTimes(3)
            expect(screen.getByText('No sessions match your filters.')).toBeTruthy()
            expect(screen.queryByText('Loading machines…')).toBeNull()
        }
    )

    it('verifies an old snapshot after an offline event and keeps newly discovered machines', async () => {
        const first = Promise.withResolvers<{ machines: Machine[] }>()
        const getMachines = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({ machines: [teemo] })
        const emit = renderRefresh(getMachines, [mint])
        expect(getMachines).toHaveBeenCalledTimes(1)
        emit(mint.id, { active: false })
        await advance(10)
        expect(screen.queryByTitle('/work/hapi')).toBeNull()
        first.resolve({ machines: [mint, teemo] })
        await advance(10)
        expect(screen.queryByTitle('/work/hapi')).toBeNull()
        await advance(1000)
        expect(getMachines).toHaveBeenCalledTimes(2)
        expect(screen.queryByTitle('/work/hapi')).toBeNull()
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
        expect(screen.queryByRole('alert')).toBeNull()
    })

    it.each([undefined, { active: true }])('coalesces incomplete events during the initial load (%j)', async data => {
        const first = Promise.withResolvers<{ machines: Machine[] }>()
        const getMachines = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({ machines: [mint] })
        const emit = renderRefresh(getMachines)
        emit(mint.id, data)
        await advance(100)
        emit(mint.id, data)
        await advance(100)
        expect(getMachines).toHaveBeenCalledTimes(1)
        first.resolve({ machines: [] })
        await advance(1000)
        expect(getMachines).toHaveBeenCalledTimes(2)
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
    })

    it.each([
        { cached: false, delay: 5 },
        { cached: true, delay: 5 },
        { cached: true, delay: 5, heartbeat: true },
        { cached: false, delay: 50 },
        { cached: true, delay: 50 }
    ])('lets a manual Retry cover queued machine updates (%j)', async ({ cached, delay, heartbeat }) => {
        const getMachines = vi.fn().mockRejectedValue(new Error('Unavailable'))
        const emit = renderRefresh(getMachines, cached ? [mint] : undefined)
        await advance(1000)
        expect(getMachines).toHaveBeenCalledTimes(2)
        getMachines.mockImplementationOnce(() => new Promise(resolve => {
            setTimeout(() => resolve({ machines: [teemo] }), delay)
        }))
        emit(teemo.id, cached && !heartbeat ? undefined : teemo)
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
        await advance(1000)
        expect(getMachines).toHaveBeenCalledTimes(3)
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
        expect(screen.queryByRole('alert')).toBeNull()

        getMachines.mockResolvedValue({ machines: [mint] })
        emit(teemo.id)
        await advance(100)
        expect(getMachines).toHaveBeenCalledTimes(4)
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
    })

    it('still refreshes an incomplete update after another machine sends a full record', async () => {
        const getMachines = vi.fn().mockResolvedValueOnce({ machines: [] }).mockResolvedValue({ machines: [mint, teemo] })
        const emit = renderRefresh(getMachines)
        await advance(100)
        emit(teemo.id)
        emit(mint.id, mint)
        await advance(100)
        expect(getMachines).toHaveBeenCalledTimes(2)
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
    })

    it('batches incomplete events when the machine list is idle', async () => {
        const getMachines = vi.fn().mockResolvedValueOnce({ machines: [mint] }).mockResolvedValue({ machines: [teemo] })
        const emit = renderRefresh(getMachines)
        await advance(100)
        emit(mint.id)
        emit(teemo.id, { active: true })
        await advance(100)
        expect(getMachines).toHaveBeenCalledTimes(2)
        expect(screen.queryByTitle('/work/hapi')).toBeNull()
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
    })

    it.each([{ cached: undefined }, { cached: [] }, { cached: [mint] }])(
        'recovers from HTTP errors on the next batch of machine notifications (%j)',
        async ({ cached }) => {
            const getMachines = vi.fn().mockRejectedValue(new Error('HTTP 503'))
            const emit = renderRefresh(getMachines, cached)
            await advance(5000)
            expect(getMachines).toHaveBeenCalledTimes(2)
            expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()

            getMachines.mockResolvedValue({ machines: [teemo] })
            emit(mint.id)
            emit(teemo.id, { active: true })
            await advance(1000)
            expect(getMachines).toHaveBeenCalledTimes(3)
            expect(screen.queryByRole('alert')).toBeNull()
            expect(screen.queryByTitle('/work/hapi')).toBeNull()
            expect(screen.getByTitle('/work/docs')).toBeTruthy()
        }
    )

    it('applies a full heartbeat immediately and repairs a stale list after HTTP failures', async () => {
        const getMachines = vi.fn().mockRejectedValue(new Error('HTTP 503'))
        const emit = renderRefresh(getMachines, [mint])
        await advance(1000)
        expect(getMachines).toHaveBeenCalledTimes(2)
        const refresh = Promise.withResolvers<{ machines: Machine[] }>()
        getMachines.mockReturnValue(refresh.promise)
        emit(teemo.id, teemo)
        emit(teemo.id, teemo)
        await advance(100)
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
        expect(getMachines).toHaveBeenCalledTimes(3)

        refresh.resolve({ machines: [teemo] })
        await advance(100)
        expect(screen.queryByTitle('/work/hapi')).toBeNull()
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
        expect(screen.queryByRole('alert')).toBeNull()
        emit(teemo.id, teemo)
        await advance(1000)
        expect(getMachines).toHaveBeenCalledTimes(3)
    })

    it.each([{ active: false }, null])('applies an offline event before recovering from a network error (%j)', async data => {
        const getMachines = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
        const emit = renderRefresh(getMachines, [mint])
        await advance(1000)
        getMachines.mockResolvedValue({ machines: [teemo] })
        emit(mint.id, data)
        await advance(5)
        expect(screen.queryByTitle('/work/hapi')).toBeNull()
        expect(getMachines).toHaveBeenCalledTimes(2)
        await advance(1000)
        expect(getMachines).toHaveBeenCalledTimes(3)
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
        expect(screen.queryByRole('alert')).toBeNull()
    })

    it('retries only once per heartbeat batch while HTTP keeps failing with a cached list', async () => {
        const getMachines = vi.fn().mockRejectedValue(new Error('HTTP 503'))
        const emit = renderRefresh(getMachines, [])
        await advance(1000)
        emit(mint.id, mint)
        emit(teemo.id, teemo)
        await advance(50)
        emit(mint.id, mint)
        await advance(60_000)
        expect(getMachines).toHaveBeenCalledTimes(4)
        expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
    })

    it.each([mint, { active: false }, null])('reloads the missing list after two HTTP failures on a machine update (%j)', async data => {
        const getMachines = vi.fn().mockRejectedValue(new Error('HTTP 503'))
        const emit = renderRefresh(getMachines)
        await advance(5000)
        expect(getMachines).toHaveBeenCalledTimes(2)
        expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()

        getMachines.mockResolvedValue({ machines: data?.active ? [mint, teemo] : [teemo] })
        emit(mint.id, data)
        emit(mint.id, data)
        await advance(1000)
        expect(getMachines).toHaveBeenCalledTimes(3)
        expect(screen.queryByRole('alert')).toBeNull()
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
        expect(Boolean(screen.queryByTitle('/work/hapi'))).toBe(Boolean(data?.active))
    })

    it('adds an online machine to a cached empty list without another request', async () => {
        const getMachines = vi.fn().mockResolvedValue({ machines: [] })
        const emit = renderRefresh(getMachines)
        await advance(100)
        emit(mint.id, mint)
        await advance(1000)
        expect(getMachines).toHaveBeenCalledTimes(1)
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
    })

    it('keeps a full online event with the pending initial request', async () => {
        const first = Promise.withResolvers<{ machines: Machine[] }>()
        const getMachines = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({ machines: [mint, teemo] })
        const emit = renderRefresh(getMachines)
        emit(mint.id, mint)
        await advance(100)
        expect(getMachines).toHaveBeenCalledTimes(1)
        first.resolve({ machines: [teemo] })
        await advance(1000)
        expect(getMachines).toHaveBeenCalledTimes(2)
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
    })

    it('retries once for events during a refresh and starts a new refresh for later events', async () => {
        const first = Promise.withResolvers<{ machines: Machine[] }>()
        const second = Promise.withResolvers<{ machines: Machine[] }>()
        const getMachines = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
            .mockResolvedValue({ machines: [teemo] })
        const emit = renderRefresh(getMachines, [mint])
        for (const request of [first, second]) {
            emit(teemo.id)
            await advance(100)
            emit(teemo.id, { active: true })
            request.resolve({ machines: [mint] })
            await advance(200)
        }
        await advance(5000)
        expect(getMachines).toHaveBeenCalledTimes(2)
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()

        emit(teemo.id)
        emit(teemo.id, { active: true })
        await advance(1000)
        expect(getMachines).toHaveBeenCalledTimes(3)
        expect(screen.queryByRole('alert')).toBeNull()
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
    })

    it.each([
        { first: 'HTTP error', second: 'conflict', cached: false },
        { first: 'conflict', second: 'HTTP error', cached: false },
        { first: 'HTTP error', second: 'conflict', cached: true },
        { first: 'conflict', second: 'HTTP error', cached: true }
    ])('shares one retry across mixed failures ($first then $second, cached=$cached)', async ({ first, second, cached }) => {
        const requests = [first, second].map(failure => ({
            failure,
            ...Promise.withResolvers<{ machines: Machine[] }>()
        }))
        const getMachines = vi.fn().mockReturnValueOnce(requests[0].promise).mockReturnValueOnce(requests[1].promise)
            .mockResolvedValue({ machines: [mint] })
        const emit = renderRefresh(getMachines, cached ? [teemo] : undefined)
        for (const request of requests) {
            if (request.failure === 'HTTP error') {
                request.reject(new Error('HTTP 503'))
            } else {
                emit(mint.id, mint)
                request.resolve({ machines: [] })
            }
            await advance(200)
        }
        await advance(5000)
        expect(getMachines).toHaveBeenCalledTimes(2)
        expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()

        emit(mint.id, cached ? mint : undefined)
        await advance(1000)
        expect(getMachines).toHaveBeenCalledTimes(3)
        expect(screen.queryByRole('alert')).toBeNull()
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
        expect(screen.queryByTitle('/work/docs')).toBeNull()
    })

    const original = makeMachine({
        id: mint.id,
        seq: 5,
        metadata: { host: 'mint', platform: 'linux', happyCliVersion: '1', displayName: 'Original' },
        health: { collectedAt: 100, cpuPercent: 12, memoryPercent: 88 }
    })
    const renamed = { ...original, seq: 6, metadataVersion: 1, metadata: { ...original.metadata!, displayName: 'Renamed' } }
    const heartbeat = { ...original, activeAt: 200, health: { ...original.health!, collectedAt: 200, cpuPercent: 23 } }
    const recreated = { ...renamed, createdAt: 300, activeAt: 300, seq: 1 }

    it.each([
        { name: 'rename', snapshot: original, events: [renamed], expected: 'Renamed' },
        { name: 'heartbeat', snapshot: original, events: [heartbeat], expected: /CPU 23%/ },
        { name: 'newer snapshot', snapshot: renamed, events: [original], expected: 'Renamed' },
        { name: 'older replay', snapshot: original, events: [renamed, original], expected: 'Renamed' },
        { name: 'recreated machine', snapshot: recreated, events: [original], expected: 'Renamed' }
    ])('keeps the newer online machine record ($name)', async ({ snapshot, events, expected }) => {
        const first = Promise.withResolvers<{ machines: Machine[] }>()
        const getMachines = vi.fn().mockReturnValue(first.promise)
        const emit = renderRefresh(getMachines, [original])
        for (const event of events) emit(mint.id, event)
        first.resolve({ machines: [snapshot] })
        await advance(1000)
        emit(mint.id, original)
        await advance(100)
        expect(getMachines).toHaveBeenCalledTimes(1)
        expect(screen.getByText(expected)).toBeTruthy()
    })

    it.each(recoveryCases)('recovers after two conflicting responses via $recovery (cached=$cached)', async ({ cached, recovery }) => {
        const first = Promise.withResolvers<{ machines: Machine[] }>()
        const second = Promise.withResolvers<{ machines: Machine[] }>()
        const getMachines = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
            .mockResolvedValue({ machines: [teemo] })
        const emit = renderRefresh(getMachines, cached ? [mint, teemo] : undefined)
        expect(getMachines).toHaveBeenCalledTimes(1)
        emit(teemo.id, { active: false })
        first.resolve({ machines: [mint, teemo] })
        await advance(200)
        expect(getMachines).toHaveBeenCalledTimes(2)
        emit(mint.id, mint)
        second.resolve({ machines: [] })
        await advance(200)
        expect(getMachines).toHaveBeenCalledTimes(2)
        expect(screen.getByRole('alert')).toBeTruthy()
        await advance(5000)
        expect(getMachines).toHaveBeenCalledTimes(2)
        const alert = screen.getByRole('alert')
        expect(alert).toHaveTextContent(cached ? 'Machine list may be outdated' : 'Could not load online machines')
        expect(Boolean(screen.queryByTitle('/work/hapi'))).toBe(cached)
        expect(screen.queryByTitle('/work/docs')).toBeNull()
        const retry = within(alert).getByRole('button', { name: 'Retry' })
        if (recovery === 'manual') fireEvent.click(retry)
        else emit(teemo.id, teemo)
        await advance(1000)
        expect(getMachines).toHaveBeenCalledTimes(3)
        expect(screen.queryByRole('alert')).toBeNull()
        expect(screen.queryByTitle('/work/hapi')).toBeNull()
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
    })

    it('does not refetch when the last event for each machine agrees with the response', async () => {
        const first = Promise.withResolvers<{ machines: Machine[] }>()
        const getMachines = vi.fn().mockReturnValue(first.promise)
        const emit = renderRefresh(getMachines, [mint, teemo])
        emit(mint.id, { active: false })
        emit(mint.id, mint)
        emit(teemo.id, null)
        first.resolve({ machines: [mint] })
        await advance(1000)
        expect(getMachines).toHaveBeenCalledTimes(1)
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
        expect(screen.queryByTitle('/work/docs')).toBeNull()
        expect(screen.queryByRole('alert')).toBeNull()
    })
})

describe('SessionList machine filter', () => {
    beforeEach(() => {
        window.localStorage.clear()
    })

    it.each(['reconnect', 'disable filter', 'change selection'])(
        'keeps a manually folded member list until navigation (%s)',
        scenario => {
            localStorage.setItem('hapi-session-list-online-machines-only', 'true')
            const metadata = { path: '/work/hapi', machineId: 'machine-1' }
            const sessions = [
                makeSession({ id: 'leader', active: true, metadata: { ...metadata, name: 'Leader' } }),
                ...['first', 'second'].map(id => makeSession({
                    id, active: true, metadata: { ...metadata, name: id, groupLeaderId: 'leader' }
                }))
            ]
            const machines = { 'machine-1': makeMachine({ id: 'machine-1' }) }
            const { update } = renderSessionList(sessions, machines, vi.fn(), { selectedSessionId: 'first' })
            const toggle = () => screen.getByRole('button', { name: /2 members/ })
            expect(toggle()).toHaveAttribute('aria-expanded', 'true')
            fireEvent.click(toggle())
            expect(toggle()).toHaveAttribute('aria-expanded', 'false')

            update({ machinesById: {} })
            expect(screen.queryByTitle('/work/hapi')).toBeNull()
            if (scenario === 'change selection') {
                update({ machinesById: {}, selectedSessionId: 'second' })
                update({ machinesById: machines, selectedSessionId: 'second' })
            } else {
                if (scenario === 'disable filter') act(() => updateSessionListView({ onlineMachinesOnly: false }))
                else update({ machinesById: machines })
                expect(toggle()).toHaveAttribute('aria-expanded', 'false')
                update({ selectedSessionId: 'second' })
            }
            expect(toggle()).toHaveAttribute('aria-expanded', 'true')
            expect(screen.getByRole('button', { name: /second/ })).toBeTruthy()
        }
    )

    it.each(['reconnect', 'toggle', 'status', 'delete'])(
        'preserves project expansion and preview size only while the project exists (%s)',
        scenario => {
            localStorage.setItem('hapi-session-preview-limit', '2')
            localStorage.setItem('hapi-session-list-online-machines-only', 'true')
            const sessions = Array.from({ length: 4 }, (_, index) => makeSession({
                id: `archived-${index}`,
                updatedAt: 100 - index,
                metadata: { path: '/work/hapi', name: `Task ${index + 1}`, machineId: 'machine-1' }
            }))
            const machines = { 'machine-1': makeMachine({ id: 'machine-1' }) }
            const { update } = renderSessionList(sessions, machines)
            fireEvent.click(screen.getByTitle('/work/hapi'))
            fireEvent.click(screen.getByRole('button', { name: 'Expand 2' }))
            expect(screen.getByRole('button', { name: /Task 4/ })).toBeTruthy()

            if (scenario === 'delete') update({ sessions: [] })
            else if (scenario === 'status') act(() => updateSessionListView({ status: 'active' }))
            else update({ machinesById: {} })
            expect(screen.queryByTitle('/work/hapi')).toBeNull()

            if (scenario === 'toggle') act(() => updateSessionListView({ onlineMachinesOnly: false }))
            else if (scenario === 'status') act(() => updateSessionListView({ status: 'all' }))
            else update({ machinesById: machines })
            const header = screen.getByTitle('/work/hapi')
            if (scenario === 'delete') {
                expect(header).toHaveAttribute('aria-expanded', 'false')
                fireEvent.click(header)
                expect(screen.queryByRole('button', { name: /Task 4/ })).toBeNull()
            } else {
                expect(header).toHaveAttribute('aria-expanded', 'true')
                expect(screen.getByRole('button', { name: /Task 4/ })).toBeTruthy()
            }
        }
    )

    it('reopens Pinned when Online machines only is cleared while Blocked only stays on', () => {
        const pins = ['machine-1', 'machine-2'].map(machineId => makeSession({
            id: machineId,
            globalPinned: true,
            updatedAt: Date.now(),
            metadata: { machineId, name: machineId, path: '/work/hapi' },
            lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' }
        }))
        renderSessionList(pins, { 'machine-1': makeMachine({ id: 'machine-1' }) })
        const header = () => screen.getByTitle('Pinned sessions')
        const toggleOnline = () => fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Online machines only' }))
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        toggleOnline()
        expect(document.querySelector('[data-session-id="machine-1"]')).toBeTruthy()
        expect(document.querySelector('[data-session-id="machine-2"]')).toBeNull()

        fireEvent.click(header())
        expect(header()).toHaveAttribute('aria-expanded', 'false')
        toggleOnline()
        expect(header()).toHaveAttribute('aria-expanded', 'true')
        expect(document.querySelector('[data-session-id="machine-2"]')).toBeTruthy()
    })

    it('keeps online history and excludes offline and unidentified sessions before grouping', () => {
        const sessions = [
            ...multiMachineSessions,
            makeSession({ id: 'unknown', metadata: { path: '/work/unknown', name: 'Unknown machine' } }),
            makeSession({ id: 'live', active: true, metadata: { path: '/work/live', machineId: 'machine-1' } })
        ]
        renderSessionList(sessions, {
            'machine-1': makeMachine({ id: 'machine-1' }),
            'machine-2': makeMachine({ id: 'machine-2', active: false })
        })
        expect(screen.getByTitle('/work/unknown')).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Online machines only' }))
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
        expect(screen.getByTitle('/work/live')).toBeTruthy()
        expect(screen.queryByTitle('/work/docs')).toBeNull()
        expect(screen.queryByTitle('/work/unknown')).toBeNull()
        expect(screen.queryByRole('group', { name: 'Filter sessions by machine' })).toBeNull()
        fireEvent.click(screen.getByRole('menuitemradio', { name: 'Archived only' }))
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
        expect(screen.queryByTitle('/work/live')).toBeNull()
        fireEvent.click(screen.getByRole('menuitemradio', { name: 'Active only' }))
        expect(screen.queryByTitle('/work/hapi')).toBeNull()
        expect(screen.getByTitle('/work/live')).toBeTruthy()
        fireEvent.click(screen.getByRole('menuitem', { name: 'Reset to default' }))
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
        expect(screen.getByTitle('/work/unknown')).toBeTruthy()
        expect(localStorage.getItem('hapi-session-list-online-machines-only')).toBeNull()
    })

    it('falls back to all when the selected machine disconnects without navigating away', () => {
        localStorage.setItem('hapi-session-list-online-machines-only', 'true')
        localStorage.setItem('hapi-session-list-machine-filter', 'machine-2')
        const onSelect = vi.fn()
        const mint = makeMachine({ id: 'machine-1' })
        const both = { 'machine-1': mint, 'machine-2': makeMachine({ id: 'machine-2' }) }
        const { update } = renderSessionList(multiMachineSessions, both, vi.fn(), {
            selectedSessionId: 'session-m2', onSelect
        })
        expect(screen.queryByTitle('/work/hapi')).toBeNull()
        update({ machinesById: { 'machine-1': mint } })
        expect(screen.queryByTitle('/work/docs')).toBeNull()
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
        update({ machinesById: {} })
        expect(screen.getByText('No sessions match your filters.')).toBeTruthy()
        update({ machinesById: both })
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
        expect(screen.queryByTitle('/work/hapi')).toBeNull()
        expect(onSelect).not.toHaveBeenCalled()
    })

    it('hides the summary when the only known machine is offline', () => {
        localStorage.setItem('hapi-session-list-online-machines-only', 'true')
        renderSessionList(multiMachineSessions, {
            'machine-1': makeMachine({ id: 'machine-1', active: false })
        })
        expect(screen.queryByText('Mint')).toBeNull()
        expect(screen.getByText('No sessions match your filters.')).toBeTruthy()
    })

    it.each([false, true])('keeps an online Gemini archive before and during content search (offline selected=%s)', async selected => {
        localStorage.setItem('hapi-session-list-online-machines-only', 'true')
        const copies = multiMachineSessions.map((session, index) => makeSession({
            id: session.id,
            updatedAt: selected ? 100 - index : 100 + index,
            metadata: {
                ...session.metadata!,
                flavor: 'gemini',
                agentSessionId: 'shared',
                nativeIdDedup: { field: 'geminiSessionId', value: 'shared', machineId: null, bindingId: null }
            }
        }))
        const searchSessionContent = vi.fn().mockResolvedValue({
            results: copies.map(session => ({
                session,
                match: { messageId: session.id, role: 'user', seq: 1, createdAt: 1, snippet: 'query result' }
            }))
        })
        const api = { searchSessionContent, getScratchlistSessionIds: async () => [] } as unknown as ApiClient
        renderSessionList(copies, api, vi.fn(), {
            machinesById: { 'machine-1': makeMachine({ id: 'machine-1' }) },
            selectedSessionId: selected ? 'session-m2' : null
        })
        expect(screen.queryByTitle('/work/hapi')).toBeTruthy()
        expect(screen.queryByTitle('/work/docs')).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        fireEvent.click(screen.getByTestId('session-list-search-scope'))
        fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'query' } })
        await screen.findByText(/query result/)
        expect(searchSessionContent.mock.calls[0][3]).toEqual(['session-m1'])
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
        expect(screen.queryByTitle('/work/docs')).toBeNull()
    })

    it('limits content search candidates and results to online machines', async () => {
        localStorage.setItem('hapi-session-list-online-machines-only', 'true')
        const searchSessionContent = vi.fn().mockResolvedValue({
            results: multiMachineSessions.map(session => ({
                session,
                match: { messageId: session.id, role: 'user', seq: 1, createdAt: 1, snippet: 'query result' }
            }))
        })
        const api = { searchSessionContent, getScratchlistSessionIds: async () => [] } as unknown as ApiClient
        renderSessionList(multiMachineSessions, api, vi.fn(), {
            machinesById: { 'machine-1': makeMachine({ id: 'machine-1' }) }
        })
        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        fireEvent.click(screen.getByTestId('session-list-search-scope'))
        fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'query' } })
        await screen.findByText(/query result/)
        expect(searchSessionContent.mock.calls[0][3]).toEqual(['session-m1'])
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
        expect(screen.queryByTitle('/work/docs')).toBeNull()
    })

    it('lets users retry a failed machine request without disabling the online filter', () => {
        localStorage.setItem('hapi-session-list-online-machines-only', 'true')
        const onRetryMachines = vi.fn()
        const { update } = renderSessionList(multiMachineSessions, {}, vi.fn(), {
            machineListState: 'error',
            onRetryMachines
        })
        fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Retry' }))
        expect(onRetryMachines).toHaveBeenCalledTimes(1)
        update({ machineListState: 'loading' })
        expect(screen.queryByRole('alert')).toBeNull()
        expect(screen.getByText('Loading machines…')).toBeTruthy()
        update({ machineListState: 'ready', machinesById: { 'machine-1': makeMachine({ id: 'machine-1' }) } })
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
        expect(screen.queryByTitle('/work/docs')).toBeNull()
    })

    it('distinguishes unavailable machine data from an empty online list', () => {
        localStorage.setItem('hapi-session-list-online-machines-only', 'true')
        const { update } = renderSessionList(multiMachineSessions, {}, vi.fn(), { machineListState: 'loading' })
        expect(screen.getByText('Loading machines…')).toBeTruthy()
        expect(screen.queryByText('No sessions match your filters.')).toBeNull()
        update({ machineListState: 'error' })
        expect(screen.getByRole('alert')).toHaveTextContent('Could not load online machines')
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Online machines only' }))
        expect(screen.queryByRole('alert')).toBeNull()
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
    })

    it('shows a compact summary row instead of filter chips on a single machine', () => {
        renderSessionList([
            makeSession({
                id: 'session-1',
                updatedAt: 100,
                metadata: { path: '/work/hapi', machineId: 'machine-1', agentSessionId: 'thread-1' }
            })
        ])

        // One machine has nothing to filter — no bar, no mobile filter menu.
        expect(screen.queryByRole('group', { name: 'Filter sessions by machine' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Filter sessions by machine' })).toBeNull()
        // The machine label and session count stay visible.
        const summary = screen.getByText('Mint').parentElement!
        expect(within(summary).getByText('(1)')).toBeTruthy()
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
    })

    it('shows machine health inline on the single-machine summary row', () => {
        renderSessionList(
            [
                makeSession({
                    id: 'session-1',
                    updatedAt: 100,
                    metadata: { path: '/work/hapi', machineId: 'machine-1', agentSessionId: 'thread-1' }
                })
            ],
            {
                'machine-1': makeMachine({
                    id: 'machine-1',
                    health: { collectedAt: 100, cpuPercent: 12, memoryPercent: 88 }
                })
            }
        )

        expect(screen.getByText('CPU 12% · RAM 88%')).toBeTruthy()
    })

    it('shows the summary row for a sole machine with no visible sessions', () => {
        // Fresh install / "active only" filtering: zero session groups, but the
        // sole machine is online and its health must stay visible.
        renderSessionList(
            [],
            {
                'machine-1': makeMachine({
                    id: 'machine-1',
                    health: { collectedAt: 100, cpuPercent: 12, memoryPercent: 88 }
                })
            }
        )

        const summary = screen.getByText('Mint').parentElement!
        expect(within(summary).getByText('(0)')).toBeTruthy()
        expect(screen.getByText('CPU 12% · RAM 88%')).toBeTruthy()
    })

    it('shows the filter bar and machine-suffixed group titles with multiple machines', () => {
        renderSessionList(multiMachineSessions)

        expect(screen.getByRole('group', { name: 'Filter sessions by machine' })).toBeTruthy()
        // Mobile (below md) counterpart: the session and machine filters share
        // one compact filter icon and menu.
        const filterButtons = screen.getAllByRole('button', { name: 'Sort and filter' })
        expect(filterButtons).toHaveLength(1)
        expect(screen.getByRole('button', { name: /All \(2\)/ })).toBeTruthy()
        const hapiHeader = screen.getByTitle('/work/hapi')
        expect(within(hapiHeader).getByText('hapi')).toBeTruthy()
        expect(within(hapiHeader).getByText('Mint')).toBeTruthy()
        const docsHeader = screen.getByTitle('/work/docs')
        expect(within(docsHeader).getByText('docs')).toBeTruthy()
        expect(within(docsHeader).getByText('Teemo')).toBeTruthy()
    })

    it('disambiguates colliding basenames on the same machine while keeping cross-machine basenames compact', () => {
        renderSessionList([
            makeSession({
                id: 'session-work-hapi',
                updatedAt: 100,
                metadata: { path: '/Users/dev/work/hapi', machineId: 'machine-1', agentSessionId: 'thread-1' }
            }),
            makeSession({
                id: 'session-oss-hapi',
                updatedAt: 95,
                metadata: { path: '/Users/dev/oss/hapi', machineId: 'machine-1', agentSessionId: 'thread-2' }
            }),
            makeSession({
                id: 'session-teemo-hapi',
                updatedAt: 90,
                metadata: { path: '/Users/dev/work/hapi', machineId: 'machine-2', agentSessionId: 'thread-3' }
            })
        ])

        const workHeader = screen.getAllByTitle('/Users/dev/work/hapi')
        expect(workHeader).toHaveLength(2)
        expect(within(workHeader[0]).getByText('work/hapi')).toBeTruthy()
        expect(within(workHeader[0]).getByText('Mint')).toBeTruthy()
        const ossHeader = screen.getByTitle('/Users/dev/oss/hapi')
        expect(within(ossHeader).getByText('oss/hapi')).toBeTruthy()
        expect(within(ossHeader).getByText('Mint')).toBeTruthy()
        expect(within(workHeader[1]).getByText('hapi')).toBeTruthy()
        expect(within(workHeader[1]).getByText('Teemo')).toBeTruthy()
    })

    it('filters directory groups when a machine chip is selected', () => {
        renderSessionList(multiMachineSessions)

        fireEvent.click(screen.getByRole('button', { name: /^Teemo \(1\)/ }))

        expect(screen.queryByTitle('/work/hapi')).toBeNull()
        const docsHeader = screen.getByTitle('/work/docs')
        expect(within(docsHeader).getByText('docs')).toBeTruthy()
        // Machine suffix disappears once a single machine is selected
        expect(within(docsHeader).queryByText('Teemo')).toBeNull()
        expect(window.localStorage.getItem('hapi-session-list-machine-filter')).toBe('machine-2')
    })

    it('uses the persisted unread view as the unified filter state through patches and reset', () => {
        window.localStorage.setItem('hapi-session-list-unread-only', 'true')
        const readState = (readRevision: number) => ({ readRevision, manualUnread: false, version: 0 })
        renderSessionList([
            makeSession({ id: 'unread-only', updatedAt: 500, contentRevision: 1, readState: readState(0), metadata: { path: '/work/unread', name: 'Unread row' } }),
            makeSession({ id: 'read-only', updatedAt: 500, contentRevision: 1, readState: readState(1), metadata: { path: '/work/read', name: 'Read row' } })
        ])

        expect(screen.queryByTitle('/work/read')).toBeNull()
        const viewButton = screen.getAllByTestId('session-list-view-button').find(button => !button.closest('[inert]'))!
        fireEvent.click(viewButton)
        fireEvent.click(screen.getByRole('menuitemradio', { name: 'Date created' }))

        expect(screen.getByRole('menuitemcheckbox', { name: 'Unread only' })).toHaveAttribute('aria-checked', 'true')
        expect(screen.queryByTitle('/work/read')).toBeNull()

        fireEvent.click(screen.getByRole('menuitem', { name: 'Reset to default' }))
        expect(screen.getByRole('menuitemcheckbox', { name: 'Unread only' })).toHaveAttribute('aria-checked', 'false')
        expect(screen.getByTitle('/work/read')).toBeTruthy()
    })

    it('keeps the unread-only empty state when online filtering is off', () => {
        localStorage.setItem('hapi-session-list-unread-only', 'true')
        renderSessionList([makeSession({
            id: 'read', contentRevision: 1, readState: { readRevision: 1, manualUnread: false, version: 0 }
        })])
        expect(screen.getByText('No sessions match your filters.')).toBeTruthy()
    })

    it('preserves a selected machine when unread filtering has no matches for it', () => {
        const readState = (readRevision: number) => ({ readRevision, manualUnread: false, version: 0 })
        renderSessionList([
            makeSession({
                id: 'unread-m1',
                updatedAt: 500,
                contentRevision: 1,
                readState: readState(0),
                metadata: { path: '/work/m1-unread', machineId: 'machine-1', name: 'Unread on Mint' }
            }),
            makeSession({
                id: 'read-m2',
                updatedAt: 500,
                contentRevision: 1,
                readState: readState(1),
                metadata: { path: '/work/m2-read', machineId: 'machine-2', name: 'Read on Teemo' }
            })
        ])

        const teemo = screen.getByRole('button', { name: /^Teemo \(1\)$/ })
        fireEvent.click(teemo)
        expect(teemo).toHaveAttribute('aria-pressed', 'true')

        fireEvent.click(screen.getAllByRole('button', { name: 'Sort and filter' })[0])
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Unread only' }))

        expect(screen.getByRole('button', { name: /^Teemo \(1\)$/ })).toHaveAttribute('aria-pressed', 'true')
        expect(screen.queryByTitle('/work/m1-unread')).toBeNull()
        expect(screen.queryByTitle('/work/m2-read')).toBeNull()
        expect(screen.getByText('No sessions match your filters.')).toBeTruthy()
    })

    it('falls back to All when the persisted machine no longer has sessions', () => {
        window.localStorage.setItem('hapi-session-list-machine-filter', 'gone-machine')
        renderSessionList(multiMachineSessions)

        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
        expect(screen.getByRole('button', { name: /All \(2\)/ }).getAttribute('aria-pressed')).toBe('true')
    })

    it('shows an empty state when the search only matches sessions on another machine', () => {
        renderSessionList([
            makeSession({
                id: 'session-alpha',
                updatedAt: 100,
                metadata: { path: '/work/hapi', machineId: 'machine-1', agentSessionId: 'thread-1', name: 'Alpha task' }
            }),
            makeSession({
                id: 'session-beta',
                updatedAt: 90,
                metadata: { path: '/work/docs', machineId: 'machine-2', agentSessionId: 'thread-2', name: 'Beta task' }
            })
        ])

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        fireEvent.change(screen.getByPlaceholderText(SEARCH_PLACEHOLDER), { target: { value: 'alpha' } })
        fireEvent.click(screen.getByRole('button', { name: /^Teemo \(1\)/ }))

        expect(screen.getByText('No sessions match your filters.')).toBeTruthy()
        expect(screen.queryByTitle('/work/hapi')).toBeNull()
        expect(screen.queryByTitle('/work/docs')).toBeNull()
    })

    it('excludes the desktop session filter from the mobile toolbar budget', () => {
        vi.stubGlobal('matchMedia', vi.fn(() => ({
            matches: false,
            media: '(min-width: 768px)',
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn()
        })))
        try {
            renderSessionList(multiMachineSessions, {
                'machine-1': makeMachine({ id: 'machine-1' }),
                'machine-2': makeMachine({ id: 'machine-2' })
            })

            fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
            const input = screen.getByPlaceholderText(SEARCH_PLACEHOLDER)
            fireEvent.change(input, { target: { value: 'a very long collapsed session search query' } })
            fireEvent.blur(input)

            const actions = screen.getByTestId('session-list-header-actions')
            expect(screen.getAllByRole('button', { name: 'Sort and filter' })).toHaveLength(1)
            expect(document.querySelector('[data-measure-id="session-filter"]')).toBeNull()
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('combines session and machine options in the mobile filter menu', () => {
        renderSessionList(multiMachineSessions)

        const mobileTrigger = screen.getAllByRole('button', { name: 'Sort and filter' })
            .find((button) => !button.closest('[inert]'))
        expect(mobileTrigger).toBeTruthy()
        fireEvent.click(mobileTrigger!)

        const menu = screen.getByRole('menu', { name: 'Sort and filter' })
        expect(within(menu).getByRole('group', { name: 'Show' })).toBeTruthy()
        expect(within(menu).getByRole('group', { name: 'Filter sessions by machine' })).toBeTruthy()
        expect(Array.from(menu.querySelectorAll('[role="menuitemradio"], [role="menuitemcheckbox"], [role="menuitem"]')).map((item) => item.textContent?.replace(/\s+/g, ''))).toEqual([
            'Lastmessage',
            'Datecreated',
            'Activefirst',
            'Allsessions',
            'Activeonly',
            'Archivedonly',
            'Onlinemachinesonly',
            'Unreadonly',
            'Updateddate',
            'Activenow',
            'Workingonly',
            'Withdraftsonly',
            'Blockedonly',
            'All(2)',
            'Mint(1)',
            'Teemo(1)'
        ])
        expect(within(menu).getByRole('menuitemradio', { name: /All \(2\)/ })).toBeTruthy()
        expect(within(menu).getByRole('menuitemradio', { name: /Mint \(1\)/ })).toBeTruthy()
        expect(within(menu).getByRole('menuitemradio', { name: /^Teemo \(1\)$/ })).toBeTruthy()
    })
})

describe('SessionList session filter menu', () => {
    it('lists unread, date, active, working, scratchlist, and blocked and closes when clicking outside', () => {
        renderSessionList([
            makeSession({ id: 'session-1', metadata: { path: '/work/hapi', name: 'Session one' } })
        ])

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))

        const menu = screen.getByRole('menu', { name: 'Sort and filter' })
        expect(Array.from(menu.querySelectorAll('[role="menuitemradio"], [role="menuitemcheckbox"], [role="menuitem"]')).map((item) => item.textContent)).toEqual([
            'Last message',
            'Date created',
            'Active first',
            'All sessions',
            'Active only',
            'Archived only',
            'Online machines only',
            'Unread only',
            'Updated date',
            'Active now',
            'Working only',
            'With drafts only',
            'Blocked only'
        ])

        fireEvent.click(screen.getByRole('button', { name: 'Close' }))
        expect(screen.queryByRole('menu', { name: 'Sort and filter' })).toBeNull()
    })

    it('opens the existing date picker from the unified filter menu with high stacking context and navigates months', () => {
        renderSessionList([
            makeSession({ id: 'session-1', metadata: { path: '/work/hapi', name: 'Session one' } })
        ])

        expect(screen.queryByRole('button', { name: 'Filter sessions by update date' })).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))

        const menu = screen.getByRole('menu', { name: 'Sort and filter' })
        fireEvent.click(within(menu).getByRole('menuitem', { name: 'Updated date' }))

        expect(screen.getByRole('menu', { name: 'Sort and filter' })).toBeTruthy()
        const dialog = screen.getByRole('dialog', { name: 'Filter sessions by update date' })
        expect(dialog).toBeTruthy()
        expect(dialog.className).toContain('z-[60]')

        const prevMonthButton = within(dialog).getByRole('button', { name: 'Previous month' })
        const nextMonthButton = within(dialog).getByRole('button', { name: 'Next month' })
        expect(prevMonthButton).toBeTruthy()
        expect(nextMonthButton).toBeTruthy()
        fireEvent.click(prevMonthButton)
        fireEvent.click(nextMonthButton)

        const dayButtons = within(dialog).getAllByRole('button').filter(b => /^\d+$/.test(b.textContent?.trim() || ''))
        expect(dayButtons.length).toBeGreaterThan(0)
        fireEvent.click(dayButtons[0])
        fireEvent.click(dayButtons[Math.min(5, dayButtons.length - 1)])
        expect(screen.queryByRole('dialog', { name: 'Filter sessions by update date' })).toBeNull()
    })

    it('filters by scratchlist session ids using one batch request', async () => {
        const getScratchlistSessionIds = vi.fn().mockResolvedValue(['session-with-draft'])
        const api = { getScratchlistSessionIds } as unknown as ApiClient
        renderSessionList([
            makeSession({ id: 'session-with-draft', metadata: { path: '/work/draft', name: 'Draft session' } }),
            makeSession({ id: 'session-without-draft', metadata: { path: '/work/empty', name: 'Empty session' } })
        ], api)

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'With drafts only' }))

        await waitFor(() => expect(getScratchlistSessionIds).toHaveBeenCalledTimes(1))
        await waitFor(() => {
            expect(screen.getByTitle('/work/draft')).toBeTruthy()
            expect(screen.queryByTitle('/work/empty')).toBeNull()
        })
    })

    it('retries scratchlist status after a request failure', async () => {
        const getScratchlistSessionIds = vi.fn()
            .mockRejectedValueOnce(new Error('temporary failure'))
            .mockResolvedValueOnce(['session-with-draft'])
        const api = { getScratchlistSessionIds } as unknown as ApiClient
        renderSessionList([
            makeSession({ id: 'session-with-draft', metadata: { path: '/work/draft', name: 'Draft session' } }),
            makeSession({ id: 'session-without-draft', metadata: { path: '/work/empty', name: 'Empty session' } })
        ], api)

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'With drafts only' }))

        await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

        await waitFor(() => {
            expect(getScratchlistSessionIds).toHaveBeenCalledTimes(2)
            expect(screen.getByTitle('/work/draft')).toBeTruthy()
            expect(screen.queryByTitle('/work/empty')).toBeNull()
        })
    })

    it('refreshes scratchlist status with pull-to-refresh', async () => {
        const getScratchlistSessionIds = vi.fn().mockResolvedValue(['session-with-draft'])
        const onRefresh = vi.fn().mockResolvedValue(undefined)
        const api = { getScratchlistSessionIds } as unknown as ApiClient
        renderSessionList([
            makeSession({ id: 'session-with-draft', metadata: { path: '/work/draft', name: 'Draft session' } })
        ], api, onRefresh)

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'With drafts only' }))
        await waitFor(() => expect(getScratchlistSessionIds).toHaveBeenCalledTimes(1))

        pullToRefresh()

        await waitFor(() => {
            expect(onRefresh).toHaveBeenCalledTimes(1)
            expect(getScratchlistSessionIds).toHaveBeenCalledTimes(2)
        })
    })

    it('allows unread and scratchlist filters to be selected together', async () => {
        const readState = (readRevision: number) => ({ readRevision, manualUnread: false, version: 0 })
        const getScratchlistSessionIds = vi.fn().mockResolvedValue(['draft-unread', 'draft-seen'])
        const api = { getScratchlistSessionIds } as unknown as ApiClient
        renderSessionList([
            makeSession({ id: 'draft-unread', updatedAt: 500, contentRevision: 1, readState: readState(0), metadata: { path: '/work/draft-unread', name: 'Draft unread' } }),
            makeSession({ id: 'draft-seen', updatedAt: 500, contentRevision: 1, readState: readState(1), metadata: { path: '/work/draft-seen', name: 'Draft seen' } }),
            makeSession({ id: 'plain-unread', updatedAt: 500, contentRevision: 1, readState: readState(0), metadata: { path: '/work/plain-unread', name: 'Plain unread' } })
        ], api)

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Unread only' }))
        expect(screen.getByRole('menu', { name: 'Sort and filter' })).toBeTruthy()
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'With drafts only' }))

        await waitFor(() => expect(getScratchlistSessionIds).toHaveBeenCalledTimes(1))
        await waitFor(() => {
            expect(screen.getByTitle('/work/draft-unread')).toBeTruthy()
            expect(screen.queryByTitle('/work/draft-seen')).toBeNull()
            expect(screen.queryByTitle('/work/plain-unread')).toBeNull()
        })
    })

    it('filters to connected sessions with Active now, independent of the persisted Active status radio (#2002)', () => {
        renderSessionList([
            makeSession({ id: 'connected', active: true, metadata: { path: '/work/connected', name: 'Connected session' } }),
            makeSession({ id: 'disconnected', active: false, metadata: { path: '/work/disconnected', name: 'Disconnected session' } })
        ])

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Active now' }))

        expect(screen.getByTitle('/work/connected')).toBeTruthy()
        expect(screen.queryByTitle('/work/disconnected')).toBeNull()

        // Ephemeral: toggling it does not flip the persisted status radio.
        expect(screen.getByRole('menuitemradio', { name: 'All sessions' })).toHaveAttribute('aria-checked', 'true')
        expect(screen.getByRole('menuitemradio', { name: 'Active only' })).toHaveAttribute('aria-checked', 'false')
    })

    it('filters to connected thinking or background-task sessions with Working only (#2002)', () => {
        renderSessionList([
            makeSession({ id: 'working-thinking', active: true, thinking: true, metadata: { path: '/work/thinking', name: 'Thinking session' } }),
            makeSession({ id: 'working-job', active: true, backgroundTaskCount: 1, metadata: { path: '/work/job', name: 'Background job session' } }),
            makeSession({ id: 'idle-session', active: true, metadata: { path: '/work/idle', name: 'Idle session' } }),
            makeSession({ id: 'disconnected-stale', active: false, thinking: true, metadata: { path: '/work/disconnected', name: 'Disconnected stale session' } })
        ])

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Working only' }))

        expect(screen.getByTitle('/work/thinking')).toBeTruthy()
        expect(screen.getByTitle('/work/job')).toBeTruthy()
        expect(screen.queryByTitle('/work/idle')).toBeNull()
        expect(screen.queryByTitle('/work/disconnected')).toBeNull()
    })

    it('filters to blocked sessions with Blocked only, AND-composed with other lenses (#1996)', () => {
        renderSessionList([
            makeSession({
                id: 'blocked-one',
                lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
                metadata: { path: '/work/blocked', name: 'Blocked session' }
            }),
            makeSession({ id: 'fine-one', metadata: { path: '/work/fine', name: 'Fine session' } })
        ])

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))

        // Blocked sessions float into their own section (#1717), so they are
        // not found by directory-group title — assert by row id instead.
        expect(document.querySelector('[data-session-id="blocked-one"]')).toBeTruthy()
        expect(document.querySelector('[data-session-id="fine-one"]')).toBeNull()
    })

    it('AND-composes Blocked only with Working only (#1996)', () => {
        renderSessionList([
            makeSession({
                id: 'blocked-working',
                active: true,
                backgroundTaskCount: 1,
                lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
                metadata: { path: '/work/blocked-working', name: 'Blocked working session' }
            }),
            makeSession({
                id: 'blocked-idle',
                lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
                metadata: { path: '/work/blocked-idle', name: 'Blocked idle session' }
            }),
            makeSession({
                id: 'working-fine',
                active: true,
                thinking: true,
                metadata: { path: '/work/working-fine', name: 'Working fine session' }
            })
        ])

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Working only' }))

        expect(document.querySelector('[data-session-id="blocked-working"]')).toBeTruthy()
        expect(document.querySelector('[data-session-id="blocked-idle"]')).toBeNull()
        expect(document.querySelector('[data-session-id="working-fine"]')).toBeNull()
    })

    it('keeps the existing unread filter behavior behind the unified menu', () => {
        const readState = (readRevision: number) => ({ readRevision, manualUnread: false, version: 0 })
        renderSessionList([
            makeSession({ id: 'session-unread', updatedAt: 500, contentRevision: 1, readState: readState(0), metadata: { path: '/work/unread', name: 'Unread session' } }),
            makeSession({ id: 'session-seen', updatedAt: 500, contentRevision: 1, readState: readState(1), metadata: { path: '/work/seen', name: 'Seen session' } })
        ])

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Unread only' }))

        expect(screen.getByTitle('/work/unread')).toBeTruthy()
        expect(screen.queryByTitle('/work/seen')).toBeNull()
    })
    it('uses the search scope dropdown to exclude matching sessions', () => {
        renderSessionList([
            makeSession({
                id: 'session-match',
                updatedAt: 100,
                metadata: { path: '/work/archive', machineId: 'machine-1', name: 'Archive task' }
            }),
            makeSession({
                id: 'session-keep',
                updatedAt: 90,
                metadata: { path: '/work/hapi', machineId: 'machine-1', name: 'Current task' }
            })
        ])

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const scopeButton = screen.getByRole('button', { name: SEARCH_SCOPE_LABEL })
        expect(scopeButton).toHaveAttribute('aria-expanded', 'false')
        fireEvent.click(scopeButton)

        expect(screen.getByRole('button', { name: 'Default' })).toHaveAttribute('aria-pressed', 'true')
        fireEvent.click(screen.getByRole('button', { name: 'Exclude' }))
        expect(scopeButton).toHaveAttribute('aria-expanded', 'false')
        expect(screen.getByTitle('/work/archive')).toBeTruthy()
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()

        fireEvent.change(screen.getByPlaceholderText(SEARCH_PLACEHOLDER), { target: { value: 'archive' } })

        expect(screen.queryByTitle('/work/archive')).toBeNull()
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
    })

    it('keeps the reusable search component inclusion-only without the mode callback', () => {
        renderWithProviders(
            <SessionListSearch
                value=""
                onChange={vi.fn()}
                expanded
                onExpandedChange={vi.fn()}
            />
        )

        expect(screen.queryByRole('button', { name: SEARCH_SCOPE_LABEL })).toBeNull()
    })

    it('returns focus to the input so an outside blur still collapses search', () => {
        renderSessionList([
            makeSession({
                id: 'session-focus',
                updatedAt: 100,
                metadata: { path: '/work/focus', machineId: 'machine-1', name: 'Focus test' }
            })
        ])

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const input = screen.getByPlaceholderText(SEARCH_PLACEHOLDER)
        fireEvent.click(screen.getByRole('button', { name: SEARCH_SCOPE_LABEL }))
        fireEvent.click(screen.getByRole('button', { name: 'Exclude' }))

        expect(input).toHaveFocus()
        fireEvent.blur(input, { relatedTarget: document.body })

        expect(screen.queryByPlaceholderText(SEARCH_PLACEHOLDER)).toBeNull()
        expect(screen.getByRole('button', { name: SEARCH_LABEL })).toBeTruthy()
    })

})


describe('session search keyboard navigation', () => {
    afterEach(() => {
        vi.unstubAllGlobals()
    })

    it('floats the existing search field and opens the highlighted filtered session', () => {
        const onSelect = vi.fn()
        const onClose = vi.fn()
        renderWithProviders(
            <SessionList
                sessions={[
                    makeSession({ id: 'prod', updatedAt: 300, metadata: { path: '/work/vela', name: 'Production' } }),
                    makeSession({ id: 'dev', updatedAt: 200, metadata: { path: '/work/vela', name: 'Developer' } }),
                    makeSession({ id: 'other', updatedAt: 100, metadata: { path: '/work/other', name: 'Other' } }),
                ]}
                searchDialog={{ shortcut: 'mod+k', onClose, onCloseAutoFocus: vi.fn() }}
                onSelect={onSelect}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                api={null}
            />
        )

        const dialog = screen.getByRole('dialog', { name: 'Search sessions' })
        const input = within(dialog).getByRole('searchbox')
        expect(document.activeElement).toBe(input)
        fireEvent.change(input, { target: { value: 'vela' } })
        expect(within(dialog).queryByRole('button', { name: /^other\b/i })).toBeNull()

        const rows = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button.session-list-item'))
        expect(rows).toHaveLength(2)
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        expect(rows[0].hasAttribute('data-search-highlighted')).toBe(true)
        expect(within(dialog).getByTestId('search-result-announcement')).toHaveTextContent(rows[0].dataset.searchResultLabel!)
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        expect(rows[1].hasAttribute('data-search-highlighted')).toBe(true)
        expect(within(dialog).getByTestId('search-result-announcement')).toHaveTextContent(rows[1].dataset.searchResultLabel!)
        expect(input).toHaveFocus()
        fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).not.toHaveBeenCalled()
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyDown(input, { key: 'Enter', repeat: true })
        expect(onSelect).not.toHaveBeenCalled()
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).toHaveBeenCalledWith(rows[1].closest('[data-session-row-id]')?.getAttribute('data-session-row-id'), undefined, undefined)
        fireEvent.keyDown(input, { key: 'Escape' })
        expect(onClose).toHaveBeenCalledTimes(1)
    })

    it.each([
        { keys: ['Enter'] },
        { keys: ['ArrowDown', 'Enter'] },
    ])('applies $keys to the typed query while the list still shows the previous one', ({ keys }) => {
        const onSelect = vi.fn()
        renderWithProviders(
            <SessionList
                sessions={[
                    makeSession({ id: 'alpha', updatedAt: 200, metadata: { path: '/work/a', name: 'Project alpha' } }),
                    makeSession({ id: 'beta', updatedAt: 100, metadata: { path: '/work/b', name: 'Project beta' } }),
                ]}
                searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={onSelect}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                api={null}
            />
        )
        const dialog = screen.getByRole('dialog')
        const input = within(dialog).getByRole('searchbox')
        const shownSessions = () => Array.from(dialog.querySelectorAll<HTMLElement>('button.session-list-item'))
            .map(row => row.dataset.sessionId)
        fireEvent.change(input, { target: { value: 'alpha' } })
        expect(shownSessions()).toEqual(['alpha'])

        // fireEvent would also finish the list: it waits for all pending React work.
        input.dispatchEvent(createEvent.input(input, { target: { value: 'beta' } }))
        expect(input).toHaveValue('beta')
        expect(shownSessions()).toEqual(['alpha'])

        for (const key of keys) {
            input.dispatchEvent(createEvent.keyDown(input, { key }))
            input.dispatchEvent(createEvent.keyUp(input, { key }))
        }
        expect(shownSessions()).toEqual(['beta'])
        expect(onSelect).toHaveBeenCalledExactlyOnceWith('beta', undefined, undefined)
    })

    it.each(['Pinned sessions', 'Blocked'])('opens a match in the folded section "%s" with an Enter right after typing', (title) => {
        // As in browsers. Without it, the list measures its header after every commit and
        // renders once more, which would hide an unfolding that comes too late.
        vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
        const onSelect = vi.fn()
        renderWithProviders(
            <SessionList
                sessions={[
                    makeSession({ id: 'alpha', metadata: { path: '/work/a', name: 'Project alpha' } }),
                    title === 'Blocked'
                        ? makeSession({ id: 'folded', active: true, pendingRequestsCount: 1, pendingRequestKinds: ['permission'], metadata: { path: '/work/a', name: 'Project alpha' } })
                        : makeSession({ id: 'folded', globalPinned: true, metadata: { path: '/work/a', name: 'Project alpha' } }),
                ]}
                searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={onSelect} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null}
            />
        )
        const dialog = within(screen.getByRole('dialog'))
        const input = dialog.getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'al' } })
        fireEvent.click(dialog.getByTitle(title))
        expect(dialog.getByTitle(title)).toHaveAttribute('aria-expanded', 'false')

        // fireEvent would also finish pending transitions.
        input.dispatchEvent(createEvent.input(input, { target: { value: 'alpha' } }))
        input.dispatchEvent(createEvent.keyDown(input, { key: 'Enter' }))
        input.dispatchEvent(createEvent.keyUp(input, { key: 'Enter' }))
        expect(onSelect.mock.calls.map(([id]) => id)).toEqual(['folded'])
    })

    it('drops message results as soon as the query changes', async () => {
        const session = makeSession({ id: 'match', active: true, metadata: { path: '/work/a', name: 'Match' } })
        const api = {
            searchSessionContent: vi.fn().mockResolvedValue({
                results: [{ session, match: { messageId: 'message-1', snippet: 'first', truncated: false } }],
                hasPotentiallyIncompleteResults: false,
            }),
            getFeatures: vi.fn().mockResolvedValue({ githubPrAwareness: { enabled: false, source: 'default' } }),
        } as unknown as ApiClient
        const onSelect = vi.fn()
        renderWithProviders(
            <SessionList
                sessions={[session]} searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={onSelect} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={api}
            />
        )
        const dialog = within(screen.getByRole('dialog'))
        fireEvent.click(dialog.getByTestId('session-list-search-scope'))
        const input = dialog.getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'first' } })
        await dialog.findByRole('button', { name: /^Match\b/ })

        // fireEvent would also finish pending transitions.
        input.dispatchEvent(createEvent.input(input, { target: { value: 'f' } }))
        expect(dialog.queryByRole('button', { name: /^Match\b/ })).toBeNull()

        input.dispatchEvent(createEvent.input(input, { target: { value: '' } }))
        input.dispatchEvent(createEvent.keyDown(input, { key: 'Enter' }))
        input.dispatchEvent(createEvent.keyUp(input, { key: 'Enter' }))
        expect(onSelect).toHaveBeenCalledExactlyOnceWith('match', undefined, undefined)
    })

    it.each(['shortcut', 'button'])('keeps the typed query when the $0 changes the search scope right after typing', async (control) => {
        const onSelect = vi.fn()
        renderWithProviders(
            <SessionList
                sessions={[makeSession({ id: 'only', active: true, metadata: { path: '/work/a', name: 'Only session' } })]}
                searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={onSelect} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null}
            />
        )
        const dialog = within(screen.getByRole('dialog'))
        const input = dialog.getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'o' } })

        // fireEvent would also finish pending transitions. A browser only applies
        // the updates of the previous event before the next one.
        const dispatch = async (target: Element, event: Event) => {
            target.dispatchEvent(event)
            await Promise.resolve()
        }
        await dispatch(input, createEvent.input(input, { target: { value: '' } }))
        const scope = dialog.getByTestId('session-list-search-scope')
        if (control === 'button') await dispatch(scope, createEvent.click(scope))
        else await dispatch(input, createEvent.keyDown(input, { key: 'k', ctrlKey: true }))
        expect(scope).toHaveAttribute('data-search-scope', 'content')
        await dispatch(input, createEvent.keyDown(input, { key: 'Enter' }))
        await dispatch(input, createEvent.keyUp(input, { key: 'Enter' }))
        expect(onSelect).toHaveBeenCalledExactlyOnceWith('only', undefined, undefined)
    })

    it('changes the search scope from the header of a project that the typed query hides', async () => {
        renderWithProviders(
            <SessionList
                sessions={['alpha', 'beta'].map(id => makeSession({
                    id, active: true, metadata: { path: '/work/' + id, name: 'Project ' + id },
                }))}
                searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={vi.fn()} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null}
            />
        )
        const dialog = within(screen.getByRole('dialog'))
        const input = dialog.getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'project' } })

        // fireEvent would also finish pending transitions.
        input.dispatchEvent(createEvent.input(input, { target: { value: 'beta' } }))
        const header = dialog.getByTitle('/work/alpha')
        header.focus()
        header.dispatchEvent(createEvent.keyDown(header, { key: 'k', ctrlKey: true }))
        await act(async () => {})
        expect(dialog.getByTestId('session-list-search-scope')).toHaveAttribute('data-search-scope', 'content')
        expect(input).toHaveValue('beta')
    })

    it.each(['shortcut', 'button'])('does not render the pending results before the %s changes the search scope', async (control) => {
        renderWithProviders(
            <SessionList
                sessions={['alpha', 'beta'].map(id => makeSession({
                    id, active: true, metadata: { path: '/work/a', name: 'Project ' + id },
                }))}
                searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={vi.fn()} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null}
            />
        )
        const dialog = screen.getByRole('dialog')
        const input = within(dialog).getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'alpha' } })
        const added: Node[] = []
        const observer = new MutationObserver(records => added.push(...records.flatMap(record => Array.from(record.addedNodes))))
        observer.observe(dialog, { childList: true, subtree: true })

        // fireEvent would also finish pending transitions.
        input.dispatchEvent(createEvent.input(input, { target: { value: 'beta' } }))
        const scope = within(dialog).getByTestId('session-list-search-scope')
        if (control === 'button') scope.dispatchEvent(createEvent.click(scope))
        else input.dispatchEvent(createEvent.keyDown(input, { key: 'k', ctrlKey: true }))
        await Promise.resolve()
        await Promise.resolve()
        observer.disconnect()
        expect(scope).toHaveAttribute('data-search-scope', 'content')
        expect(added.filter(node => node.textContent?.includes('Project beta'))).toEqual([])
    })

    it.each([
        ['search dialog', 'Enter'], ['search dialog', ' '],
        ['sidebar', 'Enter'], ['sidebar', ' '],
    ])('does not open a focused session in the %s with "%s" if the typed query no longer matches it', async (surface, key) => {
        const onSelect = vi.fn()
        renderWithProviders(
            <SessionList
                sessions={['alpha', 'beta'].map(id => makeSession({
                    id, active: true, metadata: { path: '/work/a', name: 'Project ' + id },
                }))}
                searchDialog={surface === 'sidebar' ? undefined : { shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={onSelect} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null}
            />
        )
        if (surface === 'sidebar') fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const input = screen.getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'alpha' } })
        const row = screen.getByRole('button', { name: /^Project alpha/ })

        // fireEvent would also finish pending transitions. A browser only applies
        // the updates of the previous event before the next one.
        input.dispatchEvent(createEvent.input(input, { target: { value: 'beta' } }))
        await Promise.resolve()
        row.focus()
        await Promise.resolve()
        expect(row).toHaveFocus()
        row.dispatchEvent(createEvent.keyDown(row, { key }))
        // Without the row, the browser has nothing left to press.
        expect(row).not.toBeInTheDocument()
        row.dispatchEvent(createEvent.keyUp(row, { key }))
        expect(onSelect).not.toHaveBeenCalled()
    })

    it.each(['search dialog', 'sidebar'])('shows the results of the typed query before Tab moves the focus in the %s', (surface) => {
        renderWithProviders(
            <SessionList
                sessions={['alpha', 'beta'].map(id => makeSession({
                    id, active: true, metadata: { path: '/work/a', name: 'Project ' + id },
                }))}
                searchDialog={surface === 'sidebar' ? undefined : { shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={vi.fn()} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null}
            />
        )
        if (surface === 'sidebar') fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const input = screen.getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'alpha' } })

        // fireEvent would also finish pending transitions.
        input.dispatchEvent(createEvent.input(input, { target: { value: 'beta' } }))
        expect(screen.queryByRole('button', { name: /^Project beta/ })).toBeNull()
        input.dispatchEvent(createEvent.keyDown(input, { key: 'Tab' }))
        expect(screen.getByRole('button', { name: /^Project beta/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /^Project alpha/ })).toBeNull()
    })

    it.each([false, true])('does not open a result when the text changes before Enter is released (restored: %s)', (restored) => {
        const onSelect = vi.fn()
        renderWithProviders(
            <SessionList
                sessions={['alpha', 'beta'].map(id => makeSession({
                    id, active: true, metadata: { path: '/work/a', name: 'Project ' + id },
                }))}
                searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={onSelect} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null}
            />
        )
        const input = within(screen.getByRole('dialog')).getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'alpha' } })
        fireEvent.keyDown(input, { key: 'Enter' })
        // fireEvent would also finish pending transitions.
        input.dispatchEvent(createEvent.input(input, { target: { value: 'beta' } }))
        if (restored) input.dispatchEvent(createEvent.input(input, { target: { value: 'alpha' } }))
        input.dispatchEvent(createEvent.keyUp(input, { key: 'Enter' }))
        expect(onSelect).not.toHaveBeenCalled()
    })

    it('opens the first match again after an edit that is undone right away', () => {
        const onSelect = vi.fn()
        renderWithProviders(
            <SessionList
                sessions={['alpha 1', 'alpha 2'].map(id => makeSession({
                    id, active: true, metadata: { path: '/work/a', name: 'Project ' + id },
                }))}
                searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={onSelect} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null}
            />
        )
        const dialog = screen.getByRole('dialog')
        const input = within(dialog).getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'alpha' } })
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        const [first, second] = dialog.querySelectorAll<HTMLElement>('button.session-list-item')
        const status = within(dialog).getByTestId('search-result-announcement')
        expect(second).toHaveAttribute('data-search-highlighted')
        expect(status).toHaveTextContent('2/2')

        // fireEvent would also finish pending transitions.
        input.dispatchEvent(createEvent.input(input, { target: { value: 'alpha 1' } }))
        expect(second).not.toHaveAttribute('data-search-highlighted')
        expect(status).toBeEmptyDOMElement()
        expect(second).toBeInTheDocument()
        input.dispatchEvent(createEvent.input(input, { target: { value: 'alpha' } }))
        input.dispatchEvent(createEvent.keyDown(input, { key: 'Enter' }))
        input.dispatchEvent(createEvent.keyUp(input, { key: 'Enter' }))
        expect(onSelect.mock.calls.map(([id]) => id)).toEqual([first.dataset.sessionId])
    })

    it('opens the first session if the field loses the focus right after the search is cleared', async () => {
        const onSelect = vi.fn()
        renderWithProviders(
            <SessionList
                sessions={['alpha', 'beta'].map(id => makeSession({
                    id, active: true, metadata: { path: '/work/a', name: 'Project ' + id },
                }))}
                searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={onSelect} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null}
            />
        )
        const dialog = screen.getByRole('dialog')
        const input = within(dialog).getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'beta' } })
        input.focus()

        // fireEvent would also finish pending transitions.
        input.dispatchEvent(createEvent.input(input, { target: { value: '' } }))
        // Losing the focus sets a state that is already set, so React discards the render.
        dialog.querySelector<HTMLElement>('button.session-list-item')!.focus()
        await Promise.resolve()
        input.focus()
        input.dispatchEvent(createEvent.keyDown(input, { key: 'Enter' }))
        input.dispatchEvent(createEvent.keyUp(input, { key: 'Enter' }))
        expect(onSelect.mock.calls.map(([id]) => id)).toEqual(['alpha'])
    })

    it('shows the results of the typed text with the next live update', () => {
        const sessions = ['alpha', 'beta'].map(id => makeSession({
            id, active: true, metadata: { path: '/work/a', name: 'Project ' + id },
        }))
        let update: (sessions: SessionSummary[]) => void = () => {}
        function Search() {
            const [current, setCurrent] = useState(sessions)
            update = setCurrent
            return (
                <SessionList
                    sessions={current} searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                    onSelect={vi.fn()} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null}
                />
            )
        }
        renderWithProviders(<Search />)
        const dialog = screen.getByRole('dialog')
        const input = within(dialog).getByRole('searchbox')
        const shownSessions = () => Array.from(dialog.querySelectorAll<HTMLElement>('button.session-list-item'))
            .map(row => row.dataset.sessionId)
        fireEvent.change(input, { target: { value: 'alpha' } })

        // fireEvent and act would also finish pending transitions.
        input.dispatchEvent(createEvent.input(input, { target: { value: 'beta' } }))
        expect(shownSessions()).toEqual(['alpha'])
        flushSync(() => update([...sessions]))
        expect(shownSessions()).toEqual(['beta'])

        fireEvent.change(input, { target: { value: 'alpha' } })
        expect(shownSessions()).toEqual(['alpha'])
    })

    it('catches up with the typed text after 500 ms if the transition is still unfinished', () => {
        let updateChat: () => void = () => {}
        function Chat() {
            const [, setRevision] = useState(0)
            updateChat = () => flushSync(() => setRevision(previous => previous + 1))
            return null
        }
        const sessions = ['alpha', 'beta'].map(id => makeSession({
            id, active: true, metadata: { path: '/work/a', name: 'Project ' + id },
        }))
        let updateParent: () => void = () => {}
        function Search() {
            const [, setRevision] = useState(0)
            updateParent = () => flushSync(() => setRevision(previous => previous + 1))
            return (
                <SessionList
                    sessions={sessions} searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                    onSelect={vi.fn()} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null}
                />
            )
        }
        const renderRows = vi.spyOn(SessionListScrollAnchor.prototype, 'render')
        vi.useFakeTimers()
        try {
            renderWithProviders(<><Chat /><Search /></>)
            const dialog = screen.getByRole('dialog')
            const input = within(dialog).getByRole('searchbox')
            const shownSessions = () => Array.from(dialog.querySelectorAll<HTMLElement>('button.session-list-item'))
                .map(row => row.dataset.sessionId)
            fireEvent.change(input, { target: { value: 'alpha' } })

            // fireEvent would also finish pending transitions.
            input.dispatchEvent(createEvent.input(input, { target: { value: 'beta' } }))
            vi.advanceTimersByTime(300)
            updateParent()
            vi.advanceTimersByTime(199)
            updateChat()
            expect(shownSessions()).toEqual(['alpha'])
            renderRows.mockClear()
            vi.advanceTimersByTime(1)
            expect(shownSessions()).toEqual(['beta'])
            // This also finishes the transition, which has nothing left to do.
            act(updateChat)
            expect(renderRows).toHaveBeenCalledTimes(1)
        } finally {
            renderRows.mockRestore()
            vi.useRealTimers()
        }
    })

    it('dismisses a result menu before closing the search dialog on Escape', async () => {
        const session = makeSession({ id: 'menu', active: true, metadata: { path: '/work/a', name: 'Project menu' } })
        const onClose = vi.fn()
        const onSelect = vi.fn()
        renderWithProviders(
            <SessionList
                sessions={[session]} searchDialog={{ shortcut: 'mod+k', onClose, onCloseAutoFocus: vi.fn() }}
                onSelect={onSelect} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null}
            />
        )
        const dialog = within(screen.getByRole('dialog'))
        const input = dialog.getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'project' } })
        const row = dialog.getByRole('button', { name: /^Project menu\b/ })
        fireEvent.contextMenu(row)
        const menu = dialog.getByRole('menu')
        fireEvent.keyDown(menu, { key: 'Escape' })
        expect(dialog.queryByRole('menu')).toBeNull()
        expect(onClose).not.toHaveBeenCalled()
        expect(input).toHaveValue('project')
        await waitFor(() => expect(row).toHaveFocus())

        input.focus()
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).toHaveBeenCalledWith('menu', undefined, undefined)

        const project = dialog.getByTitle('/work/a')
        project.focus()
        fireEvent.keyDown(project, { key: 'F10', shiftKey: true })
        fireEvent.keyDown(dialog.getByRole('menu'), { key: 'Escape' })
        expect(dialog.queryByRole('menu')).toBeNull()
        expect(onClose).not.toHaveBeenCalled()
        expect(input).toHaveValue('project')
        await waitFor(() => expect(project).toHaveFocus())
        fireEvent.keyDown(project, { key: 'Escape' })
        expect(onClose).toHaveBeenCalledOnce()
    })

    it('opens the focused message result for the selected session with a pending question', async () => {
        const session = makeSession({
            id: 'current', active: true, metadata: { path: '/work/project', name: 'Current session' },
            pendingRequestsCount: 1, pendingRequestKinds: ['input'],
            pendingRequests: [{ id: 'pending-question', kind: 'input', tool: 'AskUserQuestion', since: 1 }],
        })
        const api = {
            searchSessionContent: vi.fn().mockResolvedValue({
                results: [{ session, match: { messageId: 'matching-message', snippet: 'Release notes', truncated: false } }],
                hasPotentiallyIncompleteResults: false,
            }),
            getFeatures: vi.fn().mockResolvedValue({ githubPrAwareness: { enabled: false, source: 'default' } }),
        } as unknown as ApiClient
        const onSelect = vi.fn()
        renderWithProviders(<SessionList
            sessions={[session]} selectedSessionId={session.id}
            searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
            onSelect={onSelect} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={api}
        />)
        const dialog = within(screen.getByRole('dialog'))
        const input = dialog.getByRole('searchbox')
        fireEvent.keyDown(input, { key: 'k', ctrlKey: true })
        fireEvent.change(input, { target: { value: 'release' } })
        const hit = await dialog.findByRole('button', { name: /Current session.*Release notes/ })
        fireEvent.contextMenu(hit)
        const menu = dialog.getByRole('menu')
        fireEvent.keyDown(menu, { key: 'Escape' })
        await waitFor(() => expect(hit).toHaveFocus())
        expect(fireEvent.keyDown(hit, { key: 'Enter' })).toBe(false)
        expect(onSelect).not.toHaveBeenCalled()
        fireEvent.keyUp(hit, { key: 'Enter' })
        expect(onSelect).toHaveBeenCalledExactlyOnceWith(session.id, 'matching-message', 'release')
    })

    it('keeps the highlighted message identity across refreshes and refuses to open a replacement', async () => {
        const sessions = ['first', 'second'].map(id => makeSession({
            id, active: true, metadata: { path: '/work/project', name: 'Same title' }
        }))
        const matches = sessions.map(session => ({
            session, match: { messageId: 'match-' + session.id, snippet: 'Same text', truncated: false }
        }))
        const searchSessionContent = vi.fn().mockResolvedValue({
            results: matches, hasPotentiallyIncompleteResults: false,
        })
        const api = {
            searchSessionContent,
            getFeatures: vi.fn().mockResolvedValue({ githubPrAwareness: { enabled: false, source: 'default' } }),
        } as unknown as ApiClient
        const onSelect = vi.fn()
        let refresh: () => void = () => {}
        function Search() {
            const [revision, setRevision] = useState(1)
            refresh = () => setRevision(previous => previous + 1)
            return <SessionList
                sessions={sessions.map(session => ({ ...session, contentRevision: revision }))}
                searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={onSelect} onNewSession={vi.fn()} onRefresh={vi.fn()}
                isLoading={false} api={api}
            />
        }
        renderWithProviders(<Search />)
        const input = screen.getByRole('searchbox')
        fireEvent.keyDown(input, { key: 'k', ctrlKey: true })
        fireEvent.change(input, { target: { value: 'text' } })
        await screen.findAllByRole('button', { name: /Same title.*Same text/ })
        const dialog = screen.getByRole('dialog')
        const status = within(dialog).getByTestId('search-result-announcement')
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        expect(status).toHaveTextContent('1/2')
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        expect(status).toHaveTextContent('2/2')
        const highlighted = dialog.querySelector<HTMLButtonElement>('[data-search-highlighted]')!
        const selectedId = highlighted.dataset.sessionId

        searchSessionContent.mockRejectedValueOnce(new Error('Temporary search failure'))
        act(refresh)
        await waitFor(() => expect(searchSessionContent).toHaveBeenCalledTimes(2))
        await waitFor(() => expect(status).toBeEmptyDOMElement())
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).not.toHaveBeenCalled()

        searchSessionContent.mockResolvedValue({
            results: [...matches].reverse(), hasPotentiallyIncompleteResults: false,
        })
        act(refresh)
        await waitFor(() => expect(searchSessionContent).toHaveBeenCalledTimes(3))
        await waitFor(() => expect(dialog.querySelector('[data-search-highlighted]')).toHaveAttribute('data-session-id', selectedId))
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).toHaveBeenCalledWith(selectedId, 'match-' + selectedId, 'text')

        searchSessionContent.mockResolvedValue({
            results: matches.filter(entry => entry.session.id !== selectedId), hasPotentiallyIncompleteResults: false,
        })
        act(refresh)
        await waitFor(() => expect(searchSessionContent).toHaveBeenCalledTimes(4))
        await waitFor(() => expect(within(dialog).getAllByRole('button', { name: /Same title.*Same text/ })).toHaveLength(1))
        expect(status).toBeEmptyDOMElement()
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).toHaveBeenCalledTimes(1)
    })

    it('reconciles results across Rename, live updates, and disappearing matches', () => {
        const first = makeSession({ id: 'first', updatedAt: 200, metadata: { path: '/work/a', name: 'Project alpha' } })
        const second = makeSession({ id: 'second', updatedAt: 100, metadata: { path: '/work/b', name: 'Project beta' } })
        const onSelect = vi.fn()
        const api = { renameSession: vi.fn().mockResolvedValue(undefined) } as unknown as ApiClient
        let update: (sessions: SessionSummary[]) => void = () => {}
        function Search() {
            const [sessions, setSessions] = useState([first, second])
            update = setSessions
            return <SessionList
                sessions={sessions} searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={onSelect} onNewSession={vi.fn()} onRefresh={vi.fn()}
                isLoading={false} api={api}
            />
        }
        renderWithProviders(<Search />)
        const dialog = screen.getByRole('dialog')
        const input = within(dialog).getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'project' } })
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        const highlighted = dialog.querySelector<HTMLButtonElement>('[data-search-highlighted]')!
        const firstKey = highlighted.dataset.searchResultKey
        fireEvent.contextMenu(highlighted)
        fireEvent.click(within(dialog).getByRole('menuitem', { name: 'Rename' }))
        expect(dialog).toHaveAttribute('aria-hidden', 'true')

        act(() => update([first, second].map(session => session.id === highlighted.dataset.sessionId
            ? session : { ...session, updatedAt: session.updatedAt + 1 })))
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
        expect(dialog.querySelector('[data-search-highlighted]')).toHaveAttribute('data-search-result-key', firstKey)

        act(() => update([{ ...first, metadata: { ...first.metadata!, path: '/work/c' } }, second]))
        expect(dialog.querySelector('[data-search-highlighted]')).toHaveAttribute('data-search-result-key', firstKey)
        expect(within(dialog).getByTestId('search-result-announcement')).not.toBeEmptyDOMElement()

        const selectedId = dialog.querySelector<HTMLButtonElement>('[data-search-highlighted]')!.dataset.sessionId
        act(() => update([first, second].map(session => session.id === selectedId ? {
            ...session, metadata: { ...session.metadata!, name: 'Renamed' },
        } : session)))
        expect(within(dialog).getByTestId('search-result-announcement')).toBeEmptyDOMElement()
        expect(dialog.querySelector('[data-search-highlighted]')).toBeNull()
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).not.toHaveBeenCalled()
        act(() => update([first, second]))
        expect(dialog.querySelector('[data-search-highlighted]')).toBeNull()
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).not.toHaveBeenCalled()
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).toHaveBeenCalledOnce()
    })

    it('skips a group leader that is visible only to give a message match context', async () => {
        const leader = makeSession({ id: 'leader', active: true, metadata: { path: '/work/a', name: 'Project lead' } })
        const member = makeSession({
            id: 'member', active: true, metadata: { path: '/work/a', name: 'Worker', groupLeaderId: leader.id },
        })
        const onSelect = vi.fn()
        const api = {
            searchSessionContent: vi.fn().mockResolvedValue({
                results: [{ session: member, match: { messageId: 'worker-match', snippet: 'budget report', truncated: false } }],
                hasPotentiallyIncompleteResults: false,
            }),
            getFeatures: vi.fn().mockResolvedValue({ githubPrAwareness: { enabled: false, source: 'default' } }),
        } as unknown as ApiClient
        renderWithProviders(
            <SessionList
                sessions={[leader, member]} searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={onSelect} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={api}
            />
        )
        const dialog = screen.getByRole('dialog')
        const input = within(dialog).getByRole('searchbox')
        fireEvent.keyDown(input, { key: 'k', ctrlKey: true })
        fireEvent.change(input, { target: { value: 'budget' } })
        const match = await within(dialog).findByRole('button', { name: /Worker.*budget report/i })
        const leaderRow = within(dialog).getByRole('button', { name: /Project lead/i })
        expect(leaderRow).toBeVisible()
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        expect(match).toHaveAttribute('data-search-highlighted')
        expect(within(dialog).getByTestId('search-result-announcement')).toHaveTextContent('1/1')
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).toHaveBeenCalledWith('member', 'worker-match', 'budget')
        leaderRow.focus()
        fireEvent.keyDown(leaderRow, { key: 'Enter' })
        fireEvent.keyUp(leaderRow, { key: 'Enter' })
        expect(onSelect).toHaveBeenLastCalledWith('leader', undefined, 'budget')
    })

    it('keeps machine selection within the dialog and skips a leader from a filtered machine', () => {
        const filterKey = 'hapi-session-list-machine-filter'
        window.localStorage.setItem(filterKey, 'machine-2')
        const leader = makeSession({
            id: 'leader', active: true, metadata: { path: '/work/a', name: 'Project lead', machineId: 'machine-1' },
        })
        const member = makeSession({
            id: 'member', active: true,
            metadata: { path: '/work/a', name: 'Project worker', machineId: 'machine-2', groupLeaderId: leader.id },
        })
        const onSelect = vi.fn()
        renderWithProviders(
            <SessionList
                sessions={[leader, member]} searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={onSelect} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null}
            />
        )
        const dialog = within(screen.getByRole('dialog'))
        const machineBar = dialog.getByRole('group', { name: 'Filter sessions by machine' })
        expect(machineBar.classList.contains('max-md:hidden')).toBe(false)
        const input = dialog.getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'project' } })
        expect(dialog.getByRole('button', { name: /Project lead/i })).toBeVisible()
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        expect(dialog.getByRole('button', { name: /Project worker/i })).toHaveAttribute('data-search-highlighted')
        expect(dialog.getByTestId('search-result-announcement')).toHaveTextContent('1/1')
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).toHaveBeenCalledWith('member', undefined, undefined)

        fireEvent.click(within(machineBar).getByRole('button', { name: /All/ }))
        expect(input).toHaveValue('project')
        expect(window.localStorage.getItem(filterKey)).toBe('machine-2')
        expect(dialog.getByTestId('search-result-announcement')).toHaveTextContent(/\/2/)
    })

    it('searches archived and read sessions without changing the sidebar view', async () => {
        localStorage.setItem('hapi-session-list-status', 'active')
        localStorage.setItem('hapi-session-list-unread-only', 'true')
        const session = makeSession({
            id: 'old', active: false, metadata: { path: '/work/a', name: 'Archived project' },
            contentRevision: 2, readState: { readRevision: 2, manualUnread: false, version: 1 },
        })
        const searchSessionContent = vi.fn().mockResolvedValue({
            results: [{ session, match: { messageId: 'archived-match', snippet: 'older context', truncated: false } }],
            hasPotentiallyIncompleteResults: false,
        })
        const api = {
            searchSessionContent,
            getFeatures: vi.fn().mockResolvedValue({ githubPrAwareness: { enabled: false, source: 'default' } }),
        } as unknown as ApiClient
        renderWithProviders(
            <SessionList
                sessions={[session]} searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={vi.fn()} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={api}
            />
        )
        const input = screen.getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'archived' } })
        expect(screen.getByRole('button', { name: /Archived project/i })).toBeVisible()
        fireEvent.keyDown(input, { key: 'k', ctrlKey: true })
        fireEvent.change(input, { target: { value: 'older' } })
        expect(await screen.findByRole('button', { name: /Archived project.*older context/i })).toBeVisible()
        expect(searchSessionContent).toHaveBeenCalledWith('older', expect.any(Number), expect.any(AbortSignal), ['old'])
        expect(localStorage.getItem('hapi-session-list-status')).toBe('active')
        expect(localStorage.getItem('hapi-session-list-unread-only')).toBe('true')
    })

    it('keeps the sidebar query when a result is clicked', () => {
        renderSessionList([
            makeSession({ id: 'dev', updatedAt: 200, metadata: { path: '/work/vela', name: 'Developer' } }),
            makeSession({ id: 'other', updatedAt: 100, metadata: { path: '/work/other', name: 'Other' } }),
        ])

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'vela' } })
        expect(screen.queryByRole('button', { name: /^other\b/i })).toBeNull()

        fireEvent.click(screen.getByRole('button', { name: /Developer/ }))

        expect(screen.getByRole('searchbox')).toHaveValue('vela')
        expect(screen.queryByRole('button', { name: /^other\b/i })).toBeNull()
    })

    it('uses the configured dialog shortcut to cycle scope while preserving the query', () => {
        renderWithProviders(
            <SessionList
                sessions={[makeSession({ id: 'dev', active: true, metadata: { path: '/work/vela' } })]}
                searchDialog={{ shortcut: 'alt+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                api={null}
            />
        )
        const scope = screen.getByTestId('session-list-search-scope')
        const input = screen.getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'vela' } })

        fireEvent.keyDown(input, { key: 'k', ctrlKey: true })
        expect(scope).toHaveAttribute('data-search-scope', 'metadata')

        fireEvent.keyDown(scope, { key: 'k', altKey: true })
        expect(scope).toHaveAttribute('data-search-scope', 'content')
        expect(input).toHaveFocus()
        expect(input).toHaveValue('vela')

        fireEvent.keyDown(input, { key: 'k', altKey: true, repeat: true })
        expect(scope).toHaveAttribute('data-search-scope', 'content')

        fireEvent.keyDown(input, { key: 'k', altKey: true })
        expect(scope).toHaveAttribute('data-search-scope', 'metadata')
        expect(input).toHaveValue('vela')
    })

    it('preserves reverse Tab navigation for a composer-only search shortcut', () => {
        renderWithProviders(
            <SessionList
                sessions={[makeSession({ id: 'dev', active: true, metadata: { path: '/work/vela' } })]}
                searchDialog={{ shortcut: 'shift+Tab', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                api={null}
            />
        )
        const scope = screen.getByTestId('session-list-search-scope')
        const input = screen.getByRole('searchbox')
        fireEvent.keyDown(input, { key: 'Tab', shiftKey: true })
        expect(scope).toHaveAttribute('data-search-scope', 'metadata')
        fireEvent.click(scope)
        expect(scope).toHaveAttribute('data-search-scope', 'content')
    })

    it('keeps the first-use scope tip in the sidebar and outside the modal flow', () => {
        const session = makeSession({ id: 'dev', active: true, metadata: { path: '/work/vela' } })
        const modal = renderWithProviders(
            <SessionList
                sessions={[session]} searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={vi.fn()} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null}
            />
        )
        fireEvent.click(screen.getByTestId('session-list-search-scope'))
        expect(screen.getByTestId('session-list-search-scope')).toHaveAttribute('data-search-scope', 'content')
        expect(screen.queryByRole('button', { name: 'Got it' })).toBeNull()
        expect(window.localStorage.getItem('hapi.fue.v1.session-list-search-scope')).toBeNull()
        modal.unmount()

        renderSessionList([session])
        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        fireEvent.click(screen.getByTestId('session-list-search-scope'))
        expect(screen.getByRole('button', { name: 'Got it' })).toBeVisible()
    })

    it.each(['sidebar', 'dialog'])('passes the matching message to session selection from the %s', async (surface) => {
        const session = makeSession({ id: 'dev', active: true, metadata: { path: '/work/vela', name: 'Developer' } })
        const onSelect = vi.fn()
        const searchSessionContent = vi.fn().mockResolvedValue({
            results: [{ session, match: { messageId: 'message-1', snippet: 'Update the budget', truncated: false } }],
            hasPotentiallyIncompleteResults: false,
        })
        const api = {
            searchSessionContent,
            getFeatures: vi.fn().mockResolvedValue({ githubPrAwareness: { enabled: false, source: 'default' } }),
        } as unknown as ApiClient
        renderWithProviders(
            <SessionList
                sessions={[session]}
                searchDialog={surface === 'dialog' ? { shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() } : undefined}
                onSelect={onSelect}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                api={api}
            />
        )
        if (surface === 'sidebar') fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const input = screen.getByRole('searchbox')
        if (surface === 'dialog') fireEvent.keyDown(input, { key: 'k', ctrlKey: true })
        else fireEvent.click(screen.getByTestId('session-list-search-scope'))
        fireEvent.change(input, { target: { value: 'budget' } })
        const result = await screen.findByRole('button', { name: /Developer.*Update the budget/ })
        if (surface === 'dialog') {
            fireEvent.keyDown(input, { key: 'ArrowDown' })
            expect(within(screen.getByRole('dialog')).getByTestId('search-result-announcement')).toHaveTextContent('Developer: Update the budget')
            fireEvent.keyDown(input, { key: 'Enter' })
            fireEvent.keyUp(input, { key: 'Enter' })
        } else fireEvent.click(result)
        expect(onSelect).toHaveBeenCalledWith('dev', 'message-1', 'budget')
    })
})
