import { act, render, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import { clearMessageWindow, ingestIncomingMessages } from '@/lib/message-window-store'
import { listAbortedSends, markSendAborted, resetAbortedSends } from '@/lib/abortedSends'
import { AbortedSendReconciler } from './AbortedSendReconciler'

const mocks = vi.hoisted(() => ({ cancelMessage: vi.fn(), getQueuedState: vi.fn(), addToast: vi.fn() }))
const api = { cancelMessage: mocks.cancelMessage, getQueuedState: mocks.getQueuedState } as unknown as ApiClient
vi.mock('@/lib/use-translation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/lib/toast-context', () => ({ useToast: () => ({ addToast: mocks.addToast }) }))
/** What the user was told, in order. */
const told = () => mocks.addToast.mock.calls.map((call) => call[0].title)

const localId = 'local-cancelled'
const noSuchMessage = { queuedLocalIds: [], indeterminateLocalIds: [], invokedLocalMessages: [] }

function hubRow(invokedAt: number | null): DecryptedMessage {
    return {
        id: 'server-1', localId, seq: 4, createdAt: 1_000, invokedAt,
        content: { role: 'user', content: { type: 'text', text: 'never mind' } },
    } as DecryptedMessage
}

/** The real pace is seconds; these waits are a blink, so a test does not. */
const timing = { probeDelayMs: 20, probeAgainMs: [60] }

function mount() {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    return render(
        <QueryClientProvider client={client}>
            <AbortedSendReconciler api={api} timing={timing} />
        </QueryClientProvider>,
    )
}

describe('AbortedSendReconciler', () => {
    beforeEach(() => {
        resetAbortedSends()
        mocks.cancelMessage.mockReset()
        mocks.cancelMessage.mockResolvedValue({ status: 'cancelled', localId })
        mocks.getQueuedState.mockReset()
        mocks.getQueuedState.mockResolvedValue(noSuchMessage)
        mocks.addToast.mockReset()
    })
    afterEach(() => {
        resetAbortedSends()
        for (const id of ['left-behind', 'left-late', 'late-echo']) clearMessageWindow(id)
    })

    it('settles the cancelled sends of a chat the user is not in, and stops once nothing is left', async () => {
        const left = 'left-behind'
        // The hub is holding the message of a chat the user has left.
        mocks.getQueuedState.mockResolvedValue({ ...noSuchMessage, queuedLocalIds: [localId] })
        markSendAborted(left, localId)
        const view = mount()
        await waitFor(() => expect(mocks.getQueuedState).toHaveBeenCalledWith(left, [localId]))
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(left, localId, { automatic: true }))
        await waitFor(() => expect(listAbortedSends(left)).toEqual([]))
        expect(told()).toEqual(['queuedMessages.cancelled'])
        // Nothing is left to settle, so nothing is mounted to ask the hub again.
        expect(view.container.childNodes.length).toBe(0)
    })

    it('of a chat the user is not in, keeps asking about a send the hub had nothing of at first, and cancels it once it has', async () => {
        const left = 'left-late'
        // The hub was still working on the request; no echo will come for a chat nobody has open.
        mocks.getQueuedState
            .mockResolvedValueOnce(noSuchMessage)
            .mockResolvedValue({ ...noSuchMessage, queuedLocalIds: [localId] })
        markSendAborted(left, localId)
        mount()
        await waitFor(() => expect(mocks.getQueuedState).toHaveBeenCalledTimes(2))
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(left, localId, { automatic: true }))
        await waitFor(() => expect(listAbortedSends(left)).toEqual([]))
        expect(told()).toEqual(['queuedMessages.cancelPending', 'queuedMessages.cancelled'])
    })

    it('starts watching a session the moment one of its sends is cancelled, and keeps watching it', async () => {
        const left = 'late-echo'
        mount()
        expect(mocks.getQueuedState).not.toHaveBeenCalled()
        // A send is cancelled in flight: the ledger says so, and the session is watched from then on.
        act(() => { markSendAborted(left, localId) })
        await waitFor(() => expect(mocks.getQueuedState).toHaveBeenCalledWith(left, [localId]))
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelPending']))
        // The hub had the request after all, and the agent took the message: the echo turns up later.
        await act(async () => { ingestIncomingMessages(left, [hubRow(9_000)]) })
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelPending', 'queuedMessages.cancelTooLate']))
        expect(listAbortedSends(left)).toEqual([])
    })
})
