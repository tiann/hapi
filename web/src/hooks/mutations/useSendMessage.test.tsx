import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { SEND_ORDERING_GRACE_MS, resetSendPipelines, useSendMessage, type SendMessageAcceptance, SEND_REPLAY_MAX_AGE_MS, keepStoppedSend, keepSendAsFailed, sendIsAwaitingCancel } from './useSendMessage'
import { ApiError, type ApiClient } from '@/api/client'
import type { DraftWrites } from '@/lib/clearDraftsAfterSend'
import { listSends, rememberSend, resetSendOutbox } from '@/lib/sendOutbox'
import { setPageGoingAwayForTests } from '@/lib/pageGoingAway'

/** What the tests let the hook see of its message window: the rows it holds, and who is watching them. */
const window = vi.hoisted(() => ({
    messages: [] as Array<{ id?: string; localId: string; createdAt?: number; invokedAt: number | null; status?: string; originalText?: string }>,
    listeners: new Set<() => void>(),
}))

vi.mock('@/lib/message-window-store', () => ({
    appendOptimisticMessage: vi.fn(),
    getMessageWindowState: vi.fn(() => ({ messages: window.messages })),
    updateMessageStatus: vi.fn(),
    removeOptimisticMessage: vi.fn(),
    subscribeMessageWindow: vi.fn((_sessionId: string, listener: () => void) => {
        window.listeners.add(listener)
        return () => {
            window.listeners.delete(listener)
        }
    }),
}))

vi.mock('@/hooks/usePlatform', () => ({
    usePlatform: () => ({
        haptic: { notification: vi.fn() },
    }),
}))

vi.mock('@/lib/messages', () => ({
    makeClientSideId: vi.fn(() => 'local-id-1'),
}))

function createWrapper() {
    const queryClient = new QueryClient({
        defaultOptions: { mutations: { retry: false } },
    })
    return function Wrapper({ children }: { children: ReactNode }) {
        return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    }
}

function createMockApi(sendMessage: (...args: unknown[]) => Promise<void> = async () => {}): ApiClient {
    return { sendMessage } as unknown as ApiClient
}

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void
    const promise = new Promise<T>((res) => {
        resolve = res
    })
    return { promise, resolve }
}

// The sends of a session outlive the page that started them (they are kept outside the hook), and
// those not yet the hub's outlive the page itself: each case starts with none of either.
beforeEach(() => {
    resetSendPipelines()
    resetSendOutbox()
    // A page another test sent on its way out is back.
    setPageGoingAwayForTests(false)
})

describe('useSendMessage', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('calls onSuccess with the session ID that was sent', async () => {
        const onSuccess = vi.fn()
        const api = createMockApi()

        const { result } = renderHook(
            () => useSendMessage(api, 'session-A', { onSuccess }),
            { wrapper: createWrapper() },
        )

        act(() => {
            result.current.sendMessage('hello')
        })

        await waitFor(() => {
            expect(onSuccess).toHaveBeenCalledWith('session-A', expect.any(Array))
        })
    })

    it('keeps a thinking-session send in flight until the POST confirms it is queued', async () => {
        const request = deferred<void>()
        const api = createMockApi(() => request.promise)
        const { appendOptimisticMessage, updateMessageStatus } = await import('@/lib/message-window-store')
        const appendMock = vi.mocked(appendOptimisticMessage)
        const updateMock = vi.mocked(updateMessageStatus)

        const { result } = renderHook(
            () => useSendMessage(api, 'session-A', { isSessionThinking: true }),
            { wrapper: createWrapper() },
        )

        act(() => {
            void result.current.sendMessage('queue this')
        })

        await waitFor(() => {
            expect(appendMock).toHaveBeenCalledWith(
                'session-A',
                expect.objectContaining({
                    localId: 'local-id-1',
                    status: 'sending',
                }),
            )
        })
        expect(updateMock).not.toHaveBeenCalledWith('session-A', 'local-id-1', 'queued')

        await act(async () => {
            request.resolve()
            await request.promise
        })

        await waitFor(() => {
            expect(updateMock).toHaveBeenCalledWith('session-A', 'local-id-1', 'queued')
        })
    })

    it('forwards delivery mode and retains it on the optimistic message', async () => {
        const sendMock = vi.fn(async () => {})
        const api = createMockApi(sendMock)
        const { appendOptimisticMessage } = await import('@/lib/message-window-store')

        const { result } = renderHook(
            () => useSendMessage(api, 'session-A'),
            { wrapper: createWrapper() },
        )

        act(() => {
            void result.current.sendMessage('steer this', undefined, null, 'steer')
        })

        await waitFor(() => {
            expect(sendMock).toHaveBeenCalledWith(
                'session-A',
                'steer this',
                'local-id-1',
                undefined,
                null,
                'steer',
                // The request can still be stopped by the user; nothing else rides on it.
                { signal: expect.any(AbortSignal) },
            )
        })
        expect(appendOptimisticMessage).toHaveBeenCalledWith(
            'session-A',
            expect.objectContaining({
                content: expect.objectContaining({
                    meta: { deliveryMode: 'steer' },
                }),
            }),
        )
    })

    it('calls onSuccess with resolved session ID, not the original', async () => {
        const onSuccess = vi.fn()
        const api = createMockApi()

        const { result } = renderHook(
            () => useSendMessage(api, 'session-original', {
                onSuccess,
                resolveSessionId: async () => ({ sessionId: 'session-resolved', resumed: true }),
                onSessionResolved: vi.fn(),
            }),
            { wrapper: createWrapper() },
        )

        act(() => {
            result.current.sendMessage('hello')
        })

        await waitFor(() => {
            expect(onSuccess).toHaveBeenCalledWith('session-resolved', expect.any(Array))
        })
    })

    it('does not call onSuccess when send fails', async () => {
        const onSuccess = vi.fn()
        const api = createMockApi(async () => {
            throw new Error('network error')
        })

        const { result } = renderHook(
            () => useSendMessage(api, 'session-A', { onSuccess }),
            { wrapper: createWrapper() },
        )

        act(() => {
            result.current.sendMessage('hello')
        })

        await waitFor(() => {
            expect(result.current.isSending).toBe(false)
        })

        expect(onSuccess).not.toHaveBeenCalled()
    })

    // assistant-ui clears the composer eagerly when send is invoked, so to
    // retain the typed text on failure we hand the original input back
    // through the `onError` callback.  The three branches below cover the
    // acceptance criteria: 5xx/network, 4xx, and 2xx.
    describe('composer text retention on send failure', () => {
        it('5xx/network: onError fires with the original text so the composer can restore it', async () => {
            const onError = vi.fn()
            const onSuccess = vi.fn()
            const api = createMockApi(async () => {
                // request<T>() throws plain Error for 5xx with this shape.
                throw new Error('HTTP 503 Service Unavailable: hub down')
            })

            const { result } = renderHook(
                () => useSendMessage(api, 'session-A', { onError, onSuccess }),
                { wrapper: createWrapper() },
            )

            act(() => {
                result.current.sendMessage('keep this text on 503')
            })

            await waitFor(() => {
                expect(onError).toHaveBeenCalledTimes(1)
            })
            const info = onError.mock.calls[0][0] as { text: string; error: unknown; mutationStarted: boolean }
            expect(info.text).toBe('keep this text on 503')
            expect(info.mutationStarted).toBe(true)
            expect(info.error).toBeInstanceOf(Error)
            expect((info.error as Error).message).toContain('503')
            expect(onSuccess).not.toHaveBeenCalled()
        })

        it('keeps a failed send\'s delivery mode for error restoration', async () => {
            const onError = vi.fn()
            const api = createMockApi(async () => {
                throw new Error('HTTP 503 Service Unavailable: hub down')
            })

            const { result } = renderHook(
                () => useSendMessage(api, 'session-A', { onError }),
                { wrapper: createWrapper() },
            )

            act(() => {
                void result.current.sendMessage('restore the explicit queue', undefined, null, 'queue')
            })

            await waitFor(() => {
                expect(onError).toHaveBeenCalledTimes(1)
            })
            expect(onError.mock.calls[0]?.[0]).toMatchObject({
                text: 'restore the explicit queue',
                deliveryMode: 'queue',
                mutationStarted: true,
            })
        })

        it('network: onError fires with the original text on a fetch-level rejection', async () => {
            const onError = vi.fn()
            // Simulates a TypeError surfaced by fetch() when the hub socket
            // dies mid-request (e.g. daily-rebuild restart blip).
            const api = createMockApi(async () => {
                throw new TypeError('Failed to fetch')
            })

            const { result } = renderHook(
                () => useSendMessage(api, 'session-A', { onError }),
                { wrapper: createWrapper() },
            )

            act(() => {
                result.current.sendMessage('keep this on a dropped fetch')
            })

            await waitFor(() => {
                expect(onError).toHaveBeenCalledTimes(1)
            })
            const info = onError.mock.calls[0][0] as { text: string; error: unknown; mutationStarted: boolean }
            expect(info.text).toBe('keep this on a dropped fetch')
            expect(info.mutationStarted).toBe(true)
            expect(info.error).toBeInstanceOf(TypeError)
        })

        it('4xx: onError fires with the original text so the inline affordance can render', async () => {
            const onError = vi.fn()
            const api = createMockApi(async () => {
                // request<T>() throws plain Error for 4xx (e.g. 400/403).
                throw new Error('HTTP 400 Bad Request: invalid payload')
            })

            const { result } = renderHook(
                () => useSendMessage(api, 'session-A', { onError }),
                { wrapper: createWrapper() },
            )

            act(() => {
                result.current.sendMessage('keep this text on 400')
            })

            await waitFor(() => {
                expect(onError).toHaveBeenCalledTimes(1)
            })
            const info = onError.mock.calls[0][0] as { text: string; error: unknown }
            expect(info.text).toBe('keep this text on 400')
            expect((info.error as Error).message).toContain('400')
        })

        it('2xx: onError is not called and onSuccess fires (composer clears as today)', async () => {
            const onError = vi.fn()
            const onSuccess = vi.fn()
            const api = createMockApi()

            const { result } = renderHook(
                () => useSendMessage(api, 'session-A', { onError, onSuccess }),
                { wrapper: createWrapper() },
            )

            act(() => {
                result.current.sendMessage('clean send')
            })

            await waitFor(() => {
                expect(onSuccess).toHaveBeenCalledWith('session-A', expect.any(Array))
            })
            expect(onError).not.toHaveBeenCalled()
        })

        it('non-Error throws still surface text; the consumer falls back to its default message', async () => {
            const onError = vi.fn()
            const api = createMockApi(async () => {
                // Defensive case — some providers throw bare strings/objects.
                // We must not swallow these or the composer would silently
                // eat the user's text again.
                throw 'opaque failure'
            })

            const { result } = renderHook(
                () => useSendMessage(api, 'session-A', { onError }),
                { wrapper: createWrapper() },
            )

            act(() => {
                result.current.sendMessage('keep this on opaque failure')
            })

            await waitFor(() => {
                expect(onError).toHaveBeenCalledTimes(1)
            })
            const info = onError.mock.calls[0][0] as { text: string; error: unknown; scheduledAt: number | null }
            expect(info.text).toBe('keep this on opaque failure')
            expect(info.error).toBe('opaque failure')
            expect(info.scheduledAt).toBeNull()
        })

        it('carries scheduledAt through onError so the composer can restore a failed scheduled send as scheduled', async () => {
            // Without this, SessionChat clears pendingSchedule on accept and the
            // subsequent failure's restore would silently downgrade a scheduled
            // send to immediate -- the operator hits send again and the message
            // dispatches now instead of at the chosen time.
            const onError = vi.fn()
            const api = createMockApi(async () => {
                throw new Error('HTTP 503 Service Unavailable')
            })
            const scheduledAt = Date.now() + 5 * 60 * 1000

            const { result } = renderHook(
                () => useSendMessage(api, 'session-A', { onError }),
                { wrapper: createWrapper() },
            )

            act(() => {
                result.current.sendMessage('see you in 5', undefined, scheduledAt)
            })

            await waitFor(() => {
                expect(onError).toHaveBeenCalledTimes(1)
            })
            const info = onError.mock.calls[0][0] as { text: string; scheduledAt: number | null }
            expect(info.text).toBe('see you in 5')
            expect(info.scheduledAt).toBe(scheduledAt)
        })

        it('immediate send: scheduledAt is null in onError', async () => {
            const onError = vi.fn()
            const api = createMockApi(async () => {
                throw new Error('boom')
            })

            const { result } = renderHook(
                () => useSendMessage(api, 'session-A', { onError }),
                { wrapper: createWrapper() },
            )

            act(() => {
                result.current.sendMessage('immediate')
            })

            await waitFor(() => {
                expect(onError).toHaveBeenCalledTimes(1)
            })
            const info = onError.mock.calls[0][0] as { scheduledAt: number | null }
            expect(info.scheduledAt).toBeNull()
        })

        it('removes the optimistic row on failure so the composer-restore path is the single retry surface', async () => {
            // Without this, the thread keeps a stale `failed` bubble next to
            // the restored composer text, and the operator can stack a
            // duplicate by retrying from either surface.
            const onError = vi.fn()
            const api = createMockApi(async () => {
                throw new Error('HTTP 503')
            })

            const { removeOptimisticMessage, updateMessageStatus } = await import('@/lib/message-window-store')
            const removeMock = vi.mocked(removeOptimisticMessage)
            const updateMock = vi.mocked(updateMessageStatus)

            const { result } = renderHook(
                () => useSendMessage(api, 'session-A', { onError }),
                { wrapper: createWrapper() },
            )

            act(() => {
                result.current.sendMessage('hello')
            })

            await waitFor(() => {
                expect(onError).toHaveBeenCalledTimes(1)
            })
            // The optimistic row is removed instead of being kept as failed.
            expect(removeMock).toHaveBeenCalledWith('session-A', 'local-id-1')
            // Defensive: nothing else should have transitioned the row to
            // 'failed' on this path -- we removed it outright.
            expect(updateMock.mock.calls.some((call) => call[2] === 'failed')).toBe(false)
        })

        it('carries sessionId through onError so a resumed-session POST that fails restores into the right composer', async () => {
            // Inactive-session resume: useSendMessage resolves a target id,
            // kicks off async navigation, and then the POST can fail.  The
            // route component keys sendError state by sessionId so the
            // restore lands on the resumed session, not the old one whose
            // composer the operator has already navigated away from.
            const onError = vi.fn()
            const api = createMockApi(async () => {
                throw new Error('HTTP 500')
            })

            const { result } = renderHook(
                () => useSendMessage(api, 'session-original', {
                    onError,
                    resolveSessionId: async () => ({ sessionId: 'session-resolved', resumed: true }),
                    onSessionResolved: vi.fn(),
                }),
                { wrapper: createWrapper() },
            )

            act(() => {
                result.current.sendMessage('hi from resumed')
            })

            await waitFor(() => {
                expect(onError).toHaveBeenCalledTimes(1)
            })
            const info = onError.mock.calls[0][0] as { sessionId: string; text: string }
            expect(info.sessionId).toBe('session-resolved')
            expect(info.text).toBe('hi from resumed')
        })

        it('attachment send: keeps the failed row in the thread and skips composer-restore', async () => {
            // The composer-restore path can't reinstate uploaded attachment
            // metadata, so for sends with attachments we fall back to the
            // legacy failed-bubble UX (operator retries via the in-thread
            // retry button, which re-fires the send WITH attachments).
            const onError = vi.fn()
            const api = createMockApi(async () => {
                throw new Error('HTTP 503')
            })

            const { removeOptimisticMessage, updateMessageStatus } = await import('@/lib/message-window-store')
            const removeMock = vi.mocked(removeOptimisticMessage)
            const updateMock = vi.mocked(updateMessageStatus)

            const { result } = renderHook(
                () => useSendMessage(api, 'session-A', { onError }),
                { wrapper: createWrapper() },
            )

            act(() => {
                result.current.sendMessage('see this image', [
                    { id: 'att-1', filename: 'x.png', mimeType: 'image/png', size: 1, path: '/x.png' }
                ])
            })

            await waitFor(() => {
                expect(updateMock).toHaveBeenCalledWith('session-A', 'local-id-1', 'failed')
            })
            // No composer-restore: onError is NOT fired and the optimistic
            // row is NOT removed -- both would destroy the attachment UX.
            expect(onError).not.toHaveBeenCalled()
            expect(removeMock).not.toHaveBeenCalled()
        })

        it('retryMessage: passes attachments through so failed-bubble retry of an attachment send keeps its files', async () => {
            // Without this, the failed-bubble retry path silently drops the
            // attachments and re-fires as a text-only send.
            const sendMock = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {})
            const api = { sendMessage: sendMock } as unknown as ApiClient

            const { getMessageWindowState } = await import('@/lib/message-window-store')
            const stateMock = vi.mocked(getMessageWindowState)
            const failedAttachmentMessage = {
                id: 'local-att-1',
                seq: null,
                localId: 'local-att-1',
                content: {
                    role: 'user' as const,
                    content: {
                        type: 'text' as const,
                        text: 'photo + text',
                        attachments: [
                            { id: 'att-1', filename: 'x.png', mimeType: 'image/png', size: 1, path: '/x.png' }
                        ]
                    }
                },
                createdAt: 1000,
                invokedAt: null,
                scheduledAt: null,
                status: 'failed' as const,
                originalText: 'photo + text',
            }
            stateMock.mockReturnValue({
                messages: [failedAttachmentMessage]
            } as unknown as ReturnType<typeof getMessageWindowState>)

            const { result } = renderHook(
                () => useSendMessage(api, 'session-A'),
                { wrapper: createWrapper() },
            )

            act(() => {
                result.current.retryMessage('local-att-1')
            })

            await waitFor(() => {
                expect(sendMock).toHaveBeenCalled()
            })
            const args = sendMock.mock.calls[0]
            expect(args[0]).toBe('session-A')
            expect(args[1]).toBe('photo + text')
            expect(args[2]).toBe('local-att-1')
            expect(args[3]).toEqual([
                { id: 'att-1', filename: 'x.png', mimeType: 'image/png', size: 1, path: '/x.png' }
            ])
        })
    })

    it('does not call onSuccess when blocked', () => {
        const onSuccess = vi.fn()
        const onBlocked = vi.fn()

        const { result } = renderHook(
            () => useSendMessage(null, 'session-A', { onSuccess, onBlocked }),
            { wrapper: createWrapper() },
        )

        act(() => {
            result.current.sendMessage('hello')
        })

        expect(onBlocked).toHaveBeenCalledWith('no-api')
        expect(onSuccess).not.toHaveBeenCalled()
    })

    it('returns the attempt id when the send is accepted', async () => {
        const api = createMockApi()
        const { result } = renderHook(
            () => useSendMessage(api, 'session-A'),
            { wrapper: createWrapper() },
        )
        let acceptedPromise: Promise<SendMessageAcceptance | false> | undefined
        act(() => {
            acceptedPromise = result.current.sendMessage('hello')
        })
        await expect(acceptedPromise!).resolves.toEqual({ attemptId: 'local-id-1' })
    })

    it('resolves false when blocked (no api) so the caller can preserve schedule state', async () => {
        const onBlocked = vi.fn()
        const { result } = renderHook(
            () => useSendMessage(null, 'session-A', { onBlocked }),
            { wrapper: createWrapper() },
        )
        let acceptedPromise: Promise<SendMessageAcceptance | false> | undefined
        act(() => {
            acceptedPromise = result.current.sendMessage('hello')
        })
        await expect(acceptedPromise!).resolves.toBe(false)
        expect(onBlocked).toHaveBeenCalledWith('no-api')
    })

    it('resolves false when blocked (no session)', async () => {
        const api = createMockApi()
        const { result } = renderHook(
            () => useSendMessage(api, null),
            { wrapper: createWrapper() },
        )
        let acceptedPromise: Promise<SendMessageAcceptance | false> | undefined
        act(() => {
            acceptedPromise = result.current.sendMessage('hello')
        })
        await expect(acceptedPromise!).resolves.toBe(false)
    })

    it('resolves false when resolveSessionId throws (inactive-session resume failure)', async () => {
        const api = createMockApi()
        const resumeError = new Error('resume failed')
        const { result } = renderHook(
            () => useSendMessage(api, 'session-A', {
                resolveSessionId: async () => { throw resumeError },
                onSessionResolved: vi.fn(),
            }),
            { wrapper: createWrapper() },
        )
        let acceptedPromise: Promise<SendMessageAcceptance | false> | undefined
        act(() => {
            acceptedPromise = result.current.sendMessage('hello')
        })
        await expect(acceptedPromise!).resolves.toBe(false)
    })

    it('returns the attempt id after async resolveSessionId succeeds and mutation starts', async () => {
        const api = createMockApi()
        const { result } = renderHook(
            () => useSendMessage(api, 'session-original', {
                resolveSessionId: async () => ({ sessionId: 'session-resolved', resumed: true }),
                onSessionResolved: vi.fn(),
            }),
            { wrapper: createWrapper() },
        )
        let acceptedPromise: Promise<SendMessageAcceptance | false> | undefined
        act(() => {
            acceptedPromise = result.current.sendMessage('hello')
        })
        await expect(acceptedPromise!).resolves.toEqual({ attemptId: 'local-id-1' })
    })

    it('awaits onSessionResolved before starting the send mutation', async () => {
        const order: string[] = []
        const gate = deferred<void>()
        const sendMessage = vi.fn(async () => {
            order.push('mutate')
        })
        const api = createMockApi(sendMessage)
        const { result } = renderHook(
            () => useSendMessage(api, 'session-original', {
                resolveSessionId: async () => ({ sessionId: 'session-resolved', resumed: true }),
                onSessionResolved: async (_id, context) => {
                    expect(context).toEqual({ text: 'hello with draft', attachments: undefined })
                    order.push('resolved')
                    await gate.promise
                    order.push('resolved-done')
                },
            }),
            { wrapper: createWrapper() },
        )

        act(() => {
            void result.current.sendMessage('hello with draft')
        })

        await waitFor(() => {
            expect(order).toEqual(['resolved'])
        })
        expect(sendMessage).not.toHaveBeenCalled()

        await act(async () => {
            gate.resolve()
        })

        await waitFor(() => {
            expect(order).toEqual(['resolved', 'resolved-done', 'mutate'])
        })
        expect(sendMessage).toHaveBeenCalled()
    })

    it('does not mutate when onSessionResolved defers for draft hydration', async () => {
        const sendMessage = vi.fn(async () => {})
        const api = createMockApi(sendMessage)
        const { result } = renderHook(
            () => useSendMessage(api, 'session-original', {
                resolveSessionId: async () => ({ sessionId: 'session-resolved', resumed: true }),
                onSessionResolved: async () => ({ deferUntilDraftHydrated: true }),
            }),
            { wrapper: createWrapper() },
        )

        let accepted: Awaited<ReturnType<typeof result.current.sendMessage>> | undefined
        await act(async () => {
            accepted = await result.current.sendMessage('hello with hidden file')
        })

        expect(accepted).toBe(false)
        expect(sendMessage).not.toHaveBeenCalled()
    })

    it('defers after a same-id resume when onSessionResolved asks to wait', async () => {
        const sendMessage = vi.fn(async () => {})
        const api = createMockApi(sendMessage)
        const onSessionResolved = vi.fn(async () => ({ deferUntilDraftHydrated: true as const }))
        const { result } = renderHook(
            () => useSendMessage(api, 'session-same', {
                resolveSessionId: async () => ({ sessionId: 'session-same', resumed: true }),
                onSessionResolved,
            }),
            { wrapper: createWrapper() },
        )

        let accepted: Awaited<ReturnType<typeof result.current.sendMessage>> | undefined
        await act(async () => {
            accepted = await result.current.sendMessage('same-id with hidden file')
        })

        expect(onSessionResolved).toHaveBeenCalledWith('session-same', {
            text: 'same-id with hidden file',
            attachments: undefined,
        })
        expect(accepted).toBe(false)
        expect(sendMessage).not.toHaveBeenCalled()
    })

    it('does not call onSessionResolved when the session was already active', async () => {
        const sendMessage = vi.fn(async () => {})
        const api = createMockApi(sendMessage)
        const onSessionResolved = vi.fn()
        const { result } = renderHook(
            () => useSendMessage(api, 'session-active', {
                resolveSessionId: async () => ({ sessionId: 'session-active', resumed: false }),
                onSessionResolved,
            }),
            { wrapper: createWrapper() },
        )

        await act(async () => {
            await result.current.sendMessage('already active')
        })

        expect(onSessionResolved).not.toHaveBeenCalled()
        expect(sendMessage).toHaveBeenCalled()
    })

    // #918: the inactive-session 409 path
    describe('inactive-session 409 (issue #918)', () => {
        it('fires onError with the ApiError so the consumer can render a session_inactive affordance', async () => {
            // Hub returns 409 with code: 'session_inactive' (guards.ts).
            // The api client throws ApiError(status=409, code='session_inactive').
            const onError = vi.fn()
            const api = createMockApi(async () => {
                throw new ApiError(
                    'HTTP 409 Conflict: {"error":"Session is inactive","code":"session_inactive"}',
                    409,
                    'session_inactive',
                    '{"error":"Session is inactive","code":"session_inactive"}'
                )
            })

            const { result } = renderHook(
                () => useSendMessage(api, 'session-A', { onError }),
                { wrapper: createWrapper() },
            )

            act(() => {
                result.current.sendMessage('hello inactive')
            })

            await waitFor(() => {
                expect(onError).toHaveBeenCalledTimes(1)
            })
            const info = onError.mock.calls[0][0] as { text: string; error: unknown; sessionId: string; mutationStarted: boolean }
            expect(info.text).toBe('hello inactive')
            expect(info.mutationStarted).toBe(true)
            expect(info.sessionId).toBe('session-A')
            expect(info.error).toBeInstanceOf(ApiError)
            const apiErr = info.error as ApiError
            expect(apiErr.status).toBe(409)
            expect(apiErr.code).toBe('session_inactive')
        })

        it('fires onError when resolveSessionId rejects (pre-mutation inactive-session failure)', async () => {
            // Pre-mutation: the route's resolveSessionId throws when
            // inactiveSessionCanResume returns false OR api.resumeSession
            // fails.  Prior to #918 this dropped the typed text into the
            // void with only a console.error; the operator saw nothing.
            // The hook must surface this through onError too.
            const onError = vi.fn()
            const api = createMockApi()
            const resumeError = new ApiError('Session is inactive', 409, 'session_inactive')

            const { result } = renderHook(
                () => useSendMessage(api, 'session-A', {
                    onError,
                    resolveSessionId: async () => { throw resumeError },
                    onSessionResolved: vi.fn(),
                }),
                { wrapper: createWrapper() },
            )

            act(() => {
                result.current.sendMessage('hello pre-mutation')
            })

            await waitFor(() => {
                expect(onError).toHaveBeenCalledTimes(1)
            })
            const info = onError.mock.calls[0][0] as { text: string; error: unknown; sessionId: string; mutationStarted: boolean }
            expect(info.text).toBe('hello pre-mutation')
            expect(info.mutationStarted).toBe(false)
            // Keyed by the ORIGINAL sessionId: pre-mutation never navigated.
            expect(info.sessionId).toBe('session-A')
            expect(info.error).toBe(resumeError)
        })

        it('5xx still uses the legacy text-restore path (#918 must not regress transient-failure UX)', async () => {
            // Acceptance criterion: a real transient 500/network failure
            // must keep the original behavior (remove optimistic row,
            // onError fires with the plain message), not adopt the
            // session_inactive affordance.
            const onError = vi.fn()
            const api = createMockApi(async () => {
                throw new ApiError(
                    'HTTP 500 Internal Server Error',
                    500,
                    undefined,
                    undefined
                )
            })

            const { removeOptimisticMessage } = await import('@/lib/message-window-store')
            const removeMock = vi.mocked(removeOptimisticMessage)

            const { result } = renderHook(
                () => useSendMessage(api, 'session-A', { onError }),
                { wrapper: createWrapper() },
            )

            act(() => {
                result.current.sendMessage('hello transient')
            })

            await waitFor(() => {
                expect(onError).toHaveBeenCalledTimes(1)
            })
            expect(removeMock).toHaveBeenCalledWith('session-A', 'local-id-1')
            const info = onError.mock.calls[0][0] as { error: unknown }
            // No session_inactive code -> consumer renders fallback
            // message, no Reopen action attached.
            expect((info.error as ApiError).code).toBeUndefined()
            expect((info.error as ApiError).status).toBe(500)
        })
    })

    it('preserves scheduledAt when retrying a failed scheduled message', async () => {
        const sendMock = vi.fn(async () => {})
        const api = createMockApi(sendMock)
        const scheduledAt = Date.now() + 5 * 60_000

        const { getMessageWindowState } = await import('@/lib/message-window-store')
        vi.mocked(getMessageWindowState).mockReturnValueOnce({
            messages: [{
                id: 'local-retry-1',
                seq: null,
                localId: 'local-retry-1',
                content: { role: 'user', content: { type: 'text', text: 'hi later' } },
                createdAt: 1_000,
                invokedAt: null,
                scheduledAt,
                status: 'failed',
                originalText: 'hi later',
            } as never],
        } as never)

        const { result } = renderHook(
            () => useSendMessage(api, 'session-A'),
            { wrapper: createWrapper() },
        )

        act(() => {
            result.current.retryMessage('local-retry-1')
        })

        await waitFor(() => {
            expect(sendMock).toHaveBeenCalled()
        })

        // api.sendMessage(sessionId, text, localId, attachments, scheduledAt, deliveryMode, { signal })
        expect(sendMock).toHaveBeenCalledWith(
            'session-A',
            'hi later',
            'local-retry-1',
            undefined,
            scheduledAt,
            'queue',
            { signal: expect.any(AbortSignal) },
        )
    })

    it('downgrades a failed steer to queue when retrying the message', async () => {
        const sendMock = vi.fn(async () => {})
        const api = createMockApi(sendMock)
        const { getMessageWindowState } = await import('@/lib/message-window-store')
        vi.mocked(getMessageWindowState).mockReturnValueOnce({
            messages: [{
                id: 'local-steer-1',
                seq: null,
                localId: 'local-steer-1',
                content: {
                    role: 'user',
                    content: { type: 'text', text: 'keep steering' },
                    meta: { deliveryMode: 'steer' },
                },
                createdAt: 1_000,
                invokedAt: null,
                scheduledAt: null,
                status: 'failed',
                originalText: 'keep steering',
            } as never],
        } as never)

        const { result } = renderHook(
            () => useSendMessage(api, 'session-A'),
            { wrapper: createWrapper() },
        )

        act(() => {
            result.current.retryMessage('local-steer-1')
        })

        await waitFor(() => {
            expect(sendMock).toHaveBeenCalledWith(
                'session-A',
                'keep steering',
                'local-steer-1',
                undefined,
                null,
                'queue',
                { signal: expect.any(AbortSignal) },
            )
        })
    })
})

describe('a live session', () => {
    beforeEach(async () => {
        vi.clearAllMocks()
        window.messages = []
        window.listeners.clear()
        // A send one test cancelled in flight must not read as cancelled in the next.
        const { resetAbortedSends } = await import('@/lib/abortedSends')
        resetAbortedSends()
        // A test above may have pinned what the window holds for the rest of the file; here the
        // window is the one this test filled.
        const { getMessageWindowState } = await import('@/lib/message-window-store')
        vi.mocked(getMessageWindowState).mockImplementation(() => ({ messages: window.messages }) as never)
    })

    /** Says to whoever is watching the window that a row changed. */
    const windowChanged = () => {
        for (const listener of [...window.listeners]) listener()
    }
    /** The agent takes a row: that is the window's own news, not this device's. */
    const takenByAgent = (localId: string) => {
        const row = window.messages.find((message) => message.localId === localId)
        if (row) row.invokedAt = 9_000
        windowChanged()
    }
    /** The hub drops a row (a cancel), and the window says so. */
    const droppedByHub = (localId: string) => {
        window.messages = window.messages.filter((message) => message.localId !== localId)
        windowChanged()
    }

    type Post = { signal: AbortSignal; abortedWhenAsked: boolean; resolve: () => void; reject: (error: unknown) => void }

    /** An api whose POSTs wait to be settled one by one, in the order they arrive. */
    function holdingApi() {
        const posts: Post[] = []
        const sendMessage = vi.fn((_sessionId: string, _text: string, _localId: string, _a: unknown, _s: unknown, _d: unknown, options?: { signal?: AbortSignal }) =>
            new Promise<void>((resolve, reject) => {
                posts.push({ signal: options!.signal!, abortedWhenAsked: options!.signal!.aborted, resolve, reject })
            }))
        // The hub's answer to what it has of the messages asked about: nothing, until a test says otherwise.
        const nothing: { queuedLocalIds: string[]; indeterminateLocalIds: string[]; invokedLocalMessages: { localId: string; invokedAt: number }[]; cancelledBeforeArrivalLocalIds?: string[] } = { queuedLocalIds: [], indeterminateLocalIds: [], invokedLocalMessages: [] }
        const getQueuedState = vi.fn(() => Promise.resolve(nothing))
        return { posts, api: { sendMessage, getQueuedState } as unknown as ApiClient, sendMessage, getQueuedState, nothing }
    }

    /** Two sends of one live session, each waiting for its POST. */
    async function sendTwo(api: ApiClient) {
        const { makeClientSideId } = await import('@/lib/messages')
        // From a clean slate: an id another test queued and never used would be handed out first.
        vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a').mockReturnValueOnce('local-b')
        const { result, unmount } = renderHook(
            () => useSendMessage(api, 'session-A', { isActive: true }),
            { wrapper: createWrapper() },
        )
        let first!: SendMessageAcceptance | false
        let second!: SendMessageAcceptance | false
        await act(async () => {
            first = await result.current.sendMessage('first')
            second = await result.current.sendMessage('second')
        })
        return { result, unmount, first, second }
    }

    it('posts one at a time, in the order typed, while every row goes up at once', async () => {
        const { posts, api } = holdingApi()
        const { appendOptimisticMessage } = await import('@/lib/message-window-store')
        const appendMock = vi.mocked(appendOptimisticMessage)
        const { first, second } = await sendTwo(api)

        expect(first).toEqual({ attemptId: 'local-a' })
        // The second message is not refused for arriving while the first is still posting.
        expect(second).toEqual({ attemptId: 'local-b' })
        expect(appendMock.mock.calls.map((call) => (call[1] as { localId: string }).localId)).toEqual(['local-a', 'local-b'])
        expect(appendMock).toHaveBeenLastCalledWith('session-A', expect.objectContaining({ localId: 'local-b', status: 'sending' }))
        expect(posts).toHaveLength(1)

        await act(async () => { posts[0]!.resolve() })
        // The first reached the hub, and nothing waits on it (the window here holds no such row).
        await waitFor(() => expect(posts).toHaveLength(2))
        const { updateMessageStatus } = await import('@/lib/message-window-store')
        expect(vi.mocked(updateMessageStatus)).toHaveBeenCalledWith('session-A', 'local-a', 'sent')

        await act(async () => { posts[1]!.resolve() })
        await waitFor(() => expect(vi.mocked(updateMessageStatus)).toHaveBeenCalledWith('session-A', 'local-b', 'sent'))
    })

    it('keeps the message typed behind another on this device until the agent has taken the first', async () => {
        const { posts, api, sendMessage } = holdingApi()
        const { result } = await sendTwo(api)
        window.messages.push({ localId: 'local-a', invokedAt: null, status: 'sent' })
        expect(posts).toHaveLength(1)

        await act(async () => { posts[0]!.resolve() })
        await act(async () => { await Promise.resolve() })
        // The first is the hub's now and still not the agent's: the second has not left, and nothing is on the wire.
        expect(posts).toHaveLength(1)
        expect(result.current.isSending).toBe(false)
        expect(window.listeners.size).toBeGreaterThan(0)

        act(() => { takenByAgent('local-a') })
        await waitFor(() => expect(posts).toHaveLength(2))
        expect(sendMessage).toHaveBeenLastCalledWith('session-A', 'second', 'local-b', undefined, undefined, 'queue', { signal: expect.any(AbortSignal) })
        // Nothing is waited on any more: only the page's own ear on the window is left.
        expect(window.listeners.size).toBe(1)
        await act(async () => { posts[1]!.resolve() })
    })

    it('does not make the message behind wait for ever: two seconds at most, then the hub holds it', async () => {
        const { posts, api } = holdingApi()
        await sendTwo(api)
        window.messages.push({ localId: 'local-a', invokedAt: null, status: 'queued' })
        await act(async () => { posts[0]!.resolve() })

        // The agent is busy and does not take the first in that time.
        await waitFor(() => expect(posts).toHaveLength(2), { timeout: SEND_ORDERING_GRACE_MS + 3_000 })
        // Nothing is waited on any more: only the page's own ear on the window is left.
        expect(window.listeners.size).toBe(1)
        await act(async () => { posts[1]!.resolve() })
    })

    it('lets the message behind go as soon as the hub drops the first, as a cancel makes it', async () => {
        const { posts, api } = holdingApi()
        await sendTwo(api)
        window.messages.push({ localId: 'local-a', invokedAt: null, status: 'queued' })
        await act(async () => { posts[0]!.resolve() })
        expect(posts).toHaveLength(1)

        act(() => { droppedByHub('local-a') })
        await waitFor(() => expect(posts).toHaveLength(2))
        await act(async () => { posts[1]!.resolve() })
    })

    it('lets the message behind go at once when the first did not reach the agent', async () => {
        const { posts, api, sendMessage } = holdingApi()
        await sendTwo(api)
        window.messages.push({ localId: 'local-a', invokedAt: null, status: 'sending' })

        await act(async () => { posts[0]!.reject(new Error('HTTP 502 Bad Gateway')) })
        await waitFor(() => expect(posts).toHaveLength(2))
        expect(sendMessage).toHaveBeenCalledTimes(2)
        await act(async () => { posts[1]!.resolve() })
    })

    it('posts a message scheduled for later as soon as the wire is free: it is not waiting its turn behind anything', async () => {
        const { posts, api, sendMessage } = holdingApi()
        const { makeClientSideId } = await import('@/lib/messages')
        vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a').mockReturnValueOnce('local-s')
        const { result, unmount } = renderHook(() => useSendMessage(api, 'session-A', { isActive: true }), { wrapper: createWrapper() })
        const later = Date.now() + 60 * 60_000
        await act(async () => {
            await result.current.sendMessage('now')
            await result.current.sendMessage('in an hour', undefined, later)
        })
        expect(posts).toHaveLength(1)
        window.messages.push({ localId: 'local-a', invokedAt: null, status: 'sent' })

        await act(async () => { posts[0]!.resolve() })
        // The first is still not the agent's, and that is none of the scheduled message's business.
        await waitFor(() => expect(posts).toHaveLength(2))
        expect(sendMessage).toHaveBeenLastCalledWith('session-A', 'in an hour', 'local-s', undefined, later, 'queue', { signal: expect.any(AbortSignal) })
        await act(async () => { posts[1]!.resolve() })
        // The only wait left is the first message's own, beside the page's own ear on the window;
        // nothing waits on the scheduled one.
        expect(window.listeners.size).toBe(2)
        unmount()
        expect(window.listeners.size).toBe(0)
    })

    it('drops a message typed behind another while it is still waiting here, and posts nothing of it later', async () => {
        const { posts, api, sendMessage } = holdingApi()
        const { result } = await sendTwo(api)
        window.messages.push({ localId: 'local-a', invokedAt: null, status: 'queued' })
        await act(async () => { posts[0]!.resolve() })
        expect(posts).toHaveLength(1)

        let stopped: 'dropped' | 'dropped-again' | 'aborted' | 'aborted-again' | false = false
        act(() => { stopped = result.current.cancelSending('local-b') })
        expect(stopped).toBe('dropped')
        act(() => { takenByAgent('local-a') })
        await act(async () => { await Promise.resolve() })
        expect(sendMessage).toHaveBeenCalledTimes(1)
    })

    it('posts what was typed behind another when the page is left, even with the agent never taking the first', async () => {
        const { posts, api, sendMessage } = holdingApi()
        const { unmount } = await sendTwo(api)
        window.messages.push({ localId: 'local-a', invokedAt: null, status: 'queued' })
        await act(async () => { posts[0]!.resolve() })
        expect(posts).toHaveLength(1)

        unmount()
        expect(window.listeners.size).toBe(0)
        await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
        await act(async () => { posts[1]?.resolve() })
    })

    describe('whether the hub\'s having the message makes it queued', () => {
        /** One send, the agent busy when it is posted; the session as the page sees it may change before the answer. */
        async function sendWhileBusy() {
            const { posts, api } = holdingApi()
            const { updateMessageStatus } = await import('@/lib/message-window-store')
            vi.mocked(updateMessageStatus).mockClear()
            const { result, rerender } = renderHook(
                ({ thinking }: { thinking: boolean }) => useSendMessage(api, 'session-A', { isActive: true, isSessionThinking: thinking }),
                { wrapper: createWrapper(), initialProps: { thinking: true } },
            )
            await act(async () => { await result.current.sendMessage('try me again') })
            return {
                rerender,
                /** The hub takes the message: the status that leaves on its row. */
                answer: async () => {
                    await act(async () => { posts[0]!.resolve() })
                    return vi.mocked(updateMessageStatus).mock.calls.at(-1)?.[2]
                },
            }
        }

        it('is queued while the turn that was running when it was posted still is', async () => {
            const send = await sendWhileBusy()
            expect(await send.answer()).toBe('queued')
        })

        it('is not queued when that turn ended while the request was out, though the session looks busy again', async () => {
            const send = await sendWhileBusy()
            // The agent finishes its turn while the request is on its way.
            send.rerender({ thinking: false })
            // The hub takes the message and starts on it at once, which makes the session look busy again.
            send.rerender({ thinking: true })
            expect(await send.answer()).toBe('sent')
        })
    })

    it('once the hub has the message, clears the draft that was stored while it was typed', async () => {
        const { posts, api } = holdingApi()
        const { saveDraft, getDraft } = await import('@/lib/composer-drafts')
        const { clearDraftsAfterSend } = await import('@/lib/clearDraftsAfterSend')
        const onSuccess = vi.fn((sentSessionId: string, sent: readonly DraftWrites[]) => clearDraftsAfterSend(sentSessionId, 'session-A', sent))
        const { result } = renderHook(
            () => useSendMessage(api, 'session-A', { isActive: true, onSuccess }),
            { wrapper: createWrapper() },
        )
        // The page was hidden while the message was typed, so it is stored as a draft.
        saveDraft('session-A', 'first')
        await act(async () => { await result.current.sendMessage('first') })
        await act(async () => { posts[0]!.resolve() })
        expect(getDraft('session-A')).toBe('')
        saveDraft('session-A', '')
    })

    it('keeps a draft stored while the request was out: a follow-up typed then, stored on leaving', async () => {
        const { posts, api } = holdingApi()
        const { saveDraft, getDraft } = await import('@/lib/composer-drafts')
        const { clearDraftsAfterSend } = await import('@/lib/clearDraftsAfterSend')
        const onSuccess = vi.fn((sentSessionId: string, sent: readonly DraftWrites[]) => clearDraftsAfterSend(sentSessionId, 'session-A', sent))
        const { result, unmount } = renderHook(
            () => useSendMessage(api, 'session-A', { isActive: true, onSuccess }),
            { wrapper: createWrapper() },
        )
        saveDraft('session-A', 'first')
        await act(async () => { await result.current.sendMessage('first') })
        // The composer is not locked: the next message is typed, and the page is left before the answer.
        saveDraft('session-A', 'the follow-up')
        unmount()
        await act(async () => { posts[0]!.resolve() })
        expect(getDraft('session-A')).toBe('the follow-up')
        saveDraft('session-A', '')
    })

    describe('what a failed request means', () => {
        const inactive = () => new ApiError(
            'HTTP 409 Conflict: {"error":"Session is inactive","code":"session_inactive"}',
            409,
            'session_inactive',
            '{"error":"Session is inactive","code":"session_inactive"}',
        )

        it('is no failure once the hub has echoed the row: the message is the hub\'s', async () => {
            const { posts, api } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            const { updateMessageStatus } = await import('@/lib/message-window-store')
            const { getSendFailure } = await import('@/lib/sendFailures')
            vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a')
            const { result } = renderHook(
                () => useSendMessage(api, 'session-A', { isActive: true }),
                { wrapper: createWrapper() },
            )
            await act(async () => { await result.current.sendMessage('did you get it') })
            // The hub's echo of the row reaches the page; then the answer is lost on its way back.
            window.messages = [{ localId: 'local-a', id: 'server-1', createdAt: 1_000, invokedAt: null, status: 'sent' }]
            vi.mocked(updateMessageStatus).mockClear()
            await act(async () => { posts[0]!.reject(new Error('Failed to fetch')) })
            expect(vi.mocked(updateMessageStatus)).toHaveBeenLastCalledWith('session-A', 'local-a', 'sent')
            expect(vi.mocked(updateMessageStatus)).not.toHaveBeenCalledWith('session-A', 'local-a', 'failed')
            expect(getSendFailure('session-A', 'local-a')).toBeNull()
            expect(listSends('session-A')).toEqual([])
        })

        it('nor once the agent has already taken it: the row is left as it is', async () => {
            const { posts, api } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            const { updateMessageStatus } = await import('@/lib/message-window-store')
            vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a')
            const { result } = renderHook(
                () => useSendMessage(api, 'session-A', { isActive: true }),
                { wrapper: createWrapper() },
            )
            await act(async () => { await result.current.sendMessage('taken already') })
            window.messages = [{ localId: 'local-a', id: 'server-1', createdAt: 1_000, invokedAt: 9_000, status: 'sent' }]
            vi.mocked(updateMessageStatus).mockClear()
            await act(async () => { posts[0]!.reject(new Error('Failed to fetch')) })
            expect(vi.mocked(updateMessageStatus)).not.toHaveBeenCalled()
            expect(listSends('session-A')).toEqual([])
        })

        it('a send typed behind another, rejected because the session ended after the page was left, stays as a failed row', async () => {
            const { posts, api, sendMessage } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            const { updateMessageStatus } = await import('@/lib/message-window-store')
            const { getSendFailure } = await import('@/lib/sendFailures')
            vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a').mockReturnValueOnce('local-b')
            const onError = vi.fn()
            const { result, unmount } = renderHook(
                () => useSendMessage(api, 'session-A', { isActive: true, onError }),
                { wrapper: createWrapper() },
            )
            await act(async () => {
                await result.current.sendMessage('first')
                await result.current.sendMessage('typed behind it')
            })
            unmount()
            // The first is answered; the second goes out from a page that is no longer there, into a session that has ended.
            await act(async () => { posts[0]!.resolve() })
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
            vi.mocked(updateMessageStatus).mockClear()
            await act(async () => { posts[1]!.reject(inactive()) })
            // There is no composer to hand the text back to: the row is what the user has.
            expect(vi.mocked(updateMessageStatus)).toHaveBeenLastCalledWith('session-A', 'local-b', 'failed')
            expect(onError).not.toHaveBeenCalled()
            expect(listSends('session-A')[0]).toMatchObject({ failed: expect.stringContaining('Session is inactive'), input: expect.objectContaining({ localId: 'local-b' }) })
            expect(getSendFailure('session-A', 'local-b')).toContain('Session is inactive')
        })

        it('the same rejection with the page still there hands the text to the composer, as before', async () => {
            const { posts, api } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            const { updateMessageStatus } = await import('@/lib/message-window-store')
            vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a')
            const onError = vi.fn()
            const { result } = renderHook(
                () => useSendMessage(api, 'session-A', { isActive: true, onError }),
                { wrapper: createWrapper() },
            )
            await act(async () => { await result.current.sendMessage('let me in') })
            vi.mocked(updateMessageStatus).mockClear()
            await act(async () => { posts[0]!.reject(inactive()) })
            expect(onError).toHaveBeenCalledWith(expect.objectContaining({ mutationStarted: true, localId: 'local-a' }))
            expect(vi.mocked(updateMessageStatus)).not.toHaveBeenCalledWith('session-A', 'local-a', 'failed')
        })

        it('and keeps it in the outbox, as a failed one, until the composer holds it: a page mounted before that brings it back as its failed row', async () => {
            const { posts, api } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            const { resetSendFailures, getSendFailure } = await import('@/lib/sendFailures')
            vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a')
            const first = renderHook(
                () => useSendMessage(api, 'session-A', { isActive: true }),
                { wrapper: createWrapper() },
            )
            await act(async () => { await first.result.current.sendMessage('let me in') })
            await act(async () => { posts[0]!.reject(inactive()) })
            // Handed to the composer, which does not have it yet: still carried, as a failed one.
            expect(listSends('session-A')[0]).toMatchObject({ failed: expect.stringContaining('Session is inactive'), input: expect.objectContaining({ localId: 'local-a' }) })
            // The page goes, and another comes for the session before the composer has it: a failed row, not a lost message.
            resetSendFailures()
            first.unmount()
            const second = renderHook(
                () => useSendMessage(api, 'session-A', { isActive: true }),
                { wrapper: createWrapper() },
            )
            await waitFor(() => expect(getSendFailure('session-A', 'local-a')).toContain('Session is inactive'))
            // Once the composer has it, the outbox lets go.
            act(() => { second.result.current.restoredHandedSend('local-a') })
            expect(listSends('session-A')).toEqual([])
            second.unmount()
        })
    })

    describe('the gate while a cancel is out', () => {
        it('does not take the front row as gone while its cancel is still waiting for the hub', async () => {
            const { posts, api, sendMessage } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            const { beginQueuedOperation, endQueuedOperation } = await import('@/lib/queued-edit-recovery')
            vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a').mockReturnValueOnce('local-b')
            const { result } = renderHook(
                () => useSendMessage(api, 'session-A', { isActive: true }),
                { wrapper: createWrapper() },
            )
            await act(async () => {
                await result.current.sendMessage('first')
                await result.current.sendMessage('second')
            })
            window.messages.push({ localId: 'local-a', invokedAt: null, status: 'sent' })
            await act(async () => { posts[0]!.resolve() })
            expect(sendMessage).toHaveBeenCalledTimes(1)
            // The user cancels the first: its row goes at once, before the hub has answered.
            const token = beginQueuedOperation('session-A')!
            act(() => {
                window.messages = window.messages.filter((message) => message.localId !== 'local-a')
                windowChanged()
            })
            await act(async () => { await Promise.resolve() })
            expect(sendMessage).toHaveBeenCalledTimes(1)
            // The hub refused: the row is back, and the second still waits for its turn.
            act(() => {
                window.messages.push({ localId: 'local-a', invokedAt: null, status: 'sent' })
                endQueuedOperation('session-A', token)
            })
            await act(async () => { await Promise.resolve() })
            expect(sendMessage).toHaveBeenCalledTimes(1)
            act(() => { takenByAgent('local-a') })
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
            expect(sendMessage).toHaveBeenLastCalledWith('session-A', 'second', 'local-b', undefined, undefined, 'queue', { signal: expect.any(AbortSignal) })
            await act(async () => { posts[1]!.resolve() })
        })
    })

    describe('a send that resumes an inactive session under another id', () => {
        it('is ordered with the resumed session\'s sends, and can be stopped from its page', async () => {
            const { posts, api, sendMessage } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a').mockReturnValueOnce('local-b')
            const source = renderHook(
                () => useSendMessage(api, 'session-old', {
                    resolveSessionId: async () => ({ sessionId: 'session-new', resumed: true }),
                    onSessionResolved: vi.fn(),
                }),
                { wrapper: createWrapper() },
            )
            await act(async () => { await source.result.current.sendMessage('into the resumed session') })
            expect(sendMessage).toHaveBeenCalledTimes(1)
            // The resumed session's page is opened while that request is still out, and a second message is typed there.
            const { result } = renderHook(
                () => useSendMessage(api, 'session-new', { isActive: true }),
                { wrapper: createWrapper() },
            )
            await act(async () => { await result.current.sendMessage('from the new page') })
            expect(sendMessage).toHaveBeenCalledTimes(1)
            expect(result.current.isSending).toBe(true)
            // Cancelled from there: the first request is the pipeline's to stop, and the request itself is aborted.
            let stopped: 'dropped' | 'dropped-again' | 'aborted' | 'aborted-again' | false = false
            act(() => { stopped = result.current.cancelSending('local-a') })
            expect(stopped).toBe('aborted')
            expect(posts[0]!.signal.aborted).toBe(true)
            await act(async () => { posts[0]!.reject(new Error('aborted')) })
            // The first is out of the way, as far as its pipeline is concerned: the follow-up leaves.
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
            expect(vi.mocked(sendMessage).mock.calls.at(-1)?.slice(0, 3)).toEqual(['session-new', 'from the new page', 'local-b'])
            await act(async () => { posts[1]!.resolve() })
        })

        it('is settled on that pipeline too, so the follow-up leaves once it is answered', async () => {
            const { posts, api, sendMessage } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a').mockReturnValueOnce('local-b')
            const onSuccess = vi.fn()
            const source = renderHook(
                () => useSendMessage(api, 'session-old', {
                    onSuccess,
                    resolveSessionId: async () => ({ sessionId: 'session-new', resumed: true }),
                    onSessionResolved: vi.fn(),
                }),
                { wrapper: createWrapper() },
            )
            await act(async () => { await source.result.current.sendMessage('into the resumed session') })
            const { result } = renderHook(
                () => useSendMessage(api, 'session-new', { isActive: true }),
                { wrapper: createWrapper() },
            )
            await act(async () => { await result.current.sendMessage('from the new page') })
            expect(sendMessage).toHaveBeenCalledTimes(1)
            // The agent is free to take the first at once.
            window.messages = [{ localId: 'local-a', id: 'server-1', createdAt: 1_000, invokedAt: 9_000, status: 'sent' }]
            await act(async () => { posts[0]!.resolve() })
            expect(onSuccess).toHaveBeenCalledWith('session-new', expect.any(Array))
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
            expect(vi.mocked(sendMessage).mock.calls.at(-1)?.slice(0, 3)).toEqual(['session-new', 'from the new page', 'local-b'])
            expect(result.current.isSending).toBe(true)
            await act(async () => { posts[1]!.resolve() })
            expect(result.current.isSending).toBe(false)
        })
    })

    describe('a refusal while other sends are still behind it', () => {
        const inactive = () => new ApiError(
            'HTTP 409 Conflict: {"error":"Session is inactive","code":"session_inactive"}',
            409,
            'session_inactive',
            '{"error":"Session is inactive","code":"session_inactive"}',
        )

        it('keeps the earlier ones as failed rows and hands only the last to the composer', async () => {
            const { posts, api, sendMessage } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            const { updateMessageStatus } = await import('@/lib/message-window-store')
            const { getSendFailure } = await import('@/lib/sendFailures')
            vi.mocked(makeClientSideId).mockReset()
                .mockReturnValueOnce('local-a').mockReturnValueOnce('local-b').mockReturnValueOnce('local-c')
            const onError = vi.fn()
            const { result } = renderHook(
                () => useSendMessage(api, 'session-A', { isActive: true, onError }),
                { wrapper: createWrapper() },
            )
            await act(async () => {
                await result.current.sendMessage('first')
                await result.current.sendMessage('second')
                await result.current.sendMessage('third')
            })
            // The agent takes the first at once.
            window.messages.push({ localId: 'local-a', id: 'server-a', createdAt: 1_000, invokedAt: 9_000, status: 'sent' })
            await act(async () => { posts[0]!.resolve() })
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
            // The session has ended. The second is refused while the third is still behind it.
            vi.mocked(updateMessageStatus).mockClear()
            await act(async () => { posts[1]!.reject(inactive()) })
            expect(vi.mocked(updateMessageStatus)).toHaveBeenCalledWith('session-A', 'local-b', 'failed')
            expect(getSendFailure('session-A', 'local-b')).toContain('Session is inactive')
            expect(onError).not.toHaveBeenCalled()
            // The third, the last, is refused in its turn: that one goes to the composer.
            await waitFor(() => expect(posts).toHaveLength(3))
            await act(async () => { posts[2]!.reject(inactive()) })
            expect(onError).toHaveBeenCalledTimes(1)
            expect(onError).toHaveBeenCalledWith(expect.objectContaining({ text: 'third', localId: 'local-c' }))
            expect(vi.mocked(updateMessageStatus)).not.toHaveBeenCalledWith('session-A', 'local-c', 'failed')
        })

        it('keeps as a failed row a retry refused on a session that is not live: no page may be left to take its text', async () => {
            // A failed row on a session that is not live is retried, and the page is left before the hub refuses.
            const { posts, api } = holdingApi()
            const { updateMessageStatus } = await import('@/lib/message-window-store')
            const { markSendFailed, rememberSend } = await import('@/lib/sendOutbox')
            rememberSend({ sessionId: 'session-A', text: 'try me', localId: 'local-a', createdAt: 1_000, deliveryMode: 'queue', live: false, draftWrites: [] })
            markSendFailed('session-A', 'local-a', 'Failed to fetch')
            window.messages = [{ localId: 'local-a', id: 'local-a', createdAt: 1_000, invokedAt: null, status: 'failed', originalText: 'try me' }]
            const first = renderHook(() => useSendMessage(api, 'session-A', { onError: vi.fn() }), { wrapper: createWrapper() })
            act(() => { first.result.current.retryMessage('local-a') })
            await waitFor(() => expect(posts).toHaveLength(1))
            first.unmount()
            vi.mocked(updateMessageStatus).mockClear()
            await act(async () => { posts[0]!.reject(inactive()) })
            expect(vi.mocked(updateMessageStatus)).toHaveBeenCalledWith('session-A', 'local-a', 'failed')
            expect(listSends('session-A')[0]?.failed).toContain('Session is inactive')
        })

        it('keeps as a failed row a send to a session that is not live when its page was left before the request failed', async () => {
            const { posts, api } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            const { updateMessageStatus } = await import('@/lib/message-window-store')
            vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a')
            const first = renderHook(() => useSendMessage(api, 'session-A', { onError: vi.fn() }), { wrapper: createWrapper() })
            await act(async () => { await first.result.current.sendMessage('and leave') })
            window.messages = [{ localId: 'local-a', id: 'local-a', createdAt: 1_000, invokedAt: null, status: 'sending' }]
            first.unmount()
            vi.mocked(updateMessageStatus).mockClear()
            await act(async () => { posts[0]!.reject(new Error('Failed to fetch')) })
            expect(vi.mocked(updateMessageStatus)).toHaveBeenCalledWith('session-A', 'local-a', 'failed')
            expect(listSends('session-A')[0]?.failed).toContain('Failed to fetch')
        })

        it('keeps as failed rows the ones sent again after a reload: there may be no composer to go back to yet', async () => {
            // The page is reloaded with a send still to go, and the session has ended meanwhile.
            const { posts, api } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            const { updateMessageStatus } = await import('@/lib/message-window-store')
            const { getSendFailure } = await import('@/lib/sendFailures')
            const { rememberSend } = await import('@/lib/sendOutbox')
            vi.mocked(makeClientSideId).mockReset()
            vi.mocked(updateMessageStatus).mockClear()
            rememberSend({ sessionId: 'session-A', text: 'typed before the reload', localId: 'local-a', createdAt: 1_000, deliveryMode: 'queue', live: true, draftWrites: [] })
            const onError = vi.fn()
            const { result } = renderHook(
                () => useSendMessage(api, 'session-A', { isActive: true, onError }),
                { wrapper: createWrapper() },
            )
            // It goes out again as the page mounts, before there is a composer.
            await waitFor(() => expect(posts).toHaveLength(1))
            await act(async () => { posts[0]!.reject(inactive()) })
            // Nothing is handed to a composer: the row is failed and kept, to be retried once the session is reopened.
            expect(onError).not.toHaveBeenCalled()
            expect(vi.mocked(updateMessageStatus)).toHaveBeenCalledWith('session-A', 'local-a', 'failed')
            expect(getSendFailure('session-A', 'local-a')).toContain('Session is inactive')
            expect(listSends('session-A')[0]?.failed).toContain('Session is inactive')
            await act(async () => { result.current.sendMessage('typed after') })
            expect(posts[1]).toBeDefined()
        })
    })

    describe('who is told of a rejected send', () => {
        const inactive = () => new ApiError(
            'HTTP 409 Conflict: {"error":"Session is inactive","code":"session_inactive"}',
            409,
            'session_inactive',
            '{"error":"Session is inactive","code":"session_inactive"}',
        )

        it('the page that is there when it is rejected, not the one that sent it', async () => {
            const { posts, api, sendMessage } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a').mockReturnValueOnce('local-b')
            const toldByTheFirst = vi.fn()
            const first = renderHook(
                () => useSendMessage(api, 'session-A', { isActive: true, onError: toldByTheFirst }),
                { wrapper: createWrapper() },
            )
            await act(async () => {
                await first.result.current.sendMessage('first')
                await first.result.current.sendMessage('typed behind it')
            })
            first.unmount()
            // The chat is left and opened again before the first is answered.
            const toldByTheSecond = vi.fn()
            const second = renderHook(
                () => useSendMessage(api, 'session-A', { isActive: true, onError: toldByTheSecond }),
                { wrapper: createWrapper() },
            )
            await act(async () => { posts[0]!.resolve() })
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
            await act(async () => { posts[1]!.reject(inactive()) })
            expect(toldByTheSecond).toHaveBeenCalledWith(expect.objectContaining({ text: 'typed behind it', mutationStarted: true, localId: 'local-b' }))
            expect(toldByTheFirst).not.toHaveBeenCalled()
            // And it is that page's composer that can keep it as a failed row.
            let kept = false
            act(() => { kept = second.result.current.keepFailedSend('local-b') })
            expect(kept).toBe(true)
        })
    })

    describe('what a retry leaves alone', () => {
        it('clears no stored draft on success: what is stored then is not the message', async () => {
            const { posts, api } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            const { saveDraft, getDraft } = await import('@/lib/composer-drafts')
            const { clearDraftsAfterSend } = await import('@/lib/clearDraftsAfterSend')
            const onSuccess = vi.fn((sentSessionId: string, sent: readonly DraftWrites[]) => clearDraftsAfterSend(sentSessionId, 'session-A', sent))
            vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a')
            const { result } = renderHook(
                () => useSendMessage(api, 'session-A', { isActive: true, onSuccess }),
                { wrapper: createWrapper() },
            )
            await act(async () => { result.current.sendMessage('try me again') })
            // The row the failure leaves: this device's own, with what the user typed.
            window.messages = [{ localId: 'local-a', id: 'local-a', createdAt: 1_000, invokedAt: null, status: 'failed', originalText: 'try me again' }]
            await act(async () => { posts[0]!.reject(new Error('Failed to fetch')) })
            // The user has moved on to the next message, and it was stored as a draft.
            saveDraft('session-A', 'what comes next')
            await act(async () => { result.current.retryMessage('local-a') })
            await act(async () => { posts[1]!.resolve() })
            expect(onSuccess).toHaveBeenCalledTimes(1)
            expect(getDraft('session-A')).toBe('what comes next')
            saveDraft('session-A', '')
        })
    })

    describe('across a reload', () => {
        /** The page as a reload leaves it: nothing of the hook in memory, and no rows. */
        const reload = () => {
            resetSendPipelines()
            window.messages = []
            window.listeners.clear()
        }
        const mount = (api: ApiClient) => renderHook(
            () => useSendMessage(api, 'session-A', { isActive: true }),
            { wrapper: createWrapper() },
        )

        it('a message typed behind a slow send is not lost: both go out again, in order, under their own ids', async () => {
            const { posts, api, sendMessage } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a').mockReturnValueOnce('local-b')
            const first = mount(api)
            await act(async () => {
                await first.result.current.sendMessage('first')
                await first.result.current.sendMessage('second')
            })
            first.unmount()
            // The first was on its way and the second had not left: the page was their only copy.
            expect(listSends('session-A').map((send) => send.input.localId)).toEqual(['local-a', 'local-b'])

            reload()
            mount(api)
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
            expect(sendMessage.mock.calls.map((call) => [call[1], call[2]])).toEqual([['first', 'local-a'], ['first', 'local-a']])
            // The second waits for the wire behind the first, as it did before.
            expect(posts).toHaveLength(2)
            await act(async () => { posts[1]!.resolve() })
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(3))
            expect(sendMessage).toHaveBeenLastCalledWith('session-A', 'second', 'local-b', undefined, undefined, 'queue', { signal: expect.any(AbortSignal) })
            await act(async () => { posts[2]!.resolve() })
            // The hub has them: they are no longer this device's to carry.
            expect(listSends('session-A')).toEqual([])
        })

        it('a send that failed comes back as its failed row, with its reason', async () => {
            const { posts, api } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            const { appendOptimisticMessage } = await import('@/lib/message-window-store')
            const { getSendFailure } = await import('@/lib/sendFailures')
            vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a')
            const first = mount(api)
            await act(async () => { await first.result.current.sendMessage('try me again') })
            await act(async () => { posts[0]!.reject(new Error('HTTP 502 Bad Gateway')) })
            expect(listSends('session-A')[0]?.failed).toContain('502')

            reload()
            vi.mocked(appendOptimisticMessage).mockClear()
            mount(api)
            expect(appendOptimisticMessage).toHaveBeenCalledWith('session-A', expect.objectContaining({
                localId: 'local-a', status: 'failed', originalText: 'try me again', invokedAt: null,
            }))
            expect(getSendFailure('session-A', 'local-a')).toContain('502')
            // Nothing is posted again on its own: the user decides whether to retry.
            expect(posts).toHaveLength(1)
        })

        it('a failed send whose row the window kept across the reload, as queued, comes back as its failed row, and is not forgotten', async () => {
            const { posts, api } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            const { updateMessageStatus } = await import('@/lib/message-window-store')
            const { getSendFailure } = await import('@/lib/sendFailures')
            vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a')
            const first = mount(api)
            await act(async () => { await first.result.current.sendMessage('try me again') })
            await act(async () => { posts[0]!.reject(new Error('HTTP 502 Bad Gateway')) })
            first.unmount()
            // The window restores a row of this device's as queued, whatever it was.
            resetSendPipelines()
            window.messages = [{ localId: 'local-a', id: 'local-a', createdAt: 1_000, invokedAt: null, status: 'queued' }]
            vi.mocked(updateMessageStatus).mockClear()
            mount(api)
            expect(updateMessageStatus).toHaveBeenCalledWith('session-A', 'local-a', 'failed')
            expect(getSendFailure('session-A', 'local-a')).toContain('502')
            // Still this device's to carry: the hub never had it.
            expect(listSends('session-A')[0]?.failed).toContain('502')
        })

        it('a send on its way whose row the window kept across the reload, as queued, is asked of the hub first, then goes out again, and is on its way to the eye', async () => {
            const { posts, api, sendMessage, getQueuedState } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            const { updateMessageStatus } = await import('@/lib/message-window-store')
            vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a')
            const first = mount(api)
            await act(async () => { await first.result.current.sendMessage('still going') })
            first.unmount()
            resetSendPipelines()
            window.messages = [{ localId: 'local-a', id: 'local-a', createdAt: 1_000, invokedAt: null, status: 'queued' }]
            vi.mocked(updateMessageStatus).mockClear()
            mount(api)
            // Its request had left the page before: what became of it is asked of the hub before it goes again.
            expect(sendMessage).toHaveBeenCalledTimes(1)
            await waitFor(() => expect(getQueuedState).toHaveBeenCalledWith('session-A', ['local-a']))
            // The hub has nothing of it: it never arrived, and it goes out again.
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
            expect(updateMessageStatus).toHaveBeenCalledWith('session-A', 'local-a', 'sending')
            await act(async () => { posts[1]!.resolve() })
        })

        it('and is not sent again when the hub has it: it is the hub\'s, and this page carries it no more', async () => {
            const { posts, api, sendMessage, getQueuedState, nothing } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            const { updateMessageStatus } = await import('@/lib/message-window-store')
            vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a')
            const first = mount(api)
            await act(async () => { await first.result.current.sendMessage('arrived after all') })
            first.unmount()
            resetSendPipelines()
            // The window restored this device's own row as queued; the hub has its own row of the message.
            window.messages = [{ localId: 'local-a', id: 'local-a', createdAt: 1_000, invokedAt: null, status: 'queued' }]
            getQueuedState.mockResolvedValue({ ...nothing, queuedLocalIds: ['local-a'] })
            vi.mocked(updateMessageStatus).mockClear()
            mount(api)
            await waitFor(() => expect(listSends('session-A')).toEqual([]))
            await act(async () => { await Promise.resolve() })
            expect(sendMessage).toHaveBeenCalledTimes(1)
            // Not left in the thread as a second copy of the hub's row.
            expect(updateMessageStatus).not.toHaveBeenCalledWith('session-A', 'local-a', 'sending')
        })

        it('nor when the ledger says it was cancelled in flight: by another tab of this browser, or by the page before the reload', async () => {
            const { posts, api, sendMessage } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            const { markSendAborted, resetAbortedSends } = await import('@/lib/abortedSends')
            const { updateMessageStatus } = await import('@/lib/message-window-store')
            vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a')
            const first = mount(api)
            await act(async () => { await first.result.current.sendMessage('never mind') })
            first.unmount()
            resetSendPipelines()
            window.messages = [{ localId: 'local-a', id: 'local-a', createdAt: 1_000, invokedAt: null, status: 'queued' }]
            vi.mocked(updateMessageStatus).mockClear()
            markSendAborted('session-A', 'local-a')
            try {
                mount(api)
                await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })
                expect(sendMessage).toHaveBeenCalledTimes(1)
                expect(listSends('session-A')).toEqual([])
                expect(updateMessageStatus).not.toHaveBeenCalledWith('session-A', 'local-a', 'sending')
            } finally {
                resetAbortedSends()
            }
        })

        it('nor when it has been too long for a cancel of it to be remembered: it comes back as a failed row, to be retried by hand', async () => {
            const { posts, api, sendMessage } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            const { updateMessageStatus } = await import('@/lib/message-window-store')
            vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a')
            const first = mount(api)
            await act(async () => { await first.result.current.sendMessage('from another day') })
            first.unmount()
            resetSendPipelines()
            window.messages = [{ localId: 'local-a', id: 'local-a', createdAt: 1_000, invokedAt: null, status: 'queued' }]
            vi.mocked(updateMessageStatus).mockClear()
            vi.setSystemTime(Date.now() + SEND_REPLAY_MAX_AGE_MS + 1)
            try {
                mount(api)
                await waitFor(() => expect(updateMessageStatus).toHaveBeenCalledWith('session-A', 'local-a', 'failed'))
                await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })
                expect(sendMessage).toHaveBeenCalledTimes(1)
                expect(listSends('session-A')[0]).toMatchObject({ input: expect.objectContaining({ localId: 'local-a' }) })
                expect(listSends('session-A')[0]?.failed).not.toBeNull()
            } finally {
                vi.useRealTimers()
            }
        })

        it('a failed row is brought back only when the window has lost it', async () => {
            const { posts, api } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            const { appendOptimisticMessage } = await import('@/lib/message-window-store')
            vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a')
            const first = mount(api)
            await act(async () => { await first.result.current.sendMessage('try me again') })
            await act(async () => { posts[0]!.reject(new Error('HTTP 502 Bad Gateway')) })
            first.unmount()
            // The page is left and opened again with its rows still there.
            resetSendPipelines()
            window.messages = [{ localId: 'local-a', invokedAt: null, status: 'failed' }]
            vi.mocked(appendOptimisticMessage).mockClear()
            mount(api)
            expect(appendOptimisticMessage).not.toHaveBeenCalled()
        })
    })

    describe('when the browser takes the page away with a send on the wire', () => {
        /** The page as a reload leaves it: nothing of the hook in memory, and no rows. */
        const reload = () => {
            resetSendPipelines()
            window.messages = []
            window.listeners.clear()
        }
        const mount = (api: ApiClient) => renderHook(
            () => useSendMessage(api, 'session-A', { isActive: true }),
            { wrapper: createWrapper() },
        )
        /** The browser tells the page it is going out of it. */
        const pageGoesOut = () => {
            act(() => { globalThis.window.dispatchEvent(new Event('pagehide')) })
        }
        /** The browser brings the page back as it kept it. */
        const pageComesBack = () => {
            act(() => { globalThis.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })) })
        }
        const freshIds = async (...ids: string[]) => {
            const { makeClientSideId } = await import('@/lib/messages')
            vi.mocked(makeClientSideId).mockReset()
            for (const id of ids) vi.mocked(makeClientSideId).mockReturnValueOnce(id)
        }
        /** The page before, with a send of its own on the wire. */
        async function sendOneFrom(api: ApiClient, text: string) {
            await freshIds('local-a')
            const page = mount(api)
            await act(async () => { await page.result.current.sendMessage(text) })
            return page
        }
        /** The page before, with its first send on the wire and its second typed behind it. */
        async function sendTwoFrom(api: ApiClient) {
            await freshIds('local-a', 'local-b')
            const page = mount(api)
            await act(async () => {
                await page.result.current.sendMessage('first')
                await page.result.current.sendMessage('second')
            })
            return page
        }
        /** The page goes out, and the request it had on the wire dies with it. */
        const goesOutWithTheWire = async (posts: { reject: (error: unknown) => void }[]) => {
            pageGoesOut()
            await act(async () => { posts[0]!.reject(new TypeError('Failed to fetch')) })
            await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
        }

        it('the request dying with the page is not a failed send: the page that comes after asks the hub, and sends it again', async () => {
            const { posts, api, sendMessage, getQueuedState } = holdingApi()
            const { updateMessageStatus } = await import('@/lib/message-window-store')
            const page = await sendOneFrom(api, 'still going')
            vi.mocked(updateMessageStatus).mockClear()
            await goesOutWithTheWire(posts)
            // What became of the request is not this page's to know: not "not sent", and not the hub's either.
            expect(updateMessageStatus).not.toHaveBeenCalledWith('session-A', 'local-a', 'failed')
            expect(listSends('session-A')[0]).toMatchObject({ failed: null })
            expect(listSends('session-A')[0]?.attemptedAt).toEqual(expect.any(Number))
            page.unmount()

            reload()
            mount(api)
            await waitFor(() => expect(getQueuedState).toHaveBeenCalledWith('session-A', ['local-a']))
            // The hub has nothing of it: it goes out again, under its own id.
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
            expect(sendMessage).toHaveBeenLastCalledWith('session-A', 'still going', 'local-a', undefined, undefined, 'queue', { signal: expect.any(AbortSignal) })
        })

        it('nothing more is posted by a page on its way out: what was typed behind goes out again with the page that comes after, in order and behind it', async () => {
            const { posts, api, sendMessage } = holdingApi()
            await sendTwoFrom(api)
            await goesOutWithTheWire(posts)
            expect(posts).toHaveLength(1)
            expect(listSends('session-A').map((send) => send.input.localId)).toEqual(['local-a', 'local-b'])

            // A page going out is not unmounted: nothing is drained from it. The page that comes after...
            reload()
            mount(api)
            // ...asks the hub about the first, and sends it again; the second waits for the wire behind it, as before.
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
            expect(sendMessage.mock.calls[1]!.slice(1, 3)).toEqual(['first', 'local-a'])
            expect(posts).toHaveLength(2)
            await act(async () => { posts[1]!.resolve() })
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(3))
            expect(sendMessage.mock.calls[2]!.slice(1, 3)).toEqual(['second', 'local-b'])
        })

        it('a failure is one all the same while the page stays, and so is a bad answer the hub gave before the page went out', async () => {
            // The line drops while the page is there to see it.
            const dropped = holdingApi()
            const first = await sendOneFrom(dropped.api, 'lost on the line')
            await act(async () => { dropped.posts[0]!.reject(new TypeError('Failed to fetch')) })
            expect(listSends('session-A')[0]?.failed).not.toBeNull()
            first.unmount()
            resetSendOutbox()

            // The page is going out, but this request was answered — badly — and not stopped by the browser.
            const answered = holdingApi()
            const second = await sendOneFrom(answered.api, 'refused')
            pageGoesOut()
            await act(async () => { answered.posts[0]!.reject(new ApiError('HTTP 502 Bad Gateway', 502)) })
            expect(listSends('session-A')[0]?.failed).not.toBeNull()
            second.unmount()
        })

        it('brought back as the browser kept it, the page deals with what it was left with as a page mounted afresh would — and a line that drops after that is a failed send again', async () => {
            const { posts, api, sendMessage, getQueuedState } = holdingApi()
            await sendTwoFrom(api)
            await goesOutWithTheWire(posts)
            expect(posts).toHaveLength(1)
            pageComesBack()
            // Asked of the hub first, then it goes out again; the second waits for the wire behind it.
            await waitFor(() => expect(getQueuedState).toHaveBeenCalledWith('session-A', ['local-a']))
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
            expect(sendMessage.mock.calls[1]!.slice(1, 3)).toEqual(['first', 'local-a'])
            await act(async () => { posts[1]!.resolve() })
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(3))
            expect(sendMessage.mock.calls[2]!.slice(1, 3)).toEqual(['second', 'local-b'])
            // A `pageshow` that is not a coming back changes nothing.
            act(() => { globalThis.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false })) })
            // The page is back, as far as it knows: what fails now has failed.
            await act(async () => { posts[2]!.reject(new TypeError('Failed to fetch')) })
            expect(listSends('session-A').find((send) => send.input.localId === 'local-b')?.failed).not.toBeNull()
        })
    })

    describe('what a page that comes after a reload does with what it finds', () => {
        /** The page as a reload leaves it: nothing of the hook in memory, and no rows. */
        const reload = () => {
            resetSendPipelines()
            window.messages = []
            window.listeners.clear()
        }
        const mount = (api: ApiClient) => renderHook(
            () => useSendMessage(api, 'session-A', { isActive: true }),
            { wrapper: createWrapper() },
        )
        const freshIds = async (...ids: string[]) => {
            const { makeClientSideId } = await import('@/lib/messages')
            vi.mocked(makeClientSideId).mockReset()
            for (const id of ids) vi.mocked(makeClientSideId).mockReturnValueOnce(id)
            // What a send stopped for an edit is kept under.
            vi.mocked(makeClientSideId).mockReturnValue('local-kept')
        }
        /** The page before, with a send of its own on the wire. */
        async function sendOneFrom(api: ApiClient, text: string) {
            await freshIds('local-a')
            const page = mount(api)
            await act(async () => { await page.result.current.sendMessage(text) })
            return page
        }
        /** The window after a reload: the device's own copy of the send, brought back as queued. */
        const ownRowKept = () => { window.messages = [{ localId: 'local-a', id: 'local-a', createdAt: 1_000, invokedAt: null, status: 'queued' }] }

        it('a row of the hub\'s that the window already holds is left there when the hub says it has the message — with its cancel, as any queued row', async () => {
            const { posts, api, sendMessage, getQueuedState, nothing } = holdingApi()
            await sendOneFrom(api, 'arrived after all')
            reload()
            // The latest page, or a push, brought the hub's own row of the message before the hub was asked.
            window.messages = [{ localId: 'local-a', id: 'server-a', createdAt: 1_000, invokedAt: null, status: 'queued' }]
            getQueuedState.mockResolvedValue({ ...nothing, queuedLocalIds: ['local-a'] })
            const { removeOptimisticMessage } = await import('@/lib/message-window-store')
            vi.mocked(removeOptimisticMessage).mockClear()
            mount(api)
            await waitFor(() => expect(listSends('session-A')).toEqual([]))
            expect(removeOptimisticMessage).not.toHaveBeenCalled()
            expect(sendMessage).toHaveBeenCalledTimes(1)
        })

        it('the device\'s own copy does go, once the hub says the message was cancelled before it arrived', async () => {
            const { posts, api, sendMessage, getQueuedState, nothing } = holdingApi()
            await sendOneFrom(api, 'never mind')
            reload()
            ownRowKept()
            getQueuedState.mockResolvedValue({ ...nothing, cancelledBeforeArrivalLocalIds: ['local-a'] })
            const { removeOptimisticMessage } = await import('@/lib/message-window-store')
            vi.mocked(removeOptimisticMessage).mockClear()
            mount(api)
            await waitFor(() => expect(listSends('session-A')).toEqual([]))
            expect(removeOptimisticMessage).toHaveBeenCalledWith('session-A', 'local-a')
            expect(sendMessage).toHaveBeenCalledTimes(1)
        })

        it('what was on its way goes out ahead of what is typed while the hub is being asked about it', async () => {
            const { posts, api, sendMessage, getQueuedState, nothing } = holdingApi()
            await sendOneFrom(api, 'still going')
            reload()
            // The hub is a while saying whether it has the message.
            let answerTheLookup!: () => void
            getQueuedState.mockImplementation(() => new Promise((resolve) => { answerTheLookup = () => resolve(nothing) }))
            const page = mount(api)
            await waitFor(() => expect(getQueuedState).toHaveBeenCalled())
            // A message typed meanwhile is accepted…
            await freshIds('local-b')
            let typed!: SendMessageAcceptance | false
            await act(async () => { typed = await page.result.current.sendMessage('typed meanwhile') })
            expect(typed).toEqual({ attemptId: 'local-b' })
            // …and does not go out first: the wire is held for what was on its way.
            expect(sendMessage).toHaveBeenCalledTimes(1)
            answerTheLookup()
            // The hub has nothing of the older one: it goes out first…
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
            expect(sendMessage.mock.calls[1]!.slice(1, 3)).toEqual(['still going', 'local-a'])
            // …and the new one behind it, once the wire is free, as anything typed behind a send.
            await act(async () => { posts[1]!.resolve() })
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(3))
            expect(sendMessage.mock.calls[2]!.slice(1, 3)).toEqual(['typed meanwhile', 'local-b'])
            await act(async () => { posts[2]!.resolve() })
        })

        it('and two found together go out one after another, as they did when first sent: the second waits for the agent to take the first', async () => {
            const { posts, api, sendMessage, getQueuedState, nothing } = holdingApi()
            await freshIds('local-a', 'local-b')
            const page = mount(api)
            await act(async () => { await page.result.current.sendMessage('first') })
            await act(async () => { await page.result.current.sendMessage('second') })
            reload()
            // The window brings both back as the device's own copies, neither taken yet.
            window.messages = [
                { localId: 'local-a', id: 'local-a', createdAt: 1_000, invokedAt: null, status: 'queued' },
                { localId: 'local-b', id: 'local-b', createdAt: 1_001, invokedAt: null, status: 'queued' },
            ]
            getQueuedState.mockResolvedValue(nothing)
            mount(api)
            // Each is asked of the hub; the first goes out again.
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
            expect(sendMessage.mock.calls[1]!.slice(1, 3)).toEqual(['first', 'local-a'])
            await act(async () => { posts[1]!.resolve() })
            // The hub has the first and the agent has not taken it: the second waits, as a message typed behind another does.
            await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })
            expect(sendMessage).toHaveBeenCalledTimes(2)
            // The agent takes the first: the second goes.
            window.messages.find((message) => message.localId === 'local-a')!.invokedAt = 9_000
            for (const listener of [...window.listeners]) listener()
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(3))
            expect(sendMessage.mock.calls[2]!.slice(1, 3)).toEqual(['second', 'local-b'])
            await act(async () => { posts[2]!.resolve() })
        })

        it('and one found in the outbox that waits for its turn to go out again is stopped by Cancel like one typed behind another: it is never posted, and its cancel is left to the reconciler', async () => {
            const { posts, api, sendMessage, getQueuedState, nothing } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a').mockReturnValueOnce('local-b')
            const page = mount(api)
            await act(async () => {
                await page.result.current.sendMessage('first')
                await page.result.current.sendMessage('second')
            })
            reload()
            window.messages = [
                { localId: 'local-a', id: 'local-a', createdAt: 1_000, invokedAt: null, status: 'queued' },
                { localId: 'local-b', id: 'local-b', createdAt: 1_001, invokedAt: null, status: 'queued' },
            ]
            getQueuedState.mockResolvedValue(nothing)
            const { removeOptimisticMessage } = await import('@/lib/message-window-store')
            const { isSendAborted } = await import('@/lib/abortedSends')
            const after = mount(api)
            // The first goes out again; the second waits its turn behind it.
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
            vi.mocked(removeOptimisticMessage).mockClear()
            let stopped: ReturnType<typeof after.result.current.cancelSending> = false
            await act(async () => { stopped = after.result.current.cancelSending('local-b') })
            expect(stopped).toBe('dropped-again')
            expect(removeOptimisticMessage).toHaveBeenCalledWith('session-A', 'local-b')
            expect(listSends('session-A').map((send) => send.input.localId)).toEqual(['local-a'])
            expect(isSendAborted('session-A', 'local-b')).toBe(true)
            // The first is taken: nothing more goes out.
            await act(async () => { posts[1]!.resolve() })
            window.messages.find((message) => message.localId === 'local-a')!.invokedAt = 9_000
            for (const listener of [...window.listeners]) listener()
            await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })
            expect(sendMessage).toHaveBeenCalledTimes(2)
        })

        it('and a page left while the hub is being asked does not hold what was typed in it: that goes out as it would when a page is left, and the question holds nobody', async () => {
            const { posts, api, sendMessage, getQueuedState, nothing } = holdingApi()
            await sendOneFrom(api, 'still going')
            reload()
            let answerTheLookup!: () => void
            getQueuedState.mockImplementation(() => new Promise((resolve) => { answerTheLookup = () => resolve(nothing) }))
            await freshIds('local-b')
            const page = mount(api)
            await waitFor(() => expect(getQueuedState).toHaveBeenCalled())
            await act(async () => { await page.result.current.sendMessage('typed before leaving') })
            expect(posts).toHaveLength(1)
            // The page is left with the question still out.
            page.unmount()
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
            expect(sendMessage.mock.calls[1]!.slice(1, 3)).toEqual(['typed before leaving', 'local-b'])
            // The answer comes to nobody: what was on its way is left in the outbox for the next page.
            await act(async () => { answerTheLookup() })
            await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })
            expect(sendMessage).toHaveBeenCalledTimes(2)
            await act(async () => { posts[1]!.resolve() })
            await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
            expect(listSends('session-A').map((send) => send.input.localId)).toEqual(['local-a'])
        })

        it('a message found again that had not left is not sent when the ledger says it was cancelled — by another tab of this browser', async () => {
            // A tab duplicated while the message waited here has a copy of it in its outbox, with no request ever sent.
            const { posts, api, sendMessage } = holdingApi()
            const { markSendAborted, resetAbortedSends } = await import('@/lib/abortedSends')
            const { removeOptimisticMessage } = await import('@/lib/message-window-store')
            reload()
            rememberSend({ sessionId: 'session-A', text: 'never left', localId: 'local-a', createdAt: 1_000, attachments: undefined, scheduledAt: null, deliveryMode: 'queue', live: true, draftWrites: [] })
            // In the other tab it was posted, and cancelled while its request was on the wire.
            markSendAborted('session-A', 'local-a')
            ownRowKept()
            vi.mocked(removeOptimisticMessage).mockClear()
            try {
                mount(api)
                await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })
                expect(sendMessage).not.toHaveBeenCalled()
                expect(listSends('session-A')).toEqual([])
                expect(removeOptimisticMessage).toHaveBeenCalledWith('session-A', 'local-a')
            } finally {
                resetAbortedSends()
            }
        })

        it('nor when the cancel is written while the hub is being asked about it', async () => {
            const { posts, api, sendMessage, getQueuedState, nothing } = holdingApi()
            await sendOneFrom(api, 'still going')
            reload()
            ownRowKept()
            let answerTheLookup!: () => void
            getQueuedState.mockImplementation(() => new Promise((resolve) => { answerTheLookup = () => resolve(nothing) }))
            const { markSendAborted, resetAbortedSends } = await import('@/lib/abortedSends')
            const { removeOptimisticMessage } = await import('@/lib/message-window-store')
            try {
                mount(api)
                await waitFor(() => expect(getQueuedState).toHaveBeenCalled())
                // Another tab cancels the message while the question is out.
                act(() => { markSendAborted('session-A', 'local-a') })
                vi.mocked(removeOptimisticMessage).mockClear()
                answerTheLookup()
                await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })
                expect(sendMessage).toHaveBeenCalledTimes(1)
                expect(listSends('session-A')).toEqual([])
                expect(removeOptimisticMessage).toHaveBeenCalledWith('session-A', 'local-a')
            } finally {
                resetAbortedSends()
            }
        })

        it('a send sent again keeps the note that its request had left the page, while it waits for the wire', async () => {
            const { posts, api } = holdingApi()
            const page = await sendOneFrom(api, 'try me again')
            await act(async () => { posts[0]!.reject(new Error('HTTP 502 Bad Gateway')) })
            expect(listSends('session-A')[0]?.attemptedAt).toEqual(expect.any(Number))
            // Its failed row is in the thread; the wire is taken by a slow send, and it is retried behind it.
            window.messages = [{ localId: 'local-a', id: 'local-a', createdAt: 1_000, invokedAt: null, status: 'failed', originalText: 'try me again' }]
            await freshIds('local-b')
            await act(async () => { await page.result.current.sendMessage('slow one') })
            const { updateMessageStatus } = await import('@/lib/message-window-store')
            vi.mocked(updateMessageStatus).mockClear()
            await act(async () => { page.result.current.retryMessage('local-a') })
            expect(posts).toHaveLength(2)
            const retried = listSends('session-A').find((send) => send.input.localId === 'local-a')
            // A page that comes now finds the send as one whose request left: it asks the hub before sending it again.
            expect(retried?.attemptedAt).toEqual(expect.any(Number))
            await act(async () => { posts[1]!.resolve() })
        })

        it('a copy kept for an edit is not sent again while the cancel of the original is unconfirmed, and may be once the hub says it stands', async () => {
            const { posts, api, sendMessage } = holdingApi()
            const { markSendAborted, noteAbortedSendWord, resetAbortedSends } = await import('@/lib/abortedSends')
            const page = await sendOneFrom(api, 'edit me')
            await act(async () => { page.result.current.cancelSending('local-a') })
            // The request dies with its cancel.
            await act(async () => { posts[0]!.reject(new DOMException('The operation was aborted.', 'AbortError')) })
            try {
                markSendAborted('session-A', 'local-a')
                const row = { id: 'local-a', localId: 'local-a', createdAt: 1_000, invokedAt: null, scheduledAt: null, originalText: 'edit me', content: { role: 'user', content: { type: 'text', text: 'edit me', attachments: [] } } } as never
                const keptAs = keepStoppedSend('session-A', 'local-a', row)!
                keepSendAsFailed(keptAs)
                const keptRow = { localId: keptAs, id: keptAs, createdAt: 1_000, invokedAt: null, status: 'failed', originalText: 'edit me' }
                window.messages = [keptRow]
                // The hub has not said whether the original went out: a retry now could send the same prompt twice.
                expect(sendIsAwaitingCancel('session-A', keptAs)).toBe(true)
                expect(page.result.current.retryMessage(keptAs)).toBe(false)
                expect(sendMessage).toHaveBeenCalledTimes(1)
                // The hub says the cancel stands.
                await act(async () => { noteAbortedSendWord('session-A', 'local-a', 'accepted') })
                expect(sendIsAwaitingCancel('session-A', keptAs)).toBe(false)
                window.messages = [keptRow]
                expect(page.result.current.retryMessage(keptAs)).toBe(true)
                await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
                await act(async () => { posts[1]!.resolve() })
            } finally {
                resetAbortedSends()
            }
        })

        it('and what is sent again keeps its place in what the page carries, so that a page that comes again finds the same order', async () => {
            const { posts, api, sendMessage, getQueuedState, nothing } = holdingApi()
            await sendOneFrom(api, 'still going')
            reload()
            let answerTheLookup!: () => void
            getQueuedState.mockImplementation(() => new Promise((resolve) => { answerTheLookup = () => resolve(nothing) }))
            const page = mount(api)
            await waitFor(() => expect(getQueuedState).toHaveBeenCalled())
            await freshIds('local-b')
            await act(async () => { await page.result.current.sendMessage('typed meanwhile') })
            // A message typed meanwhile is carried after the older one…
            expect(listSends('session-A').map((send) => send.input.localId)).toEqual(['local-a', 'local-b'])
            answerTheLookup()
            // …and is still after it once the older one has been sent again.
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
            expect(listSends('session-A').map((send) => send.input.localId)).toEqual(['local-a', 'local-b'])
            // A second reload, with the older one's request pending: both go out again, in that order.
            reload()
            getQueuedState.mockResolvedValue(nothing)
            mount(api)
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(3))
            expect(sendMessage.mock.calls[2]!.slice(1, 3)).toEqual(['still going', 'local-a'])
            await act(async () => { posts[2]!.resolve() })
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(4))
            expect(sendMessage.mock.calls[3]!.slice(1, 3)).toEqual(['typed meanwhile', 'local-b'])
            await act(async () => { posts[3]!.resolve() })
            await act(async () => { posts[1]!.resolve() })
        })

        it('and a recovery that was left behind does not let go of the hold of the one that came after it', async () => {
            const { posts, api, sendMessage, getQueuedState, nothing } = holdingApi()
            await sendOneFrom(api, 'still going')
            reload()
            const lookups: Array<() => void> = []
            getQueuedState.mockImplementation(() => new Promise((resolve) => { lookups.push(() => resolve(nothing)) }))
            const first = mount(api)
            await waitFor(() => expect(lookups).toHaveLength(1))
            // The chat is left, and opened again, with the first question still out.
            first.unmount()
            const second = mount(api)
            await waitFor(() => expect(lookups).toHaveLength(2))
            // The first question is answered: it belongs to a page that is gone.
            lookups[0]!()
            await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
            await freshIds('local-b')
            await act(async () => { await second.result.current.sendMessage('typed after reopening') })
            // The wire is still held for the second question.
            expect(sendMessage).toHaveBeenCalledTimes(1)
            lookups[1]!()
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
            expect(sendMessage.mock.calls[1]!.slice(1, 3)).toEqual(['still going', 'local-a'])
            await act(async () => { posts[1]!.resolve() })
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(3))
            expect(sendMessage.mock.calls[2]!.slice(1, 3)).toEqual(['typed after reopening', 'local-b'])
            await act(async () => { posts[2]!.resolve() })
        })

        it('a send typed behind another and dropped before it left is remembered as never sent, so that a copy of it in another tab of this browser is not sent', async () => {
            const { posts, api, sendMessage } = holdingApi()
            const { isSendAborted, getAbortedSendSessions, resetAbortedSends } = await import('@/lib/abortedSends')
            await freshIds('local-a', 'local-b')
            const page = mount(api)
            await act(async () => {
                await page.result.current.sendMessage('first')
                await page.result.current.sendMessage('second')
            })
            let stopped: ReturnType<typeof page.result.current.cancelSending> = false
            await act(async () => { stopped = page.result.current.cancelSending('local-b') })
            expect(stopped).toBe('dropped')
            try {
                // Remembered as never having left: nothing for the hub to be asked about, and no reconciler kept for it.
                expect(isSendAborted('session-A', 'local-b')).toBe(true)
                expect(getAbortedSendSessions()).toEqual([])
                // A tab duplicated while the message waited here has a copy of it; a page there does not send it.
                rememberSend({ sessionId: 'session-A', text: 'second', localId: 'local-b', createdAt: 1_001, attachments: undefined, scheduledAt: null, deliveryMode: 'queue', live: true, draftWrites: [] })
                resetSendPipelines()
                mount(api)
                await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })
                // The first message, which was on its way, is asked of the hub and sent again, as it would be; the dropped one is not.
                expect(sendMessage.mock.calls.some((call) => call[2] === 'local-b')).toBe(false)
                expect(listSends('session-A').map((send) => send.input.localId)).toEqual(['local-a'])
            } finally {
                resetAbortedSends()
            }
        })

        it('a send stopped for an edit is kept as one that has not gone, under a new id, until the composer has its text — a page reloaded meanwhile brings it back as its failed row', async () => {
            const { posts, api } = holdingApi()
            const page = await sendOneFrom(api, 'edit me')
            await act(async () => { page.result.current.cancelSending('local-a') })
            expect(listSends('session-A')).toEqual([])
            const row = { id: 'local-a', localId: 'local-a', createdAt: 1_000, invokedAt: null, scheduledAt: null, originalText: 'edit me', content: { role: 'user', content: { type: 'text', text: 'edit me', attachments: [] } } } as never
            const keptAs = keepStoppedSend('session-A', 'local-a', row)
            // Not under the id the hub was told a cancel for: that one's request would be turned away.
            expect(keptAs).toBeTruthy()
            expect(keptAs).not.toBe('local-a')
            expect(listSends('session-A')[0]).toMatchObject({ input: expect.objectContaining({ localId: keptAs, text: 'edit me' }), keptFrom: 'local-a' })
            expect(listSends('session-A')[0]?.failed).not.toBeNull()

            const { appendOptimisticMessage } = await import('@/lib/message-window-store')
            reload()
            vi.mocked(appendOptimisticMessage).mockClear()
            mount(api)
            expect(appendOptimisticMessage).toHaveBeenCalledWith('session-A', expect.objectContaining({ localId: keptAs, status: 'failed', originalText: 'edit me', invokedAt: null }))
            expect(posts).toHaveLength(1)
            // The hub was never heard from about the original: the copy that comes back is not to be sent again until it is.
            expect(sendIsAwaitingCancel('session-A', keptAs!)).toBe(true)
        })
    })

    describe('across two mounts of the same session', () => {
        /** The page with the first request still out and the second message typed behind it. */
        async function leaveWithTwoOut() {
            const { posts, api, sendMessage } = holdingApi()
            const { makeClientSideId } = await import('@/lib/messages')
            vi.mocked(makeClientSideId).mockReset()
                .mockReturnValueOnce('local-a').mockReturnValueOnce('local-b').mockReturnValueOnce('local-c')
            const first = renderHook(
                () => useSendMessage(api, 'session-A', { isActive: true }),
                { wrapper: createWrapper() },
            )
            await act(async () => {
                await first.result.current.sendMessage('first')
                await first.result.current.sendMessage('second')
            })
            expect(sendMessage).toHaveBeenCalledTimes(1)
            first.unmount()
            return { posts, api, sendMessage }
        }
        const reopen = (api: ApiClient) => renderHook(
            () => useSendMessage(api, 'session-A', { isActive: true }),
            { wrapper: createWrapper() },
        )

        it('a message sent from the page opened since waits behind what the earlier page left', async () => {
            const { posts, api, sendMessage } = await leaveWithTwoOut()
            const second = reopen(api)
            let third: SendMessageAcceptance | false = false
            await act(async () => { third = await second.result.current.sendMessage('third') })
            expect(third).not.toBe(false)
            // The new page knows the wire is not free, and what is waiting for it.
            expect(sendMessage).toHaveBeenCalledTimes(1)
            expect(second.result.current.isSending).toBe(true)
            await act(async () => { posts[0]!.resolve() })
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
            expect(sendMessage).toHaveBeenLastCalledWith('session-A', 'second', 'local-b', undefined, undefined, 'queue', { signal: expect.any(AbortSignal) })
            await act(async () => { posts[1]!.resolve() })
            await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(3))
            expect(sendMessage.mock.calls.map((call) => call[2])).toEqual(['local-a', 'local-b', 'local-c'])
            await act(async () => { posts[2]!.resolve() })
        })

        it('a message the earlier page left waiting can be stopped from the page opened since', async () => {
            const { posts, api, sendMessage } = await leaveWithTwoOut()
            const second = reopen(api)
            let stopped: 'dropped' | 'dropped-again' | 'aborted' | 'aborted-again' | false = false
            act(() => { stopped = second.result.current.cancelSending('local-b') })
            expect(stopped).toBe('dropped')
            await act(async () => { posts[0]!.resolve() })
            await act(async () => { await Promise.resolve() })
            // Nothing is left to go out after the first.
            expect(sendMessage).toHaveBeenCalledTimes(1)
            // Nothing is waited on any more: only the reopened page's own ear on the window is left.
            expect(window.listeners.size).toBe(1)
        })
    })

    it('refuses a send while this page carries as many as it keeps, before it leaves the composer, and says so', async () => {
        const { api, sendMessage } = holdingApi()
        const { listSends, rememberSend, SEND_OUTBOX_CAPACITY } = await import('@/lib/sendOutbox')
        for (let at = 0; at < SEND_OUTBOX_CAPACITY; at++) {
            rememberSend({ sessionId: 'session-B', text: `still unsent ${at}`, localId: `kept-${at}`, createdAt: 1_000, deliveryMode: 'queue', live: true, draftWrites: [] })
        }
        const onBlocked = vi.fn()
        const { result } = renderHook(
            () => useSendMessage(api, 'session-A', { isActive: true, onBlocked }),
            { wrapper: createWrapper() },
        )
        let accepted: SendMessageAcceptance | false | undefined
        await act(async () => { accepted = await result.current.sendMessage('one more') })
        // Not sent, and so still in the composer; the oldest carried is not let go to make room for it.
        expect(accepted).toBe(false)
        expect(onBlocked).toHaveBeenCalledWith('outbox-full')
        expect(sendMessage).not.toHaveBeenCalled()
        expect(listSends('session-B')).toHaveLength(SEND_OUTBOX_CAPACITY)
        expect(listSends('session-B')[0]?.input.localId).toBe('kept-0')
    })

    it('does not lock the composer while a POST is in flight', async () => {
        const { posts, api } = holdingApi()
        const { result } = await sendTwo(api)
        await waitFor(() => expect(result.current.isSending).toBe(true))
        expect(result.current.isComposerLocked).toBe(false)

        await act(async () => { posts[0]!.resolve() })
        await waitFor(() => expect(posts).toHaveLength(2))
        await act(async () => { posts[1]!.resolve() })
        await waitFor(() => expect(result.current.isSending).toBe(false))
    })

    it('still locks the composer for a session that is not live', async () => {
        const request = deferred<void>()
        const { result } = renderHook(
            () => useSendMessage(createMockApi(() => request.promise), 'session-A'),
            { wrapper: createWrapper() },
        )
        await act(async () => { void result.current.sendMessage('after a resume') })
        await waitFor(() => expect(result.current.isComposerLocked).toBe(true))
        await act(async () => { request.resolve() })
        await waitFor(() => expect(result.current.isComposerLocked).toBe(false))
    })

    it('stops a send that is on the wire: the row goes, the request is aborted, nothing is restored or failed', async () => {
        const { posts, api } = holdingApi()
        const onError = vi.fn()
        const { makeClientSideId } = await import('@/lib/messages')
        vi.mocked(makeClientSideId).mockReturnValueOnce('local-a')
        const { result } = renderHook(
            () => useSendMessage(api, 'session-A', { isActive: true, onError }),
            { wrapper: createWrapper() },
        )
        await act(async () => { await result.current.sendMessage('never mind') })

        let stopped: 'dropped' | 'dropped-again' | 'aborted' | 'aborted-again' | false = false
        act(() => { stopped = result.current.cancelSending('local-a') })
        expect(stopped).toBe('aborted')
        const { removeOptimisticMessage, updateMessageStatus } = await import('@/lib/message-window-store')
        expect(removeOptimisticMessage).toHaveBeenCalledWith('session-A', 'local-a')
        expect(posts[0]!.signal.aborted).toBe(true)

        // The aborted request settles with an error, which is not the send failing.
        await act(async () => { posts[0]!.reject(new DOMException('The operation was aborted.', 'AbortError')) })
        expect(onError).not.toHaveBeenCalled()
        expect(vi.mocked(updateMessageStatus)).not.toHaveBeenCalledWith('session-A', 'local-a', 'failed')
        expect(result.current.isSending).toBe(false)
    })

    it('stopped in the ticks before its request starts, the request never leaves', async () => {
        const { posts, api } = holdingApi()
        const { makeClientSideId } = await import('@/lib/messages')
        vi.mocked(makeClientSideId).mockReturnValueOnce('local-a')
        const { result } = renderHook(
            () => useSendMessage(api, 'session-A', { isActive: true }),
            { wrapper: createWrapper() },
        )
        // No act between the two: the send was handed over and its cancel comes before anything else ran.
        await result.current.sendMessage('changed my mind')
        let stopped: 'dropped' | 'dropped-again' | 'aborted' | 'aborted-again' | false = false
        stopped = result.current.cancelSending('local-a')
        expect(stopped).toBe('aborted')

        // The request starts a few ticks later, and dead on arrival.
        await waitFor(() => expect(posts).toHaveLength(1))
        expect(posts[0]!.abortedWhenAsked).toBe(true)
        await act(async () => { posts[0]!.reject(new DOMException('The operation was aborted.', 'AbortError')) })
        await waitFor(() => expect(result.current.isSending).toBe(false))
    })

    it('drops a send that is still waiting behind another: it is never posted', async () => {
        const { posts, api, sendMessage } = holdingApi()
        const { result } = await sendTwo(api)
        const { removeOptimisticMessage } = await import('@/lib/message-window-store')
        expect(sendMessage).toHaveBeenCalledTimes(1)

        let stopped: 'dropped' | 'dropped-again' | 'aborted' | 'aborted-again' | false = false
        act(() => { stopped = result.current.cancelSending('local-b') })
        expect(stopped).toBe('dropped')
        expect(removeOptimisticMessage).toHaveBeenCalledWith('session-A', 'local-b')

        await act(async () => { posts[0]!.resolve() })
        await act(async () => { await Promise.resolve() })
        // The first send settled and let the queue drain; the dropped one was not in it.
        expect(sendMessage).toHaveBeenCalledTimes(1)
    })

    it('says a request sent again as such when it is stopped on the wire: a retry, and a send replayed after a reload', async () => {
        const { posts, api } = holdingApi()
        const { makeClientSideId } = await import('@/lib/messages')
        vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a')
        const first = renderHook(() => useSendMessage(api, 'session-A', { isActive: true }), { wrapper: createWrapper() })
        await act(async () => { await first.result.current.sendMessage('try me') })
        let stopped: 'dropped' | 'dropped-again' | 'aborted' | 'aborted-again' | false = false
        act(() => { stopped = first.result.current.cancelSending('local-a') })
        expect(stopped).toBe('aborted')
        await act(async () => { posts[0]!.reject(new DOMException('The operation was aborted.', 'AbortError')) })

        // The request failed for good; its row is retried, and the retry is stopped.
        window.messages = [{ localId: 'local-a', id: 'local-a', createdAt: 1_000, invokedAt: null, status: 'failed', originalText: 'try me' }]
        await act(async () => { first.result.current.retryMessage('local-a') })
        await waitFor(() => expect(posts).toHaveLength(2))
        act(() => { stopped = first.result.current.cancelSending('local-a') })
        expect(stopped).toBe('aborted-again')
        await act(async () => { posts[1]!.reject(new DOMException('The operation was aborted.', 'AbortError')) })

        // A reload: what is still in the outbox goes out again, and is stopped the same way.
        const { rememberSend } = await import('@/lib/sendOutbox')
        rememberSend({ sessionId: 'session-A', text: 'still going', localId: 'local-b', createdAt: 1_000, deliveryMode: 'queue', live: true, draftWrites: [] })
        resetSendPipelines()
        const { result } = renderHook(() => useSendMessage(api, 'session-A', { isActive: true }), { wrapper: createWrapper() })
        await waitFor(() => expect(posts).toHaveLength(3))
        act(() => { stopped = result.current.cancelSending('local-b') })
        expect(stopped).toBe('aborted-again')
    })

    it('says no when there is no send of that id to stop', async () => {
        const { api } = holdingApi()
        const { result } = renderHook(() => useSendMessage(api, 'session-A', { isActive: true }), { wrapper: createWrapper() })
        expect(result.current.cancelSending('local-nobody')).toBe(false)
    })

    it('keeps a failed send in the thread as a failed row instead of handing its text back', async () => {
        const sendMessage = vi.fn(() => Promise.reject(new Error('HTTP 502 Bad Gateway')))
        const onError = vi.fn()
        const { makeClientSideId } = await import('@/lib/messages')
        vi.mocked(makeClientSideId).mockReturnValueOnce('local-a')
        const { result } = renderHook(
            () => useSendMessage({ sendMessage } as unknown as ApiClient, 'session-A', { isActive: true, onError }),
            { wrapper: createWrapper() },
        )
        await act(async () => { await result.current.sendMessage('this one fails') })

        const { removeOptimisticMessage, updateMessageStatus } = await import('@/lib/message-window-store')
        await waitFor(() => expect(vi.mocked(updateMessageStatus)).toHaveBeenCalledWith('session-A', 'local-a', 'failed'))
        expect(removeOptimisticMessage).not.toHaveBeenCalled()
        expect(onError).not.toHaveBeenCalled()
        const { getSendFailure } = await import('@/lib/sendFailures')
        expect(getSendFailure('session-A', 'local-a')).toBe('HTTP 502 Bad Gateway')
    })

    it('hands the text back when the hub says the session is no longer live', async () => {
        const sendMessage = vi.fn(() => Promise.reject(new ApiError('archived', 409, 'session_inactive')))
        const onError = vi.fn()
        const { makeClientSideId } = await import('@/lib/messages')
        vi.mocked(makeClientSideId).mockReturnValueOnce('local-a')
        const { result } = renderHook(
            () => useSendMessage({ sendMessage } as unknown as ApiClient, 'session-A', { isActive: true, onError }),
            { wrapper: createWrapper() },
        )
        await act(async () => { await result.current.sendMessage('too late') })

        const { removeOptimisticMessage, updateMessageStatus } = await import('@/lib/message-window-store')
        await waitFor(() => expect(onError).toHaveBeenCalledTimes(1))
        expect(removeOptimisticMessage).toHaveBeenCalledWith('session-A', 'local-a')
        expect(vi.mocked(updateMessageStatus)).not.toHaveBeenCalledWith('session-A', 'local-a', 'failed')
    })

    it('sets right a failed mark on a row the hub echoed: the hub had it after all', async () => {
        // Left by an older page: the request failed after all, and the hub's row was marked failed.
        const { api } = holdingApi()
        const { appendOptimisticMessage, updateMessageStatus } = await import('@/lib/message-window-store')
        const { markSendFailed, rememberSend } = await import('@/lib/sendOutbox')
        const { getSendFailure, noteSendFailure } = await import('@/lib/sendFailures')
        rememberSend({ sessionId: 'session-A', text: 'as typed', localId: 'local-a', createdAt: 1_000, deliveryMode: 'queue', live: true, draftWrites: [] })
        markSendFailed('session-A', 'local-a', 'Failed to fetch')
        window.messages = [{ localId: 'local-a', id: 'server-1', createdAt: 1_000, invokedAt: null, status: 'failed' }]
        noteSendFailure('session-A', 'local-a', 'Failed to fetch')
        const { result } = renderHook(
            () => useSendMessage(api, 'session-A', { isActive: true }),
            { wrapper: createWrapper() },
        )
        expect(vi.mocked(updateMessageStatus)).toHaveBeenCalledWith('session-A', 'local-a', 'sent')
        expect(vi.mocked(appendOptimisticMessage)).not.toHaveBeenCalled()
        expect(getSendFailure('session-A', 'local-a')).toBeNull()
        expect(listSends('session-A')).toEqual([])
        // Nothing is left to retry, and nothing is retried.
        expect(result.current.retryMessage('local-a')).toBe(false)
    })

    it('keeps as a failed row a rejected message the composer could not take back', async () => {
        const { posts, api } = holdingApi()
        const { makeClientSideId } = await import('@/lib/messages')
        const { appendOptimisticMessage, updateMessageStatus } = await import('@/lib/message-window-store')
        const { getSendFailure } = await import('@/lib/sendFailures')
        vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a')
        const onError = vi.fn()
        const { result } = renderHook(
            () => useSendMessage(api, 'session-A', { isActive: true, onError }),
            { wrapper: createWrapper() },
        )
        await act(async () => { await result.current.sendMessage('let me in') })
        // The session is no longer live: the text is handed back to the composer.
        await act(async () => {
            posts[0]!.reject(new ApiError(
                'HTTP 409 Conflict: {"error":"Session is inactive","code":"session_inactive"}',
                409,
                'session_inactive',
                '{"error":"Session is inactive","code":"session_inactive"}',
            ))
        })
        expect(onError).toHaveBeenCalledWith(expect.objectContaining({ text: 'let me in', mutationStarted: true, localId: 'local-a' }))
        expect(vi.mocked(updateMessageStatus)).not.toHaveBeenCalledWith('session-A', 'local-a', 'failed')
        // The composer holds a draft, though, and cannot take the text: the message stays in the thread.
        vi.mocked(appendOptimisticMessage).mockClear()
        let kept = false
        act(() => { kept = result.current.keepFailedSend('local-a') })
        expect(kept).toBe(true)
        expect(appendOptimisticMessage).toHaveBeenCalledWith('session-A', expect.objectContaining({
            localId: 'local-a', status: 'failed', originalText: 'let me in', invokedAt: null,
        }))
        expect(getSendFailure('session-A', 'local-a')).toContain('Session is inactive')
        expect(listSends('session-A')[0]?.failed).toContain('Session is inactive')
        // Said once: there is no such send left to keep.
        expect(result.current.keepFailedSend('local-a')).toBe(false)
    })

    it('leaves how a session that is not live reports a failure as it was', async () => {
        const sendMessage = vi.fn(() => Promise.reject(new Error('offline')))
        const onError = vi.fn()
        const { makeClientSideId } = await import('@/lib/messages')
        vi.mocked(makeClientSideId).mockReturnValueOnce('local-a')
        const { result } = renderHook(
            () => useSendMessage({ sendMessage } as unknown as ApiClient, 'session-A', { onError }),
            { wrapper: createWrapper() },
        )
        await act(async () => { await result.current.sendMessage('draft comes back') })

        const { removeOptimisticMessage, updateMessageStatus } = await import('@/lib/message-window-store')
        await waitFor(() => expect(onError).toHaveBeenCalledTimes(1))
        expect(removeOptimisticMessage).toHaveBeenCalledWith('session-A', 'local-a')
        expect(vi.mocked(updateMessageStatus)).not.toHaveBeenCalledWith('session-A', 'local-a', 'failed')
    })

    it('posts what was typed behind a slow send when the page is left, but only once the first is off the wire', async () => {
        const { posts, api, sendMessage } = holdingApi()
        const { unmount } = await sendTwo(api)
        expect(sendMessage).toHaveBeenCalledTimes(1)
        unmount()
        // The first request is still out. Posted now, the second could reach the hub ahead of it,
        // or join it in the agent's queue and be taken as one prompt: it waits, as it does on the page.
        await act(async () => { await Promise.resolve() })
        expect(sendMessage).toHaveBeenCalledTimes(1)
        expect(posts).toHaveLength(1)
        await act(async () => { posts[0]!.resolve() })
        await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
        expect(sendMessage).toHaveBeenLastCalledWith('session-A', 'second', 'local-b', undefined, undefined, 'queue', { signal: expect.any(AbortSignal) })
        await act(async () => { posts[1]?.resolve() })
    })

    it('with two typed behind a slow send, posts them one at a time after the page is left', async () => {
        const { posts, api, sendMessage } = holdingApi()
        const { makeClientSideId } = await import('@/lib/messages')
        vi.mocked(makeClientSideId).mockReset().mockReturnValueOnce('local-a').mockReturnValueOnce('local-b').mockReturnValueOnce('local-c')
        const { result, unmount } = renderHook(
            () => useSendMessage(api, 'session-A', { isActive: true }),
            { wrapper: createWrapper() },
        )
        await act(async () => {
            await result.current.sendMessage('first')
            await result.current.sendMessage('second')
            await result.current.sendMessage('third')
        })
        expect(sendMessage).toHaveBeenCalledTimes(1)
        unmount()
        expect(sendMessage).toHaveBeenCalledTimes(1)
        await act(async () => { posts[0]!.resolve() })
        await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
        // The third waits for the second as the second waited for the first.
        expect(posts).toHaveLength(2)
        await act(async () => { posts[1]!.resolve() })
        await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(3))
        expect(sendMessage.mock.calls.map((call) => call[2])).toEqual(['local-a', 'local-b', 'local-c'])
        await act(async () => { posts[2]?.resolve() })
    })

    it('takes a retry of a failed row while another send is still posting', async () => {
        const { posts, api, sendMessage } = holdingApi()
        const { makeClientSideId } = await import('@/lib/messages')
        const { getMessageWindowState, updateMessageStatus } = await import('@/lib/message-window-store')
        vi.mocked(getMessageWindowState).mockReturnValue({
            messages: [{
                id: 'local-failed', seq: null, localId: 'local-failed',
                content: { role: 'user', content: { type: 'text', text: 'try me again' } },
                createdAt: 1_000, invokedAt: null, scheduledAt: null, status: 'failed', originalText: 'try me again',
            } as never],
        } as never)
        vi.mocked(makeClientSideId).mockReturnValueOnce('local-a')
        const { result } = renderHook(
            () => useSendMessage(api, 'session-A', { isActive: true }),
            { wrapper: createWrapper() },
        )
        await act(async () => { await result.current.sendMessage('still going') })
        let retried = false
        act(() => { retried = result.current.retryMessage('local-failed') })
        expect(retried).toBe(true)
        expect(vi.mocked(updateMessageStatus)).toHaveBeenCalledWith('session-A', 'local-failed', 'sending')
        expect(sendMessage).toHaveBeenCalledTimes(1)

        await act(async () => { posts[0]!.resolve() })
        await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
        expect(sendMessage).toHaveBeenLastCalledWith('session-A', 'try me again', 'local-failed', undefined, null, 'queue', { signal: expect.any(AbortSignal) })
        await act(async () => { posts[1]!.resolve() })
    })

    it('keeps a retried row in the thread, even while the agent is working: there it says it is queued', async () => {
        const { posts, api } = holdingApi()
        const { getMessageWindowState } = await import('@/lib/message-window-store')
        const { hasRisenIntoThread, placeWaitingMessages, resetWaitingPlacement } = await import('@/lib/pending-messages')
        resetWaitingPlacement()
        const failedRow = {
            id: 'local-failed', seq: null, localId: 'local-failed',
            content: { role: 'user', content: { type: 'text', text: 'try me again' } },
            createdAt: 1_000, invokedAt: null, scheduledAt: null, status: 'failed', originalText: 'try me again',
        }
        vi.mocked(getMessageWindowState).mockReturnValue({ messages: [failedRow] } as never)
        const { result } = renderHook(
            () => useSendMessage(api, 'session-A', { isActive: true, isSessionThinking: true }),
            { wrapper: createWrapper() },
        )
        let retried = false
        act(() => { retried = result.current.retryMessage('local-failed') })
        expect(retried).toBe(true)
        // The row is waiting again and the agent is working: a row the thread had not drawn yet would
        // be the queue panel's now. This one was in the thread as a failed row, and stays there.
        expect(hasRisenIntoThread('session-A', 'local-failed')).toBe(true)
        expect(placeWaitingMessages([failedRow] as never[], true, 'session-A').inThread).toBe(failedRow)
        await waitFor(() => expect(posts.length).toBe(1))
        await act(async () => { posts[0]!.resolve() })
        resetWaitingPlacement()
    })
})

describe('why a failed send failed', () => {
    it('is the hub\'s own words, without the status line and the envelope', async () => {
        const sendMessage = vi.fn(() => Promise.reject(new ApiError('HTTP 502 Bad Gateway: {"error":"Bad gateway"}', 502, undefined, '{"error":"Bad gateway"}')))
        const { makeClientSideId } = await import('@/lib/messages')
        vi.mocked(makeClientSideId).mockReturnValueOnce('local-a')
        const { getSendFailure, resetSendFailures } = await import('@/lib/sendFailures')
        resetSendFailures()
        const { result } = renderHook(
            () => useSendMessage({ sendMessage } as unknown as ApiClient, 'session-A', { isActive: true }),
            { wrapper: createWrapper() },
        )
        await act(async () => { await result.current.sendMessage('through the gateway') })
        await waitFor(() => expect(getSendFailure('session-A', 'local-a')).toBe('Bad gateway'))
    })
})
