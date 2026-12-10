import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import { useSessionActions } from './useSessionActions'
import { ApiError, type ApiClient } from '@/api/client'
import { queryKeys } from '@/lib/query-keys'
import { ToastProvider } from '@/lib/toast-context'
import * as composerDraft from '@/hooks/useComposerDraft'

function createWrapper(queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
})) {
    return function Wrapper({ children }: { children: ReactNode }) {
        return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    }
}

function createMockApi(reopenSession: (sessionId: string) => Promise<{ ok: true; sessionId: string; resumed: boolean }>): ApiClient {
    return { reopenSession } as unknown as ApiClient
}

beforeEach(() => {
    vi.clearAllMocks()
})

afterEach(() => {
    vi.restoreAllMocks()
})

describe('useSessionActions - local archive progress', () => {
    it('does not subscribe each action consumer to the shared mutation cache', () => {
        const client = new QueryClient()
        const subscribe = vi.spyOn(client.getMutationCache(), 'subscribe')
        const hook = renderHook(() => useSessionActions(null, 'session-A'), { wrapper: createWrapper(client) })
        hook.rerender()
        expect(subscribe).not.toHaveBeenCalled()
    })

    it.each(['success', 'failure'])('tracks its own unfinished archive (%s)', async outcome => {
        let resolve!: () => void
        let reject!: (error: Error) => void
        const archivePromise = new Promise<void>((done, fail) => { resolve = done; reject = fail })
        const api = { archiveSession: vi.fn(() => archivePromise) } as unknown as ApiClient
        const wrapper = createWrapper()
        const initiator = renderHook(() => useSessionActions(api, 'session-A'), { wrapper })
        let pending!: Promise<unknown>
        act(() => { pending = initiator.result.current.archiveSession().catch(error => error) })
        await waitFor(() => expect(initiator.result.current.isPending).toBe(true))
        const observer = renderHook(() => useSessionActions(api, 'session-A'), { wrapper })
        expect(observer.result.current.isPending).toBe(false)
        await act(async () => {
            if (outcome === 'success') resolve()
            else reject(new Error('Archive failed'))
            await pending
        })
        await waitFor(() => expect(initiator.result.current.isPending).toBe(false))
        initiator.unmount()
        observer.unmount()
    })
})

describe('useSessionActions - reopenSession', () => {
    it('discards a replacement returned after changing the authenticated connection', async () => {
        const client = new QueryClient()
        const invalidate = vi.spyOn(client, 'invalidateQueries')
        const transfer = vi.spyOn(composerDraft, 'transferReopenDraft').mockResolvedValue(undefined)
        let confirm!: () => void
        const pending = new Promise<void>(resolve => { confirm = resolve })
        const reopen = vi.fn(async () => {
            await pending
            return { ok: true as const, sessionId: 'old-connection-replacement', resumed: true }
        })
        const api = createMockApi(reopen)
        const useTestOperation = () => useSessionActions(api, 'shared-id')
        // Keep the provider mounted, as App does when the user signs in again.
        const first = {}
        const second = {}
        let setConnection!: (connection: object) => void
        function Wrapper({ children }: { children: ReactNode }) {
            const [connection, updateConnection] = useState(first)
            setConnection = updateConnection
            return <QueryClientProvider client={client}><ToastProvider connection={connection}>{children}</ToastProvider></QueryClientProvider>
        }
        const { result } = renderHook(useTestOperation, { wrapper: Wrapper })
        let operation!: Promise<unknown>
        act(() => { operation = result.current.reopenSession().catch(error => error) })
        await waitFor(() => expect(reopen).toHaveBeenCalledOnce())
        act(() => setConnection(second))
        await act(async () => {
            confirm()
            await expect(operation).resolves.toMatchObject({ message: 'Connection changed' })
        })
        expect(transfer).not.toHaveBeenCalled()
        expect(invalidate).not.toHaveBeenCalled()
    })

    it.each(['session-A', 'session-B'])('preserves a newer archive while refreshing reopen target %s', async targetId => {
        const client = new QueryClient()
        const source = {
            id: 'session-A', active: false, activeAt: 1, metadataVersion: 1,
            metadata: { lifecycleState: 'archived' },
        }
        const target = { ...source, id: targetId }
        const summaries = targetId === source.id ? [source] : [source, target]
        client.setQueryData(queryKeys.sessions, { sessions: summaries })
        client.setQueryData(queryKeys.session(source.id), { session: source })
        client.setQueryData(queryKeys.session(target.id), { session: target })
        let finishRefresh!: () => void
        const refresh = new Promise<void>(resolve => { finishRefresh = resolve })
        const invalidate = vi.spyOn(client, 'invalidateQueries').mockImplementation(() => refresh)
        let confirm!: () => void
        const confirmation = new Promise<void>(resolve => { confirm = resolve })
        const archivedAgain = { ...target, activeAt: 2, metadataVersion: 3 }
        const getSession = vi.fn(async () => ({ session: archivedAgain }))
        const api = {
            getSession,
            reopenSession: async () => {
                await confirmation
                return { ok: true, resumed: true, sessionId: target.id }
            },
        } as unknown as ApiClient
        const { result } = renderHook(() => useSessionActions(api, source.id), { wrapper: createWrapper(client) })
        const cachedDetail = () => client.getQueryData<{ session: typeof target }>(queryKeys.session(target.id))?.session
        const cachedSummary = () => client.getQueryData<{ sessions: typeof summaries }>(queryKeys.sessions)?.sessions.find(row => row.id === target.id)
        let operationResult!: Promise<unknown>
        act(() => {
            operationResult = result.current.reopenSession()
        })
        await waitFor(() => expect(result.current.isPending).toBe(true))
        expect(cachedDetail()?.active).toBe(false)
        expect(cachedSummary()?.active).toBe(false)

        client.setQueryData(queryKeys.sessions, { sessions: summaries.map(row => row.id === targetId ? archivedAgain : row) })
        client.setQueryData(queryKeys.session(targetId), { session: archivedAgain })

        try {
            await act(async () => {
                confirm()
                await expect(operationResult).resolves.toMatchObject({ sessionId: targetId, finalState: 'archived' })
            })
            expect(getSession).toHaveBeenCalledExactlyOnceWith(targetId, { fresh: true, signal: expect.any(AbortSignal) })
            expect(cachedDetail()).toEqual(archivedAgain)
            expect(cachedSummary()).toEqual(archivedAgain)
            expect(invalidate.mock.calls.map(([filter]) => filter?.queryKey)).toEqual([queryKeys.session(target.id), queryKeys.sessions])
            if (target.id !== source.id) {
                expect(client.getQueryData(queryKeys.session(source.id))).toEqual({ session: source })
            }
        } finally {
            finishRefresh()
        }
    })

    it('does not replace newer session presence when an archive response arrives late', async () => {
        const client = new QueryClient()
        const archived = { id: 'session-A', active: false, activeAt: 1, metadata: { lifecycleState: 'archived' } }
        const reopened = { ...archived, active: true, activeAt: 2, thinking: true, metadata: { lifecycleState: 'running' } }
        client.setQueryData(queryKeys.sessions, { sessions: [archived] })
        client.setQueryData(queryKeys.session(archived.id), { session: archived })
        let confirm!: () => void
        const archiveSession = vi.fn(() => new Promise<void>(resolve => { confirm = resolve }))
        const api = { archiveSession } as unknown as ApiClient
        const refresh = vi.spyOn(client, 'invalidateQueries')
        const { result } = renderHook(() => useSessionActions(api, archived.id), { wrapper: createWrapper(client) })
        let operation!: Promise<void>
        act(() => { operation = result.current.archiveSession() })
        await waitFor(() => expect(archiveSession).toHaveBeenCalledOnce())
        client.setQueryData(queryKeys.sessions, { sessions: [reopened] })
        client.setQueryData(queryKeys.session(archived.id), { session: reopened })
        await act(async () => { confirm(); await operation })
        expect(client.getQueryData(queryKeys.sessions)).toEqual({ sessions: [reopened] })
        expect(client.getQueryData(queryKeys.session(archived.id))).toEqual({ session: reopened })
        expect(refresh).toHaveBeenCalledWith({ queryKey: queryKeys.session(archived.id) })
        expect(refresh).toHaveBeenCalledWith({ queryKey: queryKeys.sessions })
    })

    it('invokes api.reopenSession with the session id and forwards the response', async () => {
        const reopen = vi.fn(async (_sessionId: string) => ({
            ok: true as const,
            sessionId: 'session-A-spawned',
            resumed: true
        }))
        const api = createMockApi(reopen)

        const { result } = renderHook(
            () => useSessionActions(api, 'session-A', 'cursor'),
            { wrapper: createWrapper() },
        )

        let response: { ok: true; sessionId: string; resumed: boolean } | undefined
        await act(async () => {
            response = (await result.current.reopenSession()) ?? undefined
        })

        expect(reopen).toHaveBeenCalledWith('session-A')
        // The mutation must propagate the response so the UI can navigate to the
        // possibly-new spawn id when resumeSession merges the row.
        expect(response).toEqual({ ok: true, sessionId: 'session-A-spawned', resumed: true })
    })

    it('throws when api or sessionId is missing', async () => {
        const { result } = renderHook(
            () => useSessionActions(null, null, null),
            { wrapper: createWrapper() },
        )

        await expect(result.current.reopenSession()).rejects.toThrow('Session unavailable')
    })

    it('surfaces an ApiError so the UI can render the 422 missing-metadata payload', async () => {
        const reopen = vi.fn(async () => {
            throw new ApiError(
                'HTTP 422 Unprocessable Entity: {"error":"Cursor session id is missing from metadata; reopen requires the original cursor chat id","missing":["cursorSessionId"]}',
                422,
                'Cursor session id is missing from metadata; reopen requires the original cursor chat id',
                '{"error":"Cursor session id is missing from metadata; reopen requires the original cursor chat id","missing":["cursorSessionId"]}'
            )
        })
        const api = createMockApi(reopen as unknown as ApiClient['reopenSession'])

        const { result } = renderHook(
            () => useSessionActions(api, 'session-X', 'cursor'),
            { wrapper: createWrapper() },
        )

        let captured: unknown
        await act(async () => {
            try {
                await result.current.reopenSession()
            } catch (error) {
                captured = error
            }
        })

        expect(captured).toBeInstanceOf(ApiError)
        const apiError = captured as ApiError
        expect(apiError.status).toBe(422)
        expect(apiError.body).toContain('cursorSessionId')

        await waitFor(() => {
            // The hook should not get stuck pending after the failure.
            expect(result.current.isPending).toBe(false)
        })
    })

    it('does not invalidate the source session detail when reopen returns a different id', async () => {
        const reopen = vi.fn(async () => ({
            ok: true as const,
            sessionId: 'session-B',
            resumed: true,
        }))
        const queryClient = new QueryClient({
            defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
        })
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
        const api = createMockApi(reopen)
        const wrapper = ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        )
        const { result } = renderHook(
            () => useSessionActions(api, 'session-A', 'cursor'),
            { wrapper },
        )

        await act(async () => {
            await result.current.reopenSession()
        })

        await waitFor(() => {
            expect(invalidate).toHaveBeenCalledWith({ queryKey: ['sessions'] })
        })
        expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ['session', 'session-A'] })
    })

    it('invalidates the source session detail when reopen returns the same id', async () => {
        const reopen = vi.fn(async () => ({
            ok: true as const,
            sessionId: 'session-A',
            resumed: true,
        }))
        const queryClient = new QueryClient({
            defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
        })
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
        const api = createMockApi(reopen)
        const wrapper = ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        )
        const { result } = renderHook(
            () => useSessionActions(api, 'session-A', 'cursor'),
            { wrapper },
        )

        await act(async () => {
            await result.current.reopenSession()
        })

        await waitFor(() => {
            expect(invalidate).toHaveBeenCalledWith({ queryKey: ['session', 'session-A'] })
        })
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['sessions'] })
    })
})

describe('useSessionActions - setModel', () => {
    it('stays pending until the refreshed session detail is available', async () => {
        let releaseSessionRefresh!: () => void
        const sessionRefresh = new Promise<void>((resolve) => {
            releaseSessionRefresh = resolve
        })
        const queryClient = new QueryClient({
            defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
        })
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries').mockImplementation(async (filters) => {
            if (JSON.stringify(filters?.queryKey) === JSON.stringify(['session', 'session-A'])) {
                await sessionRefresh
            }
        })
        const api = {
            setModel: vi.fn(async () => undefined),
        } as unknown as ApiClient
        const wrapper = ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        )
        const { result } = renderHook(
            () => useSessionActions(api, 'session-A', 'agy'),
            { wrapper },
        )

        let settled = false
        const change = result.current.setModel('gemini-3.5-flash-low').then(() => {
            settled = true
        })

        await waitFor(() => expect(api.setModel).toHaveBeenCalled())
        expect(result.current.isPending).toBe(true)
        expect(settled).toBe(false)

        releaseSessionRefresh()
        await act(async () => await change)

        expect(settled).toBe(true)
        await waitFor(() => expect(result.current.isPending).toBe(false))
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['session', 'session-A'] })
    })
})
