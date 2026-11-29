import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import { clearMessageWindow, getMessageWindowState, ingestIncomingMessages, markMessagesConsumed } from '@/lib/message-window-store'
import { getSendFailure, resetSendFailures } from '@/lib/sendFailures'
import { isSendAborted, listAbortedSends, markSendAborted, resetAbortedSends } from '@/lib/abortedSends'
import { listSends, resetSendOutbox } from '@/lib/sendOutbox'
import { useAbortedSendReconciler } from './useAbortedSendReconciler'
import { resetSendPipelines, useSendMessage } from './useSendMessage'

const mocks = vi.hoisted(() => ({ cancelMessage: vi.fn(), getQueuedState: vi.fn() }))
vi.mock('@/lib/use-translation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/lib/toast-context', () => ({ useToast: () => ({ addToast: vi.fn() }) }))

// The row's local id is pinned, so the window can be asked for it.
vi.mock('@/lib/messages', async (importOriginal) => ({
    ...await importOriginal<typeof import('@/lib/messages')>(),
    makeClientSideId: vi.fn(() => 'local-echoed'),
}))

vi.mock('@/hooks/usePlatform', () => ({
    usePlatform: () => ({
        haptic: { notification: vi.fn() },
    }),
}))

/**
 * The send hook against the real message window: what becomes of a row when the hub's echo of it
 * reaches the page after the request had already failed.
 */
const sid = 'echo-session'
const localId = 'local-echoed'

function createWrapper() {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    return function Wrapper({ children }: { children: ReactNode }) {
        return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    }
}

/** An api whose POSTs wait to be settled one by one. */
function holdingApi() {
    const posts: { reject: (error: unknown) => void }[] = []
    const sendMessage = vi.fn(() => new Promise<void>((_resolve, reject) => { posts.push({ reject }) }))
    const api = { sendMessage, cancelMessage: mocks.cancelMessage, getQueuedState: mocks.getQueuedState } as unknown as ApiClient
    return { posts, api }
}
/** Lets what was started (the reconciler's cancel, its asking the hub) run to where it waits on nothing. */
async function settle(): Promise<void> {
    for (let i = 0; i < 20; i++) {
        await act(async () => { await Promise.resolve() })
    }
}

const row = () => getMessageWindowState(sid).messages.find((message) => message.localId === localId) ?? null

describe('the hub echoing a row after its request failed (real window)', () => {
    beforeEach(() => {
        clearMessageWindow(sid)
        resetSendFailures()
        resetSendOutbox()
        resetSendPipelines()
        resetAbortedSends()
        mocks.cancelMessage.mockReset()
        mocks.cancelMessage.mockResolvedValue({ status: 'cancelled', localId })
        mocks.getQueuedState.mockReset()
        mocks.getQueuedState.mockResolvedValue({ queuedLocalIds: [], indeterminateLocalIds: [], invokedLocalMessages: [] })
    })
    afterEach(() => {
        clearMessageWindow(sid)
        resetSendFailures()
        resetSendOutbox()
    })

    it('is no failure of the send: the row is set right as the echo arrives, and nothing is left to retry', async () => {
        const { posts, api } = holdingApi()
        const { result } = renderHook(
            () => useSendMessage(api, sid, { isActive: true }),
            { wrapper: createWrapper() },
        )
        await act(async () => { await result.current.sendMessage('did you get it') })
        // The answer is lost: the row is marked failed, and says so with a retry.
        await act(async () => { posts[0]!.reject(new Error('Failed to fetch')) })
        expect(row()).toMatchObject({ id: localId, status: 'failed', originalText: 'did you get it' })
        expect(getSendFailure(sid, localId)).toContain('Failed to fetch')
        expect(listSends(sid)[0]?.failed).toContain('Failed to fetch')

        // The hub did have the request: its echo of the row turns up now.
        await act(async () => {
            ingestIncomingMessages(sid, [{
                id: 'server-echoed', localId, seq: 5, createdAt: 1_000, invokedAt: null,
                content: { role: 'user', content: { type: 'text', text: 'did you get it' } },
            } as DecryptedMessage])
        })
        await waitFor(() => expect(row()?.status).toBe('sent'))
        expect(row()?.id).toBe('server-echoed')
        expect(getSendFailure(sid, localId)).toBeNull()
        expect(listSends(sid)).toEqual([])
        // There is nothing to retry, and nothing is retried: the hub has the message.
        let retried = false
        act(() => { retried = result.current.retryMessage(localId) })
        expect(retried).toBe(false)
    })

    it('taken by the agent before the page hears of the echo, is a sent message: the pickup is not lost to the failed mark', async () => {
        // Both reach the page together, as after a reconnect: the echo with the device's failed mark on it,
        // then the agent's pickup of it.
        const { posts, api } = holdingApi()
        const { result } = renderHook(
            () => useSendMessage(api, sid, { isActive: true }),
            { wrapper: createWrapper() },
        )
        await act(async () => { await result.current.sendMessage('did you get it') })
        await act(async () => { posts[0]!.reject(new Error('Failed to fetch')) })
        expect(row()).toMatchObject({ status: 'failed' })
        await act(async () => {
            ingestIncomingMessages(sid, [{
                id: 'server-echoed', localId, seq: 5, createdAt: 1_000, invokedAt: null,
                content: { role: 'user', content: { type: 'text', text: 'did you get it' } },
            } as DecryptedMessage])
            markMessagesConsumed(sid, [localId], 5_000)
        })
        expect(row()).toMatchObject({ id: 'server-echoed', status: 'sent', invokedAt: 5_000 })
        // The message was delivered: nothing of it is left to bring back as failed after a reload.
        await waitFor(() => expect(listSends(sid)).toEqual([]))
    })

    it('is said as dropped again when it is a retry still waiting for the wire, and remembered: an earlier request of the message may be on its way', async () => {
        const { posts, api } = holdingApi()
        const { makeClientSideId } = await import('@/lib/messages')
        vi.mocked(makeClientSideId).mockReturnValueOnce('local-retried').mockReturnValueOnce('local-holder')
        const { result } = renderHook(
            () => useSendMessage(api, sid, { isActive: true }),
            { wrapper: createWrapper() },
        )
        await act(async () => { await result.current.sendMessage('did you get it') })
        // The request fails here; its row is retried behind the next send, so the retry waits for the wire.
        await act(async () => { posts[0]!.reject(new Error('Failed to fetch')) })
        await act(async () => { await result.current.sendMessage('holding the wire') })
        await waitFor(() => expect(posts).toHaveLength(2))
        act(() => { result.current.retryMessage('local-retried') })
        let stopped: 'dropped' | 'dropped-again' | 'aborted' | 'aborted-again' | false = false
        act(() => { stopped = result.current.cancelSending('local-retried') })
        expect(stopped).toBe('dropped-again')
        // Nothing more of it left this device…
        expect(posts).toHaveLength(2)
        // …and the cancel is the reconciler's to settle, since the first request may be landing.
        expect(listAbortedSends(sid).find((entry) => entry.localId === 'local-retried')).toMatchObject({ again: true })
    })

    it('and with a reconciler already watching the session, the entry of a request sent again outlives the cancel of the hub\'s row', async () => {
        // The ledger tells its readers the moment an abort is recorded. Were the hub's row still in the
        // window then, the reconciler would take it for the landing of the retry, cancel it, and settle
        // the entry — before the retry has had the time to land.
        const { posts, api } = holdingApi()
        const { result, unmount } = renderHook(
            () => {
                useAbortedSendReconciler(api, sid, { probeDelayMs: 60_000 })
                return useSendMessage(api, sid, { isActive: true })
            },
            { wrapper: createWrapper() },
        )
        await act(async () => { await result.current.sendMessage('did you get it') })
        await act(async () => { posts[0]!.reject(new Error('Failed to fetch')) })
        // Retried; and the hub had the first request after all.
        act(() => { result.current.retryMessage(localId) })
        await waitFor(() => expect(posts).toHaveLength(2))
        await act(async () => {
            ingestIncomingMessages(sid, [{
                id: 'server-echoed', localId, seq: 5, createdAt: 1_000, invokedAt: null,
                content: { role: 'user', content: { type: 'text', text: 'did you get it' } },
            } as DecryptedMessage])
        })
        let stopped: 'dropped' | 'dropped-again' | 'aborted' | 'aborted-again' | false = false
        act(() => { stopped = result.current.cancelSending(localId) })
        expect(stopped).toBe('aborted-again')
        await settle()
        // The reconciler cancelled nothing: what became of the retry is its next question's to find out.
        expect(mocks.cancelMessage).not.toHaveBeenCalled()
        expect(isSendAborted(sid, localId)).toBe(true)
        // Said as one sent again, so that it goes on being watched after the hub's answer for that row.
        expect(listAbortedSends(sid)[0]).toMatchObject({ localId, again: true })
        // Its slow asking is not for this test to wait for.
        unmount()
    })

    it('is set right as queued when the agent was already working: it waits for that turn, as a message the hub took then', async () => {
        const { posts, api } = holdingApi()
        const { result } = renderHook(
            () => useSendMessage(api, sid, { isActive: true, isSessionThinking: true }),
            { wrapper: createWrapper() },
        )
        await act(async () => { await result.current.sendMessage('did you get it') })
        await act(async () => { posts[0]!.reject(new Error('Failed to fetch')) })
        expect(row()).toMatchObject({ status: 'failed' })
        await act(async () => {
            ingestIncomingMessages(sid, [{
                id: 'server-echoed', localId, seq: 5, createdAt: 1_000, invokedAt: null,
                content: { role: 'user', content: { type: 'text', text: 'did you get it' } },
            } as DecryptedMessage])
        })
        await waitFor(() => expect(row()?.status).toBe('queued'))
        expect(listSends(sid)).toEqual([])
    })

    it('and a first send stopped on the wire is remembered as one sent once', async () => {
        const { posts, api } = holdingApi()
        const { result } = renderHook(
            () => useSendMessage(api, sid, { isActive: true }),
            { wrapper: createWrapper() },
        )
        await act(async () => { result.current.sendMessage('first and only') })
        expect(posts).toHaveLength(1)
        let stopped: 'dropped' | 'dropped-again' | 'aborted' | 'aborted-again' | false = false
        act(() => { stopped = result.current.cancelSending(localId) })
        expect(stopped).toBe('aborted')
        expect(listAbortedSends(sid)[0]).toMatchObject({ localId })
        expect(listAbortedSends(sid)[0]).not.toHaveProperty('again')
    })
})
