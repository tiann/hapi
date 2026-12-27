import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createElement, type ReactNode } from 'react'
import { useSessions } from '@/hooks/queries/useSessions'
import { queryKeys } from '@/lib/query-keys'
import type { SessionsResponse } from '@/types/api'
import { useSessionActions } from './useSessionActions'
import { ApiError, type ApiClient } from '@/api/client'
import { CodexQuestionSubmissionProvider, getCodexQuestionSubmission, useCodexQuestionSubmission, type CodexQuestionSubmission } from '@/components/ToolCard/CodexQuestionSubmission'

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

describe('useSessionActions - setPinMode refresh', () => {
    const list = (pinned: boolean) => ({
        sessions: [{ id: 'session-A', pinned, updatedAt: 1 }],
    }) as unknown as SessionsResponse

    async function pinWithPendingRefetch() {
        const client = new QueryClient({
            defaultOptions: { mutations: { retry: false }, queries: { retry: false, staleTime: Infinity } },
        })
        client.setQueryData(queryKeys.sessions, list(true))
        const finish: Array<(response: SessionsResponse) => void> = []
        const api = {
            setSessionPinMode: vi.fn(async () => {}),
            getSessions: vi.fn(() => new Promise<SessionsResponse>(resolve => { finish.push(resolve) })),
        } as unknown as ApiClient
        const hook = renderHook(() => {
            useSessions(api)
            return useSessionActions(api, 'session-A')
        }, { wrapper: createWrapper(client) })
        let result!: { pinnedAfterRefresh: Promise<boolean> }
        await act(async () => { result = await hook.result.current.setPinMode('none') })
        await waitFor(() => expect(finish).toHaveLength(1))
        const settled = vi.fn()
        void result.pinnedAfterRefresh.then(settled)
        const replaceRefetch = async () => {
            const count = finish.length + 1
            await act(async () => {
                void client.invalidateQueries({ queryKey: queryKeys.sessions })
                await new Promise(resolve => setTimeout(resolve, 5))
            })
            expect(finish).toHaveLength(count)
        }
        return { client, finish, settled, hook, replaceRefetch }
    }

    it('waits for the last refetch when others replace the one it started', async () => {
        const { finish, settled, replaceRefetch } = await pinWithPendingRefetch()

        for (let i = 0; i < 3; i++) await replaceRefetch()
        expect(settled).not.toHaveBeenCalled()

        await act(async () => finish[3]!(list(false)))
        await waitFor(() => expect(settled).toHaveBeenCalledWith(false))
    })

    it('settles when the list query is removed mid-refetch', async () => {
        const { client, settled, hook, replaceRefetch } = await pinWithPendingRefetch()

        for (let i = 0; i < 3; i++) await replaceRefetch()
        hook.unmount()
        client.clear()

        await waitFor(() => expect(settled).toHaveBeenCalledTimes(1))
    })
})

describe('useSessionActions - reopenSession', () => {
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
            response = await result.current.reopenSession()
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

describe('useSessionActions - setPermissionMode (agy auto gate)', () => {
    const createPermissionApi = () => ({
        setPermissionMode: vi.fn(async () => undefined),
    } as unknown as ApiClient)

    it('sends api.setPermissionMode for auto when the agy session advertises it', async () => {
        const api = createPermissionApi()
        // Ids exactly as the CLI publishes them in metadata.agyAvailableModes
        // (agy-native ACP ids; only 'auto' coincides with a HAPI mode id).
        const { result } = renderHook(
            () => useSessionActions(api, 'session-A', 'agy', undefined, ['default', 'accept-edits', 'auto', 'plan']),
            { wrapper: createWrapper() },
        )

        await act(async () => {
            await result.current.setPermissionMode('auto')
        })

        expect(api.setPermissionMode).toHaveBeenCalledWith('session-A', 'auto')
    })

    it.each([
        ['without auto among the advertised modes', ['default', 'accept-edits', 'plan'] as const],
        ['with no advertised modes at all', undefined],
    ])('rejects auto for an agy session %s without calling the api', async (_label, agyAvailableModes) => {
        const api = createPermissionApi()
        const { result } = renderHook(
            () => useSessionActions(api, 'session-A', 'agy', undefined, agyAvailableModes),
            { wrapper: createWrapper() },
        )

        await expect(result.current.setPermissionMode('auto')).rejects.toThrow('Invalid permission mode for session flavor')
        expect(api.setPermissionMode).not.toHaveBeenCalled()
    })
})

describe('useSessionActions - deletion receipt cleanup', () => {
    const receipt: CodexQuestionSubmission = { status: 'answered', answers: { q: { answers: ['Web'] } } }

    function renderWithReceipt(deleteSession: (sessionId: string) => Promise<void>) {
        const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient },
                createElement(CodexQuestionSubmissionProvider, null, children))
        const { result, unmount } = renderHook(() => ({
            actions: useSessionActions({ deleteSession } as unknown as ApiClient, 'session-A'),
            submissions: useCodexQuestionSubmission('session-A')
        }), { wrapper })
        act(() => {
            queryClient.setQueryData(queryKeys.session('session-A'), {
                session: {
                    id: 'session-A',
                    agentStateVersion: 1,
                    agentState: { requests: { question: {
                        tool: 'request_user_input', arguments: {}, instanceId: 'issuance'
                    } } }
                }
            })
        })
        act(() => { result.current.submissions.record!('session-A', 'question', 'issuance', receipt) })
        expect(getCodexQuestionSubmission(result.current.submissions.submissions, 'question', 'issuance')).toEqual(receipt)
        return { result, unmount }
    }

    it('clears Codex question receipts after a confirmed deletion', async () => {
        const { result, unmount } = renderWithReceipt(vi.fn(async () => {}))
        await act(async () => { await result.current.actions.deleteSession() })
        expect(getCodexQuestionSubmission(result.current.submissions.submissions, 'question', 'issuance')).toBeUndefined()
        unmount()
    })

    it('keeps Codex question receipts when the deletion fails', async () => {
        const { result, unmount } = renderWithReceipt(vi.fn(async () => {
            throw new Error('Delete failed')
        }))
        await act(async () => {
            await expect(result.current.actions.deleteSession()).rejects.toThrow('Delete failed')
        })
        expect(getCodexQuestionSubmission(result.current.submissions.submissions, 'question', 'issuance')).toEqual(receipt)
        unmount()
    })
})
