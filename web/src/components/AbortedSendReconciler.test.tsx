import { act, fireEvent, render, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import { clearMessageWindow, ingestIncomingMessages } from '@/lib/message-window-store'
import { forgetSendAborted, listAbortedSends, markSendAborted, resetAbortedSends } from '@/lib/abortedSends'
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

    describe('when the page goes away with a cancel still unsettled', () => {
        /** The page put behind other apps: what a phone does when the app is swiped away. */
        const visibility = (state: 'hidden' | 'visible') => {
            Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
            fireEvent(document, new Event('visibilitychange'))
        }
        afterEach(() => {
            Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
        })

        it('closed or reloaded: the hub is told of every one, whatever its chat', () => {
            mount()
            act(() => {
                markSendAborted('left-behind', 'one')
                markSendAborted('elsewhere', 'two')
            })
            mocks.cancelMessage.mockClear()
            fireEvent(window, new Event('pagehide'))
            // Each as the page's own request, not the user's hand.
            expect(mocks.cancelMessage.mock.calls.map((call) => [...call])).toEqual([['left-behind', 'one', { automatic: true }], ['elsewhere', 'two', { automatic: true }]])
        })

        it('put behind other apps: the same, at once — the page may get no other moment', () => {
            mount()
            act(() => { markSendAborted('left-behind', 'one') })
            mocks.cancelMessage.mockClear()
            visibility('hidden')
            expect(mocks.cancelMessage.mock.calls.map((call) => [...call])).toEqual([['left-behind', 'one', { automatic: true }]])
        })

        it('not when the page comes back, nor for a send already settled, nor when there is none', () => {
            mount()
            visibility('hidden')
            fireEvent(window, new Event('pagehide'))
            expect(mocks.cancelMessage).not.toHaveBeenCalled()
            act(() => { markSendAborted('left-behind', 'one') })
            mocks.cancelMessage.mockClear()
            visibility('visible')
            expect(mocks.cancelMessage).not.toHaveBeenCalled()
            act(() => { forgetSendAborted('left-behind', 'one') })
            mocks.cancelMessage.mockClear()
            visibility('hidden')
            fireEvent(window, new Event('pagehide'))
            expect(mocks.cancelMessage).not.toHaveBeenCalled()
        })

        it('settles nothing itself: the entry stays for the next opening, which tells the user how it went', () => {
            mount()
            act(() => { markSendAborted('left-behind', 'one') })
            fireEvent(window, new Event('pagehide'))
            expect(listAbortedSends('left-behind').map((entry) => entry.localId)).toEqual(['one'])
            expect(told()).toEqual([])
        })

        it('the request is out at once and is marked to outlive the page', () => {
            const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 'cancelled' }), { status: 200 }))
            vi.stubGlobal('fetch', fetchMock)
            try {
                const client = new ApiClient('test-token')
                const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
                const view = render(<QueryClientProvider client={queryClient}><AbortedSendReconciler api={client} timing={timing} /></QueryClientProvider>)
                act(() => { markSendAborted('left-behind', 'local-1') })
                fetchMock.mockClear()
                fireEvent(window, new Event('pagehide'))
                // Synchronously, before the page could be torn down: no answer is waited for first.
                expect(fetchMock).toHaveBeenCalledTimes(1)
                const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
                // Marked as the page's own on the way: the hub does not resolve by it a row it cannot make out.
                expect(String(url)).toMatch(/\/api\/sessions\/left-behind\/messages\/local-1\?automatic=1$/)
                expect(init).toMatchObject({ method: 'DELETE', keepalive: true })
                view.unmount()
            } finally {
                vi.unstubAllGlobals()
            }
        })
    })
})
