import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import { clearMessageWindow, getMessageWindowState, ingestIncomingMessages, markMessagesConsumed } from '@/lib/message-window-store'
import { getSendFailure, resetSendFailures } from '@/lib/sendFailures'
import { listSends, resetSendOutbox } from '@/lib/sendOutbox'
import { resetSendPipelines, useSendMessage } from './useSendMessage'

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
    return { posts, api: { sendMessage } as unknown as ApiClient }
}

const row = () => getMessageWindowState(sid).messages.find((message) => message.localId === localId) ?? null

describe('the hub echoing a row after its request failed (real window)', () => {
    beforeEach(() => {
        clearMessageWindow(sid)
        resetSendFailures()
        resetSendOutbox()
        resetSendPipelines()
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
})
