import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import {
    clearMessageWindow,
    getMessageWindowState,
    ingestIncomingMessages,
} from '@/lib/message-window-store'
import { ABORTED_SEND_MAX_AGE_MS, forgetSendAborted, isSendAborted, listAbortedSends, markSendAborted, resetAbortedSends } from '@/lib/abortedSends'
import { useAbortedSendReconciler } from './useAbortedSendReconciler'
import { keepSendAsFailed, keepStoppedSend } from './useSendMessage'
import { listSends, resetSendOutbox } from '@/lib/sendOutbox'
import { resetSendPipelines } from '@/hooks/mutations/useSendMessage'

const mocks = vi.hoisted(() => ({ cancelMessage: vi.fn(), getQueuedState: vi.fn(), addToast: vi.fn() }))
const api = { cancelMessage: mocks.cancelMessage, getQueuedState: mocks.getQueuedState } as unknown as ApiClient
vi.mock('@/lib/use-translation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/lib/toast-context', () => ({ useToast: () => ({ addToast: mocks.addToast }) }))
/** What the user was told, in order. */
const told = () => mocks.addToast.mock.calls.map((call) => call[0].title)

const sid = 'reconcile-session'
const localId = 'local-cancelled'
const noSuchMessage = { queuedLocalIds: [], indeterminateLocalIds: [], invokedLocalMessages: [] }

function hubRow(overrides: Partial<DecryptedMessage> = {}): DecryptedMessage {
    return {
        id: 'server-1', localId, seq: 4, createdAt: 1_000, invokedAt: null,
        content: { role: 'user', content: { type: 'text', text: 'never mind' } },
        ...overrides,
    } as DecryptedMessage
}

function mount(sessionId: string | null = sid, probeDelayMs = 20, probeAgainMs: readonly number[] = [60]) {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    // The real clock, and a probe that waits only a blink: the window paces its notifications by
    // the clock and an animation frame, which a fake clock only half owns.
    return renderHook(() => useAbortedSendReconciler(api, sessionId, { probeDelayMs, probeAgainMs }), {
        wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    })
}
const rowInWindow = () => rowInWindowOf(sid)
const rowInWindowOf = (sessionId: string) => getMessageWindowState(sessionId).messages.find((message) => message.localId === localId) ?? null
/** Lets the promises already started (a mutation, a probe) run to where they wait on nothing. */
async function settle(): Promise<void> {
    for (let i = 0; i < 20; i++) {
        await act(async () => { await Promise.resolve() })
    }
}

/** A cancel in flight whose echo has not come: the device's row is gone and the send is remembered. */
function cancelledInFlight(sessionId: string) {
    markSendAborted(sessionId, localId)
    clearMessageWindow(sessionId)
}

describe('useAbortedSendReconciler', () => {
    beforeEach(() => {
        resetAbortedSends()
        clearMessageWindow(sid)
        mocks.cancelMessage.mockReset()
        mocks.cancelMessage.mockResolvedValue({ status: 'cancelled', localId })
        mocks.getQueuedState.mockReset()
        mocks.getQueuedState.mockResolvedValue(noSuchMessage)
        mocks.addToast.mockReset()
        resetSendOutbox()
        resetSendPipelines()
    })
    afterEach(() => {
        resetAbortedSends()
        resetSendOutbox()
        resetSendPipelines()
        for (const id of [sid, 'probe-1', 'probe-2', 'probe-3', 'probe-4', 'probe-5', 'probe-6', 'probe-7', 'probe-8', 'probe-9']) clearMessageWindow(id)
        vi.useRealTimers()
    })

    it('cancels, for real, the row the hub kept of a send the user cancelled in flight', async () => {
        cancelledInFlight(sid)
        // Then the hub's echo turns up.
        ingestIncomingMessages(sid, [hubRow()])
        expect(rowInWindow()?.id).toBe('server-1')

        mount()
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-1', { automatic: true }))
        await waitFor(() => expect(rowInWindow()).toBeNull())
        expect(isSendAborted(sid, localId)).toBe(false)
    })

    it('tells the user how the cancel went', async () => {
        cancelledInFlight(sid)
        ingestIncomingMessages(sid, [hubRow()])
        mount()
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelled']))
    })

    it('goes on asking when the hub is slow to answer a cancel and then does not answer it', async () => {
        const s = 'probe-7'
        mocks.getQueuedState.mockResolvedValue({ ...noSuchMessage, queuedLocalIds: [localId] })
        // The first cancel hangs, and fails only after the next probe was due.
        let fail!: (error: Error) => void
        mocks.cancelMessage.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
        cancelledInFlight(s)
        mount(s, 20, [80])
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledTimes(1))
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 130)) })
        fail(new Error('offline'))
        // Asked again; this time answered: the row is cancelled and the user told how it went.
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledTimes(2), { timeout: 3_000 })
        await waitFor(() => expect(listAbortedSends(s)).toEqual([]))
        expect(told()).toEqual(['queuedMessages.cancelled'])
    })

    it('cancels a row that turns up while mounted', async () => {
        cancelledInFlight(sid)
        mount()
        await act(async () => { ingestIncomingMessages(sid, [hubRow()]) })
        // The window tells its readers on its next tick.
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-1', { automatic: true }))
        await waitFor(() => expect(rowInWindow()).toBeNull())
    })

    it('asks the hub by local id when no echo came, and cancels there what it is holding', async () => {
        const s = 'probe-1'
        mocks.getQueuedState.mockResolvedValue({ ...noSuchMessage, queuedLocalIds: [localId] })
        cancelledInFlight(s)
        mount(s)
        expect(mocks.getQueuedState).not.toHaveBeenCalled()
        await waitFor(() => expect(mocks.getQueuedState).toHaveBeenCalledWith(s, [localId]))
        // The hub knows a row by its local id as well as by its own.
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(s, localId, { automatic: true }))
        await waitFor(() => expect(listAbortedSends(s)).toEqual([]))
        expect(told()).toEqual(['queuedMessages.cancelled'])
    })

    it('tells the user when the hub says the agent already took the cancelled message', async () => {
        const s = 'probe-2'
        mocks.getQueuedState.mockResolvedValue({ ...noSuchMessage, invokedLocalMessages: [{ localId, invokedAt: 9_000 }] })
        cancelledInFlight(s)
        mount(s)
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelTooLate']))
        expect(mocks.cancelMessage).not.toHaveBeenCalled()
        expect(listAbortedSends(s)).toEqual([])
    })

    it('settles a cancel at once when the hub says the message was cancelled there before it arrived', async () => {
        const s = 'cancelled-before-arrival'
        mocks.getQueuedState.mockResolvedValue({ ...noSuchMessage, cancelledBeforeArrivalLocalIds: [localId] })
        cancelledInFlight(s)
        mount(s, 300)
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelled']))
        expect(isSendAborted(s, localId)).toBe(false)
        expect(listAbortedSends(s)).toEqual([])
        // Nothing left to ask of the hub: it said the message will not be had.
        expect(mocks.cancelMessage).not.toHaveBeenCalled()
    })

    /** A send stopped on the wire for an edit whose text was kept, as one not sent under a new id, with its failed row in the thread. */
    const keptForAnEdit = (sessionId: string): string => {
        const keptAs = keepStoppedSend(sessionId, localId, {
            id: localId, localId, createdAt: 1_000, invokedAt: null, scheduledAt: null, originalText: 'never mind',
            content: { role: 'user', content: { type: 'text', text: 'never mind', attachments: [] } },
        } as never)
        if (!keptAs || !keepSendAsFailed(keptAs)) throw new Error('nothing was kept')
        return keptAs
    }

    it('and a copy kept for an edit of the message goes when its row turns up already taken: the message went out, and nothing is left to retry', async () => {
        // Edit stopped the send on the wire and the hub could not be asked in time, so its text was kept as
        // one not sent. The request had reached the hub after all.
        markSendAborted(sid, localId)
        const keptAs = keptForAnEdit(sid)
        ingestIncomingMessages(sid, [hubRow({ invokedAt: 9_000 })])
        mount()
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelTooLate']))
        // The hub's row stays, as sent; the copy is gone, from the thread and from the outbox.
        expect(rowInWindow()?.invokedAt).toBe(9_000)
        expect(getMessageWindowState(sid).messages.some((message) => message.localId === keptAs)).toBe(false)
        expect(listSends(sid)).toEqual([])
    })

    it('and the same when it is the hub\'s word, by local id, that the agent took the message', async () => {
        const s = 'probe-2'
        mocks.getQueuedState.mockResolvedValue({ ...noSuchMessage, invokedLocalMessages: [{ localId, invokedAt: 9_000 }] })
        markSendAborted(s, localId)
        const keptAs = keptForAnEdit(s)
        // Its failed row is in the thread.
        expect(getMessageWindowState(s).messages.some((message) => message.localId === keptAs)).toBe(true)
        mount(s)
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelTooLate']))
        expect(getMessageWindowState(s).messages.some((message) => message.localId === keptAs)).toBe(false)
        expect(listSends(s)).toEqual([])
    })

    it('and a copy kept for an edit of the message goes when the hub, asked to cancel its row, says the agent took it', async () => {
        markSendAborted(sid, localId)
        keptForAnEdit(sid)
        // The hub's row is in the window, looking like one that waits; asked to cancel it, the hub says it was taken.
        ingestIncomingMessages(sid, [hubRow()])
        mocks.cancelMessage.mockResolvedValue({ status: 'invoked', message: { id: 'server-1', seq: 4, localId, content: {}, createdAt: 1_000, invokedAt: 9_000 } })
        mount()
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelTooLate']))
        expect(getMessageWindowState(sid).messages.some((message) => message.localId !== localId)).toBe(false)
        expect(listSends(sid)).toEqual([])
    })

    it('but not while the original is still unsettlled: a copy kept for an edit stays until the hub has said the message was taken', async () => {
        markSendAborted(sid, localId)
        keptForAnEdit(sid)
        mount()
        await settle()
        // Nothing is said of the cancel, and the copy is where it was.
        expect(told()).toEqual([])
        expect(listSends(sid).map((send) => send.keptFrom)).toEqual([localId])
    })

    it('asks nothing about a send that never left the device, though it is remembered', async () => {
        // A message typed behind another and dropped before it was posted is remembered only so that a
        // copy of it in another tab of this browser is not sent: there is nothing for the hub to say of it.
        markSendAborted(sid, localId, { neverLeft: true })
        mount()
        // Long enough for a probe to have gone out, had there been one.
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 150)) })
        expect(mocks.getQueuedState).not.toHaveBeenCalled()
        expect(mocks.cancelMessage).not.toHaveBeenCalled()
        expect(told()).toEqual([])
    })

    it('and says nothing of it when it expires: a send that never left had no cancel to confirm', async () => {
        const s = 'probe-9'
        markSendAborted(s, localId, { neverLeft: true })
        mount(s, 20, [40])
        // Ten minutes pass, and another send is cancelled meanwhile: that starts a pass, which finds the old entry expired.
        vi.setSystemTime(Date.now() + ABORTED_SEND_MAX_AGE_MS + 1)
        try {
            act(() => { markSendAborted(s, 'local-later') })
            await settle()
            expect(told()).not.toContain('queuedMessages.cancelUnconfirmed')
            expect(listAbortedSends(s).map((entry) => entry.localId)).toEqual(['local-later'])
        } finally {
            vi.useRealTimers()
        }
    })

    it('when the hub has nothing of it, says so and keeps watching for a late echo', async () => {
        const s = 'probe-3'
        mocks.getQueuedState.mockResolvedValue(noSuchMessage)
        cancelledInFlight(s)
        // The probe comes after the row's cancel is done: the entry is gone by then, so the
        // provisional word is not said beside the real one.
        mount(s, 300)
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelPending']))
        // On a slow line the request may still be on its way: if its echo turns up, it is cancelled.
        expect(listAbortedSends(s)).toHaveLength(1)
        await act(async () => { ingestIncomingMessages(s, [hubRow()]) })
        // The window tells its readers on its next tick.
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(s, 'server-1', { automatic: true }))
        await waitFor(() => expect(listAbortedSends(s)).toEqual([]))
        // And the first word is not repeated; the confirmation is said, once.
        expect(told()).toEqual(['queuedMessages.cancelPending', 'queuedMessages.cancelled'])
    })

    it('when the hub had nothing of it at first, asks again later, and cancels the row it then has', async () => {
        const s = 'probe-6'
        // The hub is still working on the request when first asked; it has the row the next time.
        mocks.getQueuedState
            .mockResolvedValueOnce(noSuchMessage)
            .mockResolvedValue({ ...noSuchMessage, queuedLocalIds: [localId] })
        cancelledInFlight(s)
        mount(s)
        await waitFor(() => expect(mocks.getQueuedState).toHaveBeenCalledTimes(2))
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(s, localId, { automatic: true }))
        await waitFor(() => expect(listAbortedSends(s)).toEqual([]))
        // The one word it was told is told once.
        expect(told()).toEqual(['queuedMessages.cancelPending', 'queuedMessages.cancelled'])
    })

    it('when the hub had nothing of it and the agent then takes the message, says so after its first word that the server had nothing of it', async () => {
        const s = 'probe-5b'
        mocks.getQueuedState
            .mockResolvedValueOnce(noSuchMessage)
            .mockResolvedValue({ ...noSuchMessage, invokedLocalMessages: [{ localId, invokedAt: 9_000 }] })
        cancelledInFlight(s)
        try {
            mount(s)
            await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelPending', 'queuedMessages.cancelTooLate']))
            expect(listAbortedSends(s)).toEqual([])
            // Asked of nothing but the message itself: told of the cancel by local id, as the page's own request.
            expect(mocks.cancelMessage).toHaveBeenCalledTimes(1)
            expect(mocks.cancelMessage).toHaveBeenCalledWith(s, localId, { automatic: true })        } finally {
            clearMessageWindow(s)
        }
    })

    it('keeps asking at the slow pace for as long as the entry lasts: the hub may be a while over it', async () => {
        const s = 'probe-7'
        mocks.getQueuedState.mockResolvedValue(noSuchMessage)
        cancelledInFlight(s)
        mount(s, 20, [40, 50, 60, 70])
        // Once at once, then four more times at the slow pace: it is not given up on after three.
        await waitFor(() => expect(mocks.getQueuedState).toHaveBeenCalledTimes(5))
        expect(told()).toEqual(['queuedMessages.cancelPending'])
    })

    it('says the cancel was never confirmed when an entry expires with the hub not heard from', async () => {
        const s = 'probe-8'
        // The hub is down throughout: said at the first question, and once.
        mocks.getQueuedState.mockRejectedValue(new Error('offline'))
        cancelledInFlight(s)
        mount(s, 20, [40])
        await waitFor(() => expect(mocks.getQueuedState).toHaveBeenCalledTimes(3))
        expect(told()).toEqual(['queuedMessages.cancelNotReached'])
        // Ten minutes pass.
        vi.setSystemTime(Date.now() + ABORTED_SEND_MAX_AGE_MS + 1)
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelNotReached', 'queuedMessages.cancelUnconfirmed']))
        expect(listAbortedSends(s)).toEqual([])
    })

    it('lets "cancelled" stand when the hub had nothing of it but took the cancel, once the entry expires', async () => {
        const s = 'probe-9'
        mocks.getQueuedState.mockResolvedValue(noSuchMessage)
        cancelledInFlight(s)
        mount(s, 20, [40])
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelPending']))
        // Asked of nothing but the message, the page told the hub of the cancel, and the hub took it.
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(s, localId, { automatic: true }))
        vi.setSystemTime(Date.now() + ABORTED_SEND_MAX_AGE_MS + 1)
        await act(async () => { ingestIncomingMessages(s, []) })
        await settle()
        expect(told()).toEqual(['queuedMessages.cancelPending'])
        expect(listAbortedSends(s)).toEqual([])
    })

    it('when the hub had nothing of it and never took the cancel either, tells at the end that the cancel was never confirmed', async () => {
        const s = 'probe-11'
        // Every question is answered with "nothing", and every telling of the cancel is lost on the way.
        mocks.getQueuedState.mockResolvedValue(noSuchMessage)
        mocks.cancelMessage.mockRejectedValue(new Error('offline'))
        cancelledInFlight(s)
        mount(s, 20, [40])
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelPending']))
        vi.setSystemTime(Date.now() + ABORTED_SEND_MAX_AGE_MS + 1)
        // Ten minutes pass; the next question is the last.
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelPending', 'queuedMessages.cancelUnconfirmed']))
        expect(listAbortedSends(s)).toEqual([])
    })

    it('when the hub does not answer, says that it could not be reached — claiming nothing of the cancel — and asks again until it does', async () => {
        const s = 'probe-4'
        mocks.getQueuedState.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(noSuchMessage)
        cancelledInFlight(s)
        mount(s, 300)
        await waitFor(() => expect(mocks.getQueuedState).toHaveBeenCalled())
        await settle()
        // Nothing is claimed of the cancel before the hub has said; only that the server was not reached.
        expect(told()).toEqual(['queuedMessages.cancelNotReached'])
        expect(listAbortedSends(s)).toHaveLength(1)
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelNotReached', 'queuedMessages.cancelPending']))
        expect(mocks.getQueuedState).toHaveBeenCalledTimes(2)
    })

    it('does not ask the hub about a row the agent already took, and lets it read as sent', async () => {
        markSendAborted(sid, localId)
        ingestIncomingMessages(sid, [hubRow({ invokedAt: 9_000 })])
        mount()
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelTooLate']))
        expect(mocks.cancelMessage).not.toHaveBeenCalled()
        expect(isSendAborted(sid, localId)).toBe(false)
        expect(rowInWindow()?.invokedAt).toBe(9_000)
    })

    it('lets a row the agent took first read as sent when its echo arrives while mounted', async () => {
        cancelledInFlight(sid)
        mount()
        // The hub had the request after all, and the agent took the message: the echo turns up now.
        await act(async () => { ingestIncomingMessages(sid, [hubRow({ invokedAt: 9_000 })]) })
        // The window tells its readers on its next tick.
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelTooLate']))
        expect(isSendAborted(sid, localId)).toBe(false)
        expect(mocks.cancelMessage).not.toHaveBeenCalled()
        expect(rowInWindow()?.invokedAt).toBe(9_000)
        // Nothing is left to ask the hub about.
        expect(mocks.getQueuedState).not.toHaveBeenCalled()
    })

    it('when the hub had nothing of it at first and its echo then shows the agent took it, says so', async () => {
        const s = 'probe-5'
        mocks.getQueuedState.mockResolvedValue(noSuchMessage)
        cancelledInFlight(s)
        mount(s)
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelPending']))
        await act(async () => { ingestIncomingMessages(s, [hubRow({ invokedAt: 9_000 })]) })
        // The first notice was the hub's first word, not its last: the message went out after all.
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelPending', 'queuedMessages.cancelTooLate']))
        expect(listAbortedSends(s)).toEqual([])
        // Told again of the cancel at each question the hub had nothing: by local id, and by nothing else.
        expect(mocks.cancelMessage.mock.calls.length).toBeGreaterThan(0)
        expect(mocks.cancelMessage.mock.calls.every(([session, id]) => session === s && id === localId)).toBe(true)
    })

    it('tells the hub again of a send it has neither a row nor a cancel of, until it says it remembers', async () => {
        // The cancel the page sent first did not reach the hub. Asked, the hub has nothing of the message and
        // no cancel of it either: it is told again at once, so that the message is not taken in should its
        // request land before the next question.
        const s = 'probe-10'
        mocks.getQueuedState
            .mockResolvedValueOnce(noSuchMessage)
            .mockResolvedValueOnce(noSuchMessage)
            .mockResolvedValue({ ...noSuchMessage, cancelledBeforeArrivalLocalIds: [localId] })
        mocks.cancelMessage.mockRejectedValueOnce(new Error('offline'))
        cancelledInFlight(s)
        mount(s, 20, [40])
        await waitFor(() => expect(mocks.getQueuedState).toHaveBeenCalledTimes(1))
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledTimes(1))
        expect(mocks.cancelMessage).toHaveBeenLastCalledWith(s, localId, { automatic: true })
        expect(listAbortedSends(s)).toHaveLength(1)
        // That one was not answered: the next question tells the hub again.
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledTimes(2))
        // And once the hub says it remembers the cancel, it is settled and the hub is left alone.
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelPending', 'queuedMessages.cancelled']))
        expect(listAbortedSends(s)).toEqual([])
        expect(mocks.cancelMessage).toHaveBeenCalledTimes(2)    })

    it('waits while the window only holds the device’s own copy', async () => {
        markSendAborted(sid, localId)
        ingestIncomingMessages(sid, [hubRow({ id: localId })])
        mount()
        await settle()
        expect(mocks.cancelMessage).not.toHaveBeenCalled()
        expect(isSendAborted(sid, localId)).toBe(true)
    })

    it('when the hub says it remembers the cancel, takes the device’s own copy of the row away with the entry', async () => {
        // The page was reloaded within a breath of the cancel: the window it comes back with was stored just
        // before, and still holds the device's own copy. The hub has no row, so no cancel of a row would carry
        // it away, and it would wait there for an agent that is never given it.
        const s = 'own-copy'
        try {
            mocks.getQueuedState.mockResolvedValue({ ...noSuchMessage, cancelledBeforeArrivalLocalIds: [localId] })
            markSendAborted(s, localId)
            ingestIncomingMessages(s, [hubRow({ id: localId })])
            mount(s, 20, [40])
            await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelled']))
            expect(listAbortedSends(s)).toEqual([])
            await waitFor(() => expect(getMessageWindowState(s).messages.some((message) => message.localId === localId)).toBe(false))
        } finally {
            clearMessageWindow(s)
        }
    })

    it('and a row of the hub’s that is still in the window when that word comes', async () => {
        // The hub's word is that the message will not be had: no row of it is one the agent is waiting for.
        const s = 'hub-copy'
        try {
            let answer!: (value: unknown) => void
            mocks.getQueuedState.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
            markSendAborted(s, localId)
            mount(s, 20, [40])
            await waitFor(() => expect(mocks.getQueuedState).toHaveBeenCalled())
            // The row turns up, and the hub's answer comes, before the window tells its readers.
            await act(async () => {
                ingestIncomingMessages(s, [hubRow()])
                answer({ ...noSuchMessage, cancelledBeforeArrivalLocalIds: [localId] })
            })
            await waitFor(() => expect(rowInWindowOf(s)).toBeNull())
            expect(told()).toEqual(['queuedMessages.cancelled'])
            expect(listAbortedSends(s)).toEqual([])
        } finally {
            clearMessageWindow(s)
        }
    })

    it('when the request to cancel a row in the window does not reach the hub, keeps the entry, says so, and asks again later', async () => {
        // The row is back in the window, where asking for it again would only fail again at once: the
        // cancel is the questions' now, each after a longer wait, until the hub answers for it.
        let offline = true
        const down = () => (offline ? Promise.reject(new Error('offline')) : Promise.resolve({ status: 'cancelled', localId }))
        mocks.cancelMessage.mockImplementation(down)
        mocks.getQueuedState.mockImplementation(down)
        markSendAborted(sid, localId)
        ingestIncomingMessages(sid, [hubRow()])
        mount(sid, 20, [40])
        // The hub could not be asked at all: said at the first question…
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelNotReached']))
        // …and said once, though the row's cancel fails after it too.
        await waitFor(() => expect(mocks.cancelMessage.mock.calls.some(([session, id]) => id === 'server-1')).toBe(true))
        expect(told()).toEqual(['queuedMessages.cancelNotReached'])
        // Not settled, and not said to be still there: the hub has not said anything.
        expect(listAbortedSends(sid)).toHaveLength(1)
        expect(rowInWindow()?.id).toBe('server-1')
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 120)) })
        // Asked for from the window once only, be the request never so quick to fail.
        expect(mocks.cancelMessage.mock.calls.filter(([session, id]) => id === 'server-1')).toHaveLength(1)
        expect(mocks.getQueuedState.mock.calls.length).toBeGreaterThan(1)
        // The line is back: a question finds that the hub has the row, the cancel goes through, and it is told.
        mocks.getQueuedState.mockResolvedValue({ ...noSuchMessage, queuedLocalIds: [localId] })
        offline = false
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelNotReached', 'queuedMessages.cancelled']))
        expect(listAbortedSends(sid)).toEqual([])
    })

    it('says so when the hub could not cancel it, and the row comes back for another try', async () => {
        mocks.cancelMessage.mockResolvedValue({ status: 'busy', localId })
        markSendAborted(sid, localId)
        ingestIncomingMessages(sid, [hubRow()])
        mount()
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelFailed']))
        expect(rowInWindow()).not.toBeNull()
        expect(isSendAborted(sid, localId)).toBe(false)
    })

    it('and a row the hub cannot make out is left as it is, for the user to resolve: a request of the page’s own does not force it away', async () => {
        // Asked by the user, such a row is dismissed (#1839). The page asks on its own here, and the hub
        // keeps its answer that it cannot tell whether the message was delivered: the row stays, with the
        // user's own retry and discard, and the user is told the cancel did not go through.
        mocks.getQueuedState.mockResolvedValue({ ...noSuchMessage, indeterminateLocalIds: [localId] })
        mocks.cancelMessage.mockResolvedValue({ status: 'busy', localId })
        markSendAborted(sid, localId)
        ingestIncomingMessages(sid, [hubRow({ deliveryState: 'indeterminate' })])
        mount()
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelFailed']))
        expect(rowInWindow()).toMatchObject({ id: 'server-1', deliveryState: 'indeterminate' })
        expect(rowInWindow()?.queueDismissed).not.toBe(true)
        // Nothing is left to ask: the row is the user's now.
        expect(listAbortedSends(sid)).toEqual([])
        expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-1', { automatic: true })
    })

    it('lets a row the agent took first read as sent', async () => {
        mocks.cancelMessage.mockResolvedValue({
            status: 'invoked',
            message: { id: 'server-1', seq: null, localId, content: {}, createdAt: 1, invokedAt: 9_500 },
        })
        markSendAborted(sid, localId)
        ingestIncomingMessages(sid, [hubRow()])
        mount()
        await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelTooLate']))
        expect(isSendAborted(sid, localId)).toBe(false)
        expect(rowInWindow()).toMatchObject({ status: 'sent', invokedAt: 9_500 })
    })

    it('does not repeat a cancel that is already on its way', async () => {
        let settleCancel!: (value: unknown) => void
        mocks.cancelMessage.mockImplementation(() => new Promise((resolve) => { settleCancel = resolve }))
        markSendAborted(sid, localId)
        ingestIncomingMessages(sid, [hubRow()])
        mount()
        // Store notifications while the DELETE is in flight must not send a second one.
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledTimes(1))
        await act(async () => {
            ingestIncomingMessages(sid, [{ ...hubRow(), id: 'unrelated', localId: 'local-unrelated' } as DecryptedMessage])
            await Promise.resolve()
        })
        await settle()
        expect(mocks.cancelMessage).toHaveBeenCalledTimes(1)
        await act(async () => { settleCancel({ status: 'cancelled', localId }) })
        await waitFor(() => expect(listAbortedSends(sid)).toEqual([]))
        expect(mocks.cancelMessage).toHaveBeenCalledTimes(1)
    })

    it('for a message sent again, the hub’s answer for one row is not the end: the entry stays without another word, and the row that lands later is cancelled too', async () => {
        // The first request reached the hub, and its row is there; the retry is still being translated there,
        // so it is no row yet. Cancelling the first row used to settle the entry, and the retry went out.
        const s = 'sent-again'
        try {
            markSendAborted(s, localId, { again: true })
            const held = { ...noSuchMessage, queuedLocalIds: [localId] }
            mocks.getQueuedState
                .mockResolvedValueOnce(held)
                .mockResolvedValueOnce(noSuchMessage)
                .mockResolvedValueOnce(held)
                .mockResolvedValue(noSuchMessage)
            mount(s, 20, [40])
            await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledTimes(1))
            await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelled']))
            // Not settled with that row: the retry may still land.
            expect(listAbortedSends(s)).toHaveLength(1)
            // It lands; it is cancelled, and that is not told again, nor is the nothing there was in between.
            // (The page is told again by local id at its questions while the hub has nothing: the cancels of the row are counted.)            await waitFor(() => expect(mocks.cancelMessage.mock.calls.filter(([session, id]) => session === s && id === localId).length).toBeGreaterThanOrEqual(2))
            expect(told()).toEqual(['queuedMessages.cancelled'])
            expect(listAbortedSends(s)).toHaveLength(1)
        } finally {
            clearMessageWindow(s)
        }
    })

    it('and a row of it that turns up in the window after the hub had answered for the first is cancelled too', async () => {
        const s = 'sent-again-window'
        try {
            markSendAborted(s, localId, { again: true })
            mount(s, 300)
            await act(async () => { ingestIncomingMessages(s, [hubRow()]) })
            await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(s, 'server-1', { automatic: true }))
            await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelled']))
            expect(listAbortedSends(s)).toHaveLength(1)
            await act(async () => { ingestIncomingMessages(s, [hubRow({ id: 'server-2' })]) })
            // (On a hub that remembers cancels the page is told again by local id at its questions: count the rows.)
            await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(s, 'server-2', { automatic: true }))
            expect(told()).toEqual(['queuedMessages.cancelled'])
        } finally {
            clearMessageWindow(s)
        }
    })

    it('and when the hub says the agent took it, goes on watching without telling again, and is not reported as never confirmed', async () => {
        const s = 'sent-again-taken'
        try {
            markSendAborted(s, localId, { again: true })
            mocks.getQueuedState.mockResolvedValue({ ...noSuchMessage, invokedLocalMessages: [{ localId, invokedAt: 9_000 }] })
            mount(s, 20, [40])
            await waitFor(() => expect(told()).toEqual(['queuedMessages.cancelTooLate']))
            expect(listAbortedSends(s)).toHaveLength(1)
            // Asked again, and told nothing new. (How many times depends on how fast the machine is.)
            await waitFor(() => expect(mocks.getQueuedState.mock.calls.length).toBeGreaterThanOrEqual(3))
            expect(told()).toEqual(['queuedMessages.cancelTooLate'])
            // Ten minutes pass: it goes, without a word over what was told.
            vi.setSystemTime(Date.now() + ABORTED_SEND_MAX_AGE_MS + 1)
            await act(async () => { ingestIncomingMessages(s, []) })
            await settle()
            expect(told()).toEqual(['queuedMessages.cancelTooLate'])
            expect(listAbortedSends(s)).toEqual([])
        } finally {
            clearMessageWindow(s)
        }
    })

    it('leaves the rows of another session alone', async () => {
        const other = 'other-session'
        try {
            markSendAborted(other, localId)
            ingestIncomingMessages(sid, [hubRow()])
            mount()
            await settle()
            expect(mocks.cancelMessage).not.toHaveBeenCalled()
            expect(isSendAborted(other, localId)).toBe(true)
        } finally {
            forgetSendAborted(other, localId)
        }
    })
})
