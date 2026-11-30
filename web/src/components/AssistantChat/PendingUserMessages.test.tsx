import type { ReactNode } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import type { PendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import {
    appendOptimisticMessage,
    clearMessageWindow,
    getMessageWindowState,
    ingestIncomingMessages,
    markMessagesConsumed,
    removeOptimisticMessage,
    updateMessageStatus,
} from '@/lib/message-window-store'
import { isSendAborted, listAbortedSends, markSendAborted, resetAbortedSends } from '@/lib/abortedSends'
import { listSends, resetSendOutbox } from '@/lib/sendOutbox'
import { resetSendPipelines, sendIsAwaitingCancel } from '@/hooks/mutations/useSendMessage'
import { QueuedMessageActionsProvider } from './queuedMessageActions'
import { HappyChatProvider } from '@/components/AssistantChat/context'
import type { HappyChatContextValue } from '@/components/AssistantChat/context'
import { PendingUserMessages } from './PendingUserMessages'

const mocks = vi.hoisted(() => ({
    composerText: '',
    composerAttachments: [] as { id: string }[],
    composerSetText: vi.fn(),
    addToast: vi.fn(),
    cancelMessage: vi.fn(),
    attachments: vi.fn(),
}))
vi.mock('@assistant-ui/react', () => ({
    useAui: () => ({
        composer: () => ({ getState: () => ({ text: mocks.composerText, attachments: mocks.composerAttachments }), setText: mocks.composerSetText }),
    }),
    useAuiState: () => '',
}))
// The key stands in for the sentence; what a sentence is given to say is shown after it.
vi.mock('@/lib/use-translation', () => ({ useTranslation: () => ({ t: (key: string, params?: Record<string, unknown>) => (params ? `${key} ${JSON.stringify(params)}` : key) }) }))
vi.mock('@/lib/toast-context', () => ({ useToast: () => ({ addToast: mocks.addToast }) }))
vi.mock('./messages/MessageAttachments', () => ({
    MessageAttachments: (props: { attachments: { filename: string }[] }) => (
        <div data-testid="attachments">{props.attachments.map((attachment) => attachment.filename).join(',')}</div>
    ),
}))
vi.mock('@/components/LazyRainbowText', () => ({
    LazyRainbowText: ({ text }: { text: string }) => <span>{text}</span>,
}))

const sid = 'outbox-session'
const api = { cancelMessage: mocks.cancelMessage } as unknown as ApiClient

type Options = {
    agentBusy?: boolean
    pendingSchedule?: PendingSchedule | null
    onCancelSending?: (localId: string) => 'dropped' | 'dropped-again' | 'aborted' | 'aborted-again' | false
    onEdit?: (params: { text: string; pendingSchedule: PendingSchedule | null }) => void
}

function mount(options: Options = {}) {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    const view = (next: Options) => (
        <QueryClientProvider client={client}>
            <QueuedMessageActionsProvider api={api} sessionId={sid} pendingSchedule={next.pendingSchedule ?? null} pendingScheduleRevision={0} onEdit={next.onEdit} onCancelSending={next.onCancelSending}>
                {/* The rows sit in the thread's own list, after the thread's messages. */}
                <div className="happy-thread-messages flex flex-col gap-3">
                    <div data-hapi-message-role="assistant">the answer so far</div>
                    <PendingUserMessages sessionId={sid} agentBusy={next.agentBusy ?? false} />
                </div>
            </QueuedMessageActionsProvider>
        </QueryClientProvider>
    )
    const result = render(view(options))
    return { ...result, show: (next: Options) => result.rerender(view(next)) }
}

/** Wraps the rows in a thread context; only `inputTranslationEnabled` is read by a pending row. */
function withChat(inputTranslationEnabled: boolean | undefined, children: ReactNode) {
    const value = { api, sessionId: sid, inputTranslationEnabled } as unknown as HappyChatContextValue
    return <QueryClientProvider client={new QueryClient()}><HappyChatProvider value={value}>{children}</HappyChatProvider></QueryClientProvider>
}

function userRow(id: string, localId: string, text: string, overrides: Partial<DecryptedMessage> = {}): DecryptedMessage {
    return {
        id, localId, seq: 3, createdAt: 1_000, invokedAt: null, scheduledAt: null,
        content: { role: 'user', content: { type: 'text', text } },
        ...overrides,
    } as DecryptedMessage
}
const serverRow = (text = 'take this', localId = 'local-1') => userRow('server-1', localId, text)
/** What useSendMessage does for a retry that was only waiting here: the cancel is remembered, as one of a message sent again. */
const stoppedWaitingRetry = () => vi.fn((): 'dropped-again' => {
    markSendAborted(sid, 'local-1', { again: true })
    return 'dropped-again'
})
/** Still remembered, with what the hub said of its row: it goes on being watched. */
const stillWatchedAs = (word: 'cancelled' | 'taken') => [expect.objectContaining({ localId: 'local-1', again: true, word })]
const waitingRows = () => [...document.querySelectorAll('[data-hapi-pending-row]')]
const row = (text: string) => within(screen.getByText(text).closest('[data-hapi-pending-row]')!)
const statusOf = (text: string) => row(text).getByTestId('user-send-status')
/** What the rows say, top to bottom. */
const textsOf = () => waitingRows().map((waiting) => waiting.textContent)

describe('PendingUserMessages', () => {
    beforeEach(() => {
        mocks.composerText = ''
        mocks.composerAttachments = []
        mocks.composerSetText.mockReset()
        mocks.addToast.mockReset()
        mocks.cancelMessage.mockReset()
        mocks.cancelMessage.mockResolvedValue({ status: 'cancelled', localId: 'local-1' })
        clearMessageWindow(sid)
        resetAbortedSends()
        resetSendOutbox()
        resetSendPipelines()
    })
    afterEach(() => {
        clearMessageWindow(sid)
        resetAbortedSends()
        resetSendOutbox()
        resetSendPipelines()
    })

    it('draws a message the agent does not have yet as the last row of the list, right-aligned like any bubble', () => {
        ingestIncomingMessages(sid, [serverRow()])
        mount()
        const rows = waitingRows()
        expect(rows).toHaveLength(1)
        const list = document.querySelector('.happy-thread-messages')!
        expect(list.lastElementChild).toBe(rows[0])
        expect(rows[0]).toHaveAttribute('data-hapi-message-role', 'user')
        expect(rows[0]!.querySelector('.happy-user-bubble')).toHaveTextContent('take this')
        expect(rows[0]!.querySelector('.happy-user-bubble')!.className).toContain('ml-auto')
    })

    it('says it is sending while the agent is free to take it, and waiting once the agent is busy', () => {
        ingestIncomingMessages(sid, [serverRow()])
        const view = mount()
        expect(statusOf('take this')).toHaveAttribute('data-phase', 'sending')
        expect(statusOf('take this')).toHaveTextContent('queuedMessages.sending')

        view.show({ agentBusy: true })
        expect(statusOf('take this')).toHaveAttribute('data-phase', 'waiting')
        expect(statusOf('take this')).toHaveTextContent('queuedMessages.waiting')
    })

    it('leaves out what is not on its way to the agent', () => {
        const later = Date.now() + 60 * 60_000
        ingestIncomingMessages(sid, [
            { ...serverRow('scheduled for later', 'local-later'), scheduledAt: later },
            { ...serverRow('dismissed', 'local-dismissed'), queueDismissed: true },
            { ...serverRow('already taken', 'local-taken'), invokedAt: 5 },
        ])
        markSendAborted(sid, 'local-cancelled')
        ingestIncomingMessages(sid, [serverRow('cancelled in flight', 'local-cancelled')])
        mount()
        expect(waitingRows()).toHaveLength(0)
        expect(screen.queryByText('scheduled for later')).toBeNull()
        expect(screen.queryByText('dismissed')).toBeNull()
        expect(screen.queryByText('already taken')).toBeNull()
        expect(screen.queryByText('cancelled in flight')).toBeNull()
    })

    it('stops drawing a message the moment the agent takes it', async () => {
        ingestIncomingMessages(sid, [serverRow()])
        mount()
        expect(waitingRows()).toHaveLength(1)
        act(() => { markMessagesConsumed(sid, ['local-1'], 9_000) })
        // The window tells its readers on its next tick.
        await waitFor(() => expect(waitingRows()).toHaveLength(0))
        expect(screen.queryByText('take this')).toBeNull()
        expect(getMessageWindowState(sid).messages.find((message) => message.localId === 'local-1')?.invokedAt).toBe(9_000)
    })

    it('draws a scheduled message once its time has come', async () => {
        ingestIncomingMessages(sid, [{ ...serverRow('due in a moment', 'local-due'), scheduledAt: Date.now() + 250 }])
        mount()
        expect(waitingRows()).toHaveLength(0)
        await waitFor(() => expect(waitingRows()).toHaveLength(1), { timeout: 3_000 })
        expect(screen.getByText('due in a moment')).toBeTruthy()
    })

    it('marks a message that arrives while nothing else is waiting: that is what the thread animates', () => {
        const view = mount()
        act(() => {
            appendOptimisticMessage(sid, userRow('local-new', 'local-new', 'just sent', { seq: null, createdAt: 2_000, status: 'sending', originalText: 'just sent' }))
        })
        expect(waitingRows()).toHaveLength(1)
        expect(waitingRows()[0]).toHaveAttribute('data-hapi-local-send', 'true')
        // The mark is the row's for as long as it is drawn, whatever makes it draw again: the thread
        // plays the entrance once per row (HappyThread).
        view.show({ agentBusy: true })
        expect(waitingRows()[0]).toHaveAttribute('data-hapi-local-send', 'true')
    })

    it('does not mark, and so does not animate, what was already waiting when the conversation opened', () => {
        ingestIncomingMessages(sid, [serverRow('was already waiting')])
        mount()
        expect(waitingRows()[0]).not.toHaveAttribute('data-hapi-local-send')
    })

    it('does not animate a row a second time when a refused cancel puts it back', async () => {
        mocks.cancelMessage.mockRejectedValue(new Error('offline'))
        mount()
        act(() => {
            appendOptimisticMessage(sid, userRow('local-new', 'local-new', 'just sent', { seq: null, createdAt: 2_000, status: 'sending', originalText: 'just sent' }))
        })
        expect(waitingRows()[0]).toHaveAttribute('data-hapi-local-send', 'true')
        // The hub's copy takes the place of this device's, and the request settles; then the user
        // cancels, and the hub cannot.
        act(() => { ingestIncomingMessages(sid, [userRow('server-2', 'local-new', 'just sent', { seq: 5 })]) })
        act(() => { updateMessageStatus(sid, 'local-new', 'queued') })
        await waitFor(() => expect(row('just sent').getByRole('button', { name: 'queuedMessages.cancel' })).toBeEnabled())
        fireEvent.click(row('just sent').getByRole('button', { name: 'queuedMessages.cancel' }))
        await waitFor(() => expect(waitingRows()).toHaveLength(0))
        await waitFor(() => expect(waitingRows()).toHaveLength(1))
        expect(waitingRows()[0]).not.toHaveAttribute('data-hapi-local-send')
    })

    it('draws every message waiting for the agent, in the order it takes them: the first on its way, the rest with their place in the line', () => {
        ingestIncomingMessages(sid, [
            { ...serverRow('second', 'local-b'), createdAt: 2_000, seq: 4 },
            { ...serverRow('third', 'local-c'), createdAt: 3_000, seq: 5 },
            { ...serverRow('first', 'local-a'), createdAt: 1_000, seq: 3 },
        ])
        mount()
        expect(textsOf()).toEqual([
            expect.stringContaining('first'),
            expect.stringContaining('second'),
            expect.stringContaining('third'),
        ])
        expect(statusOf('first')).toHaveAttribute('data-phase', 'sending')
        expect(statusOf('first')).toHaveTextContent('queuedMessages.sending')
        for (const [text, position] of [['second', 2], ['third', 3]] as const) {
            expect(waitingRows()[position - 1]).toHaveAttribute('data-hapi-send-phase', 'waiting')
            expect(statusOf(text)).toHaveAttribute('data-phase', 'waiting')
            expect(statusOf(text)).toHaveTextContent(`queuedMessages.queuedPosition {"position":${position}}`)
            // It waits; nothing is turning.
            expect(statusOf(text).querySelector('.animate-spin')).toBeNull()
        }
        // Each keeps its own buttons.
        for (const name of ['queuedMessages.edit', 'queuedMessages.cancel']) {
            expect(row('third').getByRole('button', { name })).toBeEnabled()
        }
    })

    it('while the agent is working, draws them all the same: the first waits for the agent, the rest for their turn', () => {
        ingestIncomingMessages(sid, [serverRow('first', 'local-a'), { ...serverRow('second', 'local-b'), createdAt: 2_000, seq: 4 }])
        mount({ agentBusy: true })
        expect(waitingRows()).toHaveLength(2)
        expect(statusOf('first')).toHaveAttribute('data-phase', 'waiting')
        expect(statusOf('first')).toHaveTextContent('queuedMessages.waiting')
        expect(statusOf('second')).toHaveTextContent('queuedMessages.queuedPosition {"position":2}')
    })

    it('moves each row up a place as the one before it is taken, and none of them arrives then', async () => {
        ingestIncomingMessages(sid, [serverRow('first', 'local-a'), { ...serverRow('second', 'local-b'), createdAt: 2_000, seq: 4 }])
        const view = mount({ agentBusy: true })
        expect(statusOf('second')).toHaveTextContent('queuedMessages.queuedPosition {"position":2}')
        // The agent takes the first and starts on it; the second is now next, and waits for that turn.
        act(() => { markMessagesConsumed(sid, ['local-a'], 9_000) })
        await waitFor(() => expect(screen.queryByText('first')).toBeNull())
        expect(waitingRows()).toHaveLength(1)
        expect(statusOf('second')).toHaveTextContent('queuedMessages.waiting')
        // It was drawn already: it does not arrive a second time.
        expect(waitingRows()[0]).not.toHaveAttribute('data-hapi-local-send')
        // That turn over, the second is on its way.
        view.show({ agentBusy: false })
        expect(statusOf('second')).toHaveAttribute('data-phase', 'sending')
    })

    it('keeps the first ahead of the second typed behind it, whatever time the hub stamps on the first', () => {
        const view = mount()
        act(() => {
            appendOptimisticMessage(sid, userRow('local-a', 'local-a', 'first', { seq: null, createdAt: 1_000, status: 'sending', originalText: 'first' }))
        })
        act(() => {
            appendOptimisticMessage(sid, userRow('local-b', 'local-b', 'second', { seq: null, createdAt: 2_000, status: 'sending', originalText: 'second' }))
        })
        expect(textsOf()).toEqual([expect.stringContaining('first'), expect.stringContaining('second')])
        expect(statusOf('second')).toHaveTextContent('queuedMessages.queuedPosition {"position":2}')
        // Only the second is new to this commit: it is the one that arrives.
        expect(waitingRows()[1]).toHaveAttribute('data-hapi-local-send', 'true')

        // The hub's copy of the first takes over from this device's. Its request was on its way
        // while the second was typed, so the hub's clock says it is the newer.
        act(() => { ingestIncomingMessages(sid, [userRow('server-a', 'local-a', 'first', { seq: 7, createdAt: 9_000 })]) })
        view.show({ agentBusy: true })
        expect(textsOf()).toEqual([expect.stringContaining('first'), expect.stringContaining('second')])
        expect(statusOf('second')).toHaveTextContent('queuedMessages.queuedPosition {"position":2}')
        // Taken together, they leave together.
        act(() => { markMessagesConsumed(sid, ['local-a', 'local-b'], 9_500) })
        view.show({ agentBusy: true })
        expect(waitingRows()).toHaveLength(0)
    })

    it('keeps a message the hub has answered but not yet echoed ahead of the one typed behind it', () => {
        // Two sent in a row behind a slow one. The first request is answered — its entry in the outbox goes —
        // and the hub's echo lands a moment later; meanwhile the row is still this device's own, with no
        // sequence number. It is ahead of the second all the same: the hub took it first.
        const view = mount({ agentBusy: true })
        act(() => {
            appendOptimisticMessage(sid, userRow('local-a', 'local-a', 'first, answered', { seq: null, createdAt: 1_000, status: 'sending', originalText: 'first' }))
        })
        act(() => {
            appendOptimisticMessage(sid, userRow('local-b', 'local-b', 'second, on its way', { seq: null, createdAt: 2_000, status: 'sending', originalText: 'second' }))
        })
        act(() => { updateMessageStatus(sid, 'local-a', 'queued') })
        view.show({ agentBusy: true })
        expect(textsOf()).toEqual([expect.stringContaining('first, answered'), expect.stringContaining('second, on its way')])
        expect(statusOf('first, answered')).toHaveTextContent('queuedMessages.waiting')
        expect(statusOf('second, on its way')).toHaveTextContent('queuedMessages.queuedPosition {"position":2}')
    })

    it('keeps what is still unsettled about a delivery ahead of the place in line', () => {
        // The second row's steer was asked for and its outcome is not known: that comes first.
        ingestIncomingMessages(sid, [serverRow('first', 'local-a'), { ...serverRow('second', 'local-b'), createdAt: 2_000, seq: 4, deliveryState: 'indeterminate' }])
        mount({ agentBusy: true })
        expect(statusOf('second')).toHaveTextContent('queuedMessages.steerOutcomeUnknown')
        expect(statusOf('first')).not.toHaveTextContent('queuedMessages.queuedPosition')
    })

    it('keeps no more than the last few dozen drawn rows in mind', async () => {
        mount()
        act(() => { appendOptimisticMessage(sid, userRow('local-old', 'local-old', 'drawn long ago', { seq: null, createdAt: 1_000, status: 'sending', originalText: 'drawn long ago' })) })
        // It leaves and 32 others are drawn after it, one commit at a time.
        act(() => { markSendAborted(sid, 'local-old') })
        await waitFor(() => expect(waitingRows()).toHaveLength(0))
        for (let index = 0; index < 32; index += 1) {
            act(() => { appendOptimisticMessage(sid, userRow(`local-${index}`, `local-${index}`, `row ${index}`, { seq: null, createdAt: 3_000 + index, status: 'sending', originalText: `row ${index}` })) })
            act(() => { markMessagesConsumed(sid, [`local-${index}`], 10_000 + index) })
        }
        await waitFor(() => expect(waitingRows()).toHaveLength(0))
        // Back in the list, it is not remembered as drawn any more: it arrives, as any row not seen for this long would.
        act(() => { resetAbortedSends() })
        await waitFor(() => expect(waitingRows()).toHaveLength(1))
        expect(waitingRows()[0]).toHaveAttribute('data-hapi-local-send', 'true')
    })

    it('cancel asks the hub to drop it, and the row goes', async () => {
        ingestIncomingMessages(sid, [serverRow()])
        mount()
        fireEvent.click(row('take this').getByRole('button', { name: 'queuedMessages.cancel' }))
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-1', {}))
        expect(waitingRows()).toHaveLength(0)
        // Not a silent success: the hub's answer is said out loud.
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.cancelled', sessionId: sid })))
    })

    it('says so, and keeps the row, when the hub could not cancel it', async () => {
        mocks.cancelMessage.mockRejectedValue(new Error('offline'))
        ingestIncomingMessages(sid, [serverRow()])
        mount()
        fireEvent.click(row('take this').getByRole('button', { name: 'queuedMessages.cancel' }))
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.cancelFailed', body: 'offline', sessionId: sid })))
        // useCancelQueuedMessage put it back, and its cancel is there for another try.
        await waitFor(() => expect(row('take this').getByRole('button', { name: 'queuedMessages.cancel' })).toBeEnabled())
    })

    it('asks the hub when the request settled in the breath between the tap and the stop', async () => {
        // Nothing is left to abort, and the hub has not echoed the row yet: it is asked by the local id.
        const onCancelSending = vi.fn((): false => false)
        appendOptimisticMessage(sid, userRow('local-1', 'local-1', 'just landed', { seq: null, status: 'sending', originalText: 'just landed' }))
        mount({ onCancelSending })
        fireEvent.click(row('just landed').getByRole('button', { name: 'queuedMessages.cancelSending' }))
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'local-1', {}))
    })

    it('for a retry that was waiting for the wire, is not declared cancelled on the spot: the word is for the reconciler', () => {
        // This attempt never left the device; the request it repeats may still be on its way.
        const onCancelSending = vi.fn((): 'dropped-again' => {
            markSendAborted(sid, 'local-1')
            removeOptimisticMessage(sid, 'local-1')
            return 'dropped-again'
        })
        appendOptimisticMessage(sid, userRow('local-1', 'local-1', 'try again', { seq: null, status: 'sending', originalText: 'try again' }))
        mount({ onCancelSending })
        fireEvent.click(row('try again').getByRole('button', { name: 'queuedMessages.cancelSending' }))
        expect(onCancelSending).toHaveBeenCalledWith('local-1')
        // Unlike one that never left the device, it is not declared cancelled on the spot: how it went
        // is the reconciler's to say, since the first request may be landing.
        expect(mocks.addToast).not.toHaveBeenCalled()
        expect(isSendAborted(sid, 'local-1')).toBe(true)
    })

    it('for a row the hub echoed whose retry was waiting for the wire, cancels it on the hub as ever, says so, and goes on watching for the request it repeats', async () => {
        // The first request landed and its answer was lost; the retry never left this device. An earlier
        // request of it may be on its way all the same, so the hub's answer for this row is not the end.
        const onCancelSending = stoppedWaitingRetry()
        ingestIncomingMessages(sid, [{ ...serverRow('take this'), status: 'sending' }])
        mount({ onCancelSending })
        fireEvent.click(row('take this').getByRole('button', { name: 'queuedMessages.cancelSending' }))
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-1', {}))
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.cancelled', sessionId: sid })))
        await waitFor(() => expect(listAbortedSends(sid)).toEqual(stillWatchedAs('cancelled')))
    })

    it('for a send that never left the device, says it is cancelled and asks nothing of the hub', () => {
        const onCancelSending = vi.fn((): 'dropped' => 'dropped')
        appendOptimisticMessage(sid, userRow('local-1', 'local-1', 'still queued here', { seq: null, status: 'sending', originalText: 'still queued here' }))
        mount({ onCancelSending })
        fireEvent.click(row('still queued here').getByRole('button', { name: 'queuedMessages.cancelSending' }))
        expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.cancelled', sessionId: sid }))
        expect(mocks.cancelMessage).not.toHaveBeenCalled()
    })

    it('says so when the agent took the message before the cancel arrived', async () => {
        mocks.cancelMessage.mockResolvedValue({
            status: 'invoked',
            message: { id: 'server-1', seq: null, localId: 'local-1', content: {}, createdAt: 1_000, invokedAt: 9_500 },
        })
        ingestIncomingMessages(sid, [serverRow()])
        mount()
        fireEvent.click(row('take this').getByRole('button', { name: 'queuedMessages.cancel' }))
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.cancelTooLate', sessionId: sid })))
        // It was sent after all: it reads as a sent message, which the thread itself draws.
        expect(waitingRows()).toHaveLength(0)
    })

    it('stops on the device a send whose request is still on the wire', () => {
        const onCancelSending = vi.fn((): 'aborted' => 'aborted')
        appendOptimisticMessage(sid, userRow('local-1', 'local-1', 'stop this one', { seq: null, status: 'sending', originalText: 'stop this one' }))
        mount({ onCancelSending })
        expect(statusOf('stop this one')).toHaveTextContent('queuedMessages.sending')
        fireEvent.click(row('stop this one').getByRole('button', { name: 'queuedMessages.cancelSending' }))
        expect(onCancelSending).toHaveBeenCalledWith('local-1')
        // Nothing is on the hub yet, so nothing is asked of it. Whether some of it arrived is
        // useAbortedSendReconciler's to settle and report, so nothing is said here.
        expect(mocks.cancelMessage).not.toHaveBeenCalled()
        expect(mocks.addToast).not.toHaveBeenCalled()
    })

    /** A send whose request is on the wire, with nothing typed for the next message. */
    const onTheWire = () => {
        appendOptimisticMessage(sid, userRow('local-1', 'local-1', 'said too soon', { seq: null, status: 'sending', originalText: 'said too soon' }))
        // What useSendMessage does for one on the wire: the row goes, and the abort is remembered.
        return vi.fn((): 'aborted' => {
            markSendAborted(sid, 'local-1')
            removeOptimisticMessage(sid, 'local-1')
            return 'aborted'
        })
    }

    /** The row the thread keeps for a message that was on the wire, by its text. */
    const keptRowOf = (text: string) => getMessageWindowState(sid).messages.find((message) => message.originalText === text)

    it('stops a send that is on the wire, and takes the text back once the hub has answered for the cancel', async () => {
        let answer!: (value: unknown) => void
        mocks.cancelMessage.mockReturnValue(new Promise((resolve) => { answer = resolve }))
        const onCancelSending = onTheWire()
        const onEdit = vi.fn()
        mount({ onCancelSending, onEdit })
        fireEvent.click(row('said too soon').getByRole('button', { name: 'queuedMessages.edit' }))
        expect(onCancelSending).toHaveBeenCalledWith('local-1')
        // Asked of the hub at once, by local id, as the page's own request: a message the agent took
        // before this would have its text sent a second time.
        expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'local-1', { automatic: true })
        // Not before the hub's word…
        expect(mocks.composerSetText).not.toHaveBeenCalled()
        // …and meanwhile the message is carried by the page: a reload in this window brings it back.
        expect(listSends(sid)).toHaveLength(1)
        await act(async () => { answer({ status: 'cancelled', localId: 'local-1' }) })
        // Handed back on it, and nothing left to carry.
        expect(mocks.composerSetText).toHaveBeenCalledWith('said too soon')
        expect(onEdit).toHaveBeenCalledWith({ text: 'said too soon', pendingSchedule: null })
        expect(listSends(sid)).toEqual([])
    })

    it('and not when the hub says the agent had already taken it: the message is sent, and its row says so', async () => {
        mocks.cancelMessage.mockResolvedValue({ status: 'invoked', message: { id: 'server-1', seq: 7, localId: 'local-1', content: { role: 'user', content: { type: 'text', text: 'said too soon' } }, createdAt: 1_000, invokedAt: 9_500 } })
        const onEdit = vi.fn()
        mount({ onCancelSending: onTheWire(), onEdit })
        fireEvent.click(row('said too soon').getByRole('button', { name: 'queuedMessages.edit' }))
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.editAlreadyInvoked', sessionId: sid })))
        // The text in the composer would send the message a second time.
        expect(mocks.composerSetText).not.toHaveBeenCalled()
        expect(onEdit).not.toHaveBeenCalled()
        // Sent after all: nothing of it is kept as not sent, and the hub's row is in the thread.
        expect(listSends(sid)).toEqual([])
        await waitFor(() => expect(getMessageWindowState(sid).messages.find((message) => message.id === 'server-1')).toMatchObject({ localId: 'local-1', invokedAt: 9_500, status: 'sent' }))
    })

    it('nor when the hub could not cancel it: the row is the user\'s to resolve, put back with its text as one whose outcome is unknown', async () => {
        mocks.cancelMessage.mockResolvedValue({ status: 'busy', localId: 'local-1' })
        const onEdit = vi.fn()
        mount({ onCancelSending: onTheWire(), onEdit })
        fireEvent.click(row('said too soon').getByRole('button', { name: 'queuedMessages.edit' }))
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.editBusyNotRestored', sessionId: sid })))
        expect(mocks.composerSetText).not.toHaveBeenCalled()
        expect(onEdit).not.toHaveBeenCalled()
        expect(keptRowOf('said too soon')).toMatchObject({ localId: 'local-1', deliveryState: 'indeterminate' })
        expect(listSends(sid)).toEqual([])
    })

    it('nor when the hub does not answer: the original request may still reach the agent, so the text stays out of the composer, and the message is kept as not sent', async () => {
        mocks.cancelMessage.mockRejectedValue(new Error('offline'))
        const onEdit = vi.fn()
        mount({ onCancelSending: onTheWire(), onEdit })
        fireEvent.click(row('said too soon').getByRole('button', { name: 'queuedMessages.edit' }))
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.editNotReachedKept', sessionId: sid })))
        expect(mocks.composerSetText).not.toHaveBeenCalled()
        expect(onEdit).not.toHaveBeenCalled()
        // In the thread as a failed row, with its text — to be edited from there.
        expect(keptRowOf('said too soon')).toMatchObject({ status: 'failed', originalText: 'said too soon' })
        // The abort is remembered: the reconciler has the send.
        expect(isSendAborted(sid, 'local-1')).toBe(true)
        // Whether the original went out is not known yet: the copy is not to be sent again meanwhile.
        expect(sendIsAwaitingCancel(sid, listSends(sid)[0]!.input.localId)).toBe(true)
    })

    it('keeps the message as not sent when a draft is typed while the hub is being asked: the draft is the user\'s, and the user is told where the message is', async () => {
        let answer!: (value: unknown) => void
        mocks.cancelMessage.mockReturnValue(new Promise((resolve) => { answer = resolve }))
        const onEdit = vi.fn()
        mount({ onCancelSending: onTheWire(), onEdit })
        fireEvent.click(row('said too soon').getByRole('button', { name: 'queuedMessages.edit' }))
        mocks.composerText = 'the next message, half typed'
        await act(async () => { answer({ status: 'cancelled', localId: 'local-1' }) })
        expect(mocks.composerSetText).not.toHaveBeenCalled()
        expect(onEdit).not.toHaveBeenCalled()
        expect(keptRowOf('said too soon')).toMatchObject({ status: 'failed', originalText: 'said too soon' })
        expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.editKeptAsUnsent', sessionId: sid }))
        // The hub said the cancel stands: the copy may be sent again or edited.
        expect(sendIsAwaitingCancel(sid, listSends(sid)[0]!.input.localId)).toBe(false)
        // Not said to have been left in place: it was not.
        expect(mocks.addToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.editDraftKept' }))
    })

    it('keeps the message as not sent when the chat is left while the hub is being asked: the page that opens the chat again brings its row back', async () => {
        let answer!: (value: unknown) => void
        mocks.cancelMessage.mockReturnValue(new Promise((resolve) => { answer = resolve }))
        const view = mount({ onCancelSending: onTheWire(), onEdit: vi.fn() })
        fireEvent.click(row('said too soon').getByRole('button', { name: 'queuedMessages.edit' }))
        view.unmount()
        await act(async () => { answer({ status: 'cancelled', localId: 'local-1' }) })
        // Nobody is there to be told; the message is kept all the same.
        expect(listSends(sid)).toEqual([expect.objectContaining({ input: expect.objectContaining({ text: 'said too soon' }), failed: expect.any(String) })])
    })

    it('keeps the message as not sent when the hub does not answer in time', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        try {
            // A request that hangs.
            mocks.cancelMessage.mockReturnValue(new Promise(() => {}))
            const onEdit = vi.fn()
            mount({ onCancelSending: onTheWire(), onEdit })
            fireEvent.click(row('said too soon').getByRole('button', { name: 'queuedMessages.edit' }))
            await vi.advanceTimersByTimeAsync(9_000)
            expect(mocks.composerSetText).not.toHaveBeenCalled()
            expect(keptRowOf('said too soon')).toMatchObject({ status: 'failed', originalText: 'said too soon' })
            expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.editNotReachedKept', sessionId: sid }))
        } finally {
            vi.useRealTimers()
        }
    })

    it('leaves alone a composer that holds a file picked for the next message', () => {
        // Nothing is typed yet, but a file is waiting there for the follow-up.
        const onCancelSending = vi.fn((): 'aborted' => 'aborted')
        appendOptimisticMessage(sid, userRow('local-1', 'local-1', 'said too soon', { seq: null, status: 'sending', originalText: 'said too soon' }))
        mocks.composerAttachments = [{ id: 'file-1' }]
        const onEdit = vi.fn()
        mount({ onCancelSending, onEdit })
        fireEvent.click(row('said too soon').getByRole('button', { name: 'queuedMessages.edit' }))
        expect(onCancelSending).not.toHaveBeenCalled()
        expect(mocks.composerSetText).not.toHaveBeenCalled()
        expect(onEdit).not.toHaveBeenCalled()
        expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.editDraftKept', sessionId: sid }))
    })

    it('cancels on the hub a send whose request is still out but that the hub already has, stopping the request here first', async () => {
        const onCancelSending = vi.fn((): 'aborted' => 'aborted')
        ingestIncomingMessages(sid, [{ ...serverRow(), status: 'sending' }])
        mount({ onCancelSending })
        fireEvent.click(row('take this').getByRole('button', { name: 'queuedMessages.cancelSending' }))
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-1', {}))
        // The request still out is stopped, so that it cannot be retried behind the cancel; the
        // hub's answer settles it, and nothing is left for the reconciler to ask.
        expect(onCancelSending).toHaveBeenCalledWith('local-1')
        await waitFor(() => expect(isSendAborted(sid, 'local-1')).toBe(false))
    })

    it('takes the text back into the composer to edit it, once the hub has dropped the message', async () => {
        const onEdit = vi.fn()
        ingestIncomingMessages(sid, [serverRow('said too soon')])
        mount({ onEdit })
        fireEvent.click(row('said too soon').getByRole('button', { name: 'queuedMessages.edit' }))
        await waitFor(() => expect(mocks.composerSetText).toHaveBeenCalledWith('said too soon'))
        expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-1', {})
        expect(onEdit).toHaveBeenCalledWith({ text: 'said too soon', pendingSchedule: null })
        expect(waitingRows()).toHaveLength(0)
    })

    it('stops on the device a retry waiting behind another send before the hub is asked to drop its row, then hands the text back', async () => {
        // The first request failed after the hub had it, Retry was tapped while another send held the wire,
        // and the hub's echo of the first has turned up since: the row is the hub's, and a retry waits here.
        const onCancelSending = vi.fn((): 'dropped' => {
            removeOptimisticMessage(sid, 'local-1')
            return 'dropped'
        })
        const onEdit = vi.fn()
        ingestIncomingMessages(sid, [{ ...serverRow('try again'), status: 'sending' }])
        mount({ onCancelSending, onEdit })
        fireEvent.click(row('try again').getByRole('button', { name: 'queuedMessages.edit' }))
        await waitFor(() => expect(mocks.composerSetText).toHaveBeenCalledWith('try again'))
        expect(onCancelSending).toHaveBeenCalledWith('local-1')
        // Stopped before the hub was asked: left until after, it would go out once the hub's row is gone.
        expect(onCancelSending.mock.invocationCallOrder[0]).toBeLessThan(mocks.cancelMessage.mock.invocationCallOrder[0])
        expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-1', {})
        expect(onEdit).toHaveBeenCalledWith({ text: 'try again', pendingSchedule: null })
    })

    it('stops a request that is back on the wire too, and once the hub has answered for its row nothing is left for the reconciler to ask', async () => {
        const onCancelSending = vi.fn((): 'aborted' => {
            // What useSendMessage does for one on the wire: the row goes, and the abort is remembered.
            markSendAborted(sid, 'local-1')
            removeOptimisticMessage(sid, 'local-1')
            return 'aborted'
        })
        const onEdit = vi.fn()
        let answer!: (value: unknown) => void
        mocks.cancelMessage.mockReturnValue(new Promise((resolve) => { answer = resolve }))
        ingestIncomingMessages(sid, [{ ...serverRow('try again'), status: 'sending' }])
        mount({ onCancelSending, onEdit })
        fireEvent.click(row('try again').getByRole('button', { name: 'queuedMessages.edit' }))
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-1', {}))
        expect(onCancelSending.mock.invocationCallOrder[0]).toBeLessThan(mocks.cancelMessage.mock.invocationCallOrder[0])
        // The request is stopped, and the abort is remembered until the hub has answered for its row.
        expect(isSendAborted(sid, 'local-1')).toBe(true)
        answer({ status: 'cancelled', localId: 'local-1' })
        await waitFor(() => expect(isSendAborted(sid, 'local-1')).toBe(false))
        await waitFor(() => expect(onEdit).toHaveBeenCalledWith({ text: 'try again', pendingSchedule: null }))
    })

    it('keeps asking the hub about a request sent again that was on the wire, though the row the hub holds is cancelled', async () => {
        // A retry of the message was out when Cancel was tapped: it may still land once the hub's row is gone,
        // so what becomes of it is the reconciler's to settle, and its entry stays.
        const onCancelSending = vi.fn((): 'aborted-again' => {
            markSendAborted(sid, 'local-1')
            removeOptimisticMessage(sid, 'local-1')
            return 'aborted-again'
        })
        ingestIncomingMessages(sid, [{ ...serverRow('try again'), status: 'sending' }])
        mount({ onCancelSending })
        fireEvent.click(row('try again').getByRole('button', { name: 'queuedMessages.cancelSending' }))
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-1', {}))
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.cancelled', sessionId: sid })))
        expect(isSendAborted(sid, 'local-1')).toBe(true)
    })

    it('on edit, hands the text back once the hub has answered for the row of a retry that was only waiting here, and goes on watching without another word', async () => {
        // The first request failed after the hub had it, Retry was tapped while another send held the wire, and
        // the hub's echo has turned up since. The retry never left this device, but what the hub said of the row
        // is kept with the remembered cancel: it goes on being watched, and is not told of again as news.
        const onEdit = vi.fn()
        ingestIncomingMessages(sid, [{ ...serverRow('try again'), status: 'sending' }])
        mount({ onCancelSending: stoppedWaitingRetry(), onEdit })
        fireEvent.click(row('try again').getByRole('button', { name: 'queuedMessages.edit' }))
        await waitFor(() => expect(mocks.composerSetText).toHaveBeenCalledWith('try again'))
        expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-1', {})
        await waitFor(() => expect(listAbortedSends(sid)).toEqual(stillWatchedAs('cancelled')))
        expect(onEdit).toHaveBeenCalledWith({ text: 'try again', pendingSchedule: null })
    })

    it('on edit, keeps the remembered cancel to the reconciler while the hub has not answered for the row', async () => {
        mocks.cancelMessage.mockRejectedValue(new Error('offline'))
        ingestIncomingMessages(sid, [{ ...serverRow('try again'), status: 'sending' }])
        mount({ onCancelSending: stoppedWaitingRetry() })
        fireEvent.click(row('try again').getByRole('button', { name: 'queuedMessages.edit' }))
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.cancelFailed' })))
        // Nothing is handed back, and the entry stays: asked about again, until the hub has answered.
        expect(mocks.composerSetText).not.toHaveBeenCalled()
        expect(isSendAborted(sid, 'local-1')).toBe(true)
    })

    it('keeps the buttons inside the bubble, on the line under the text, so a long message keeps the width of the bubble', () => {
        ingestIncomingMessages(sid, [serverRow('这是一条很长很长的消息，发出去的时候还在路上，看它旁边的按钮会不会把它挤窄')])
        mount()
        const bubble = screen.getByText(/这是一条很长很长的消息/).closest<HTMLElement>('.happy-user-bubble')!
        // The row holds the bubble and nothing beside it.
        expect(bubble.parentElement!.children).toHaveLength(1)
        const line = within(bubble).getByTestId('user-send-line')
        expect(within(line).getByTestId('user-send-status')).toBeTruthy()
        expect(line.className.split(/\s+/)).toEqual(expect.arrayContaining(['leading-4']))

        const actions = within(line).getByTestId('user-send-actions')
        expect(within(actions).getByRole('button', { name: 'queuedMessages.edit' })).toBeTruthy()
        // Edit and cancel are the same size and shape; only the cancel is red.
        const geometry = (classes: string[]) => classes.filter((name) => /^(h-|w-|-my|rounded|flex$|items-|justify-|pointer-coarse:[hw]|pointer-coarse:-my)/.test(name))
        const edit = within(actions).getByRole('button', { name: 'queuedMessages.edit' }).className.split(/\s+/)
        const cancel = within(actions).getByTestId('user-send-cancel').className.split(/\s+/)
        expect(geometry(cancel)).toEqual(geometry(edit))
        expect(cancel).toContain('text-red-500')
        expect(edit).not.toContain('text-red-500')
        // The buttons overhang their line instead of making it taller: 24 px here, 32 px under a finger.
        expect(edit).toEqual(expect.arrayContaining(['h-6', 'w-6', '-my-1', 'pointer-coarse:h-8', 'pointer-coarse:w-8', 'pointer-coarse:-my-2']))
    })

    it('shows the attachments of a message on its way', () => {
        ingestIncomingMessages(sid, [{
            ...serverRow('look at this'),
            content: {
                role: 'user',
                content: {
                    type: 'text', text: 'look at this',
                    attachments: [{ id: 'a1', filename: 'shot.png', mimeType: 'image/png', size: 10, path: '/tmp/shot.png' }],
                },
            },
        }])
        mount()
        expect(screen.getByTestId('attachments')).toHaveTextContent('shot.png')
    })

    it('while its request is out in a session with input translation on, says the message is being translated', async () => {
        const view = render(withChat(true, <>
            <QueuedMessageActionsProvider api={api} sessionId={sid} pendingSchedule={null} pendingScheduleRevision={0}>
                <PendingUserMessages sessionId={sid} agentBusy={false} />
            </QueuedMessageActionsProvider>
        </>))
        act(() => {
            appendOptimisticMessage(sid, userRow('local-new', 'local-new', 'bonjour', { seq: null, createdAt: 2_000, status: 'sending', originalText: 'bonjour' }))
        })
        expect(screen.getByText('chat.translated.pending')).toBeTruthy()
        // Once the hub has the message it either carries the translation or it does not: no more "translating".
        act(() => { updateMessageStatus(sid, 'local-new', 'sent') })
        await waitFor(() => expect(screen.queryByText('chat.translated.pending')).toBeNull())
        view.unmount()
    })

    it('says nothing about translation in a session without it, nor for a slash command', () => {
        render(withChat(true, <>
            <QueuedMessageActionsProvider api={api} sessionId={sid} pendingSchedule={null} pendingScheduleRevision={0}>
                <PendingUserMessages sessionId={sid} agentBusy={false} />
            </QueuedMessageActionsProvider>
        </>))
        act(() => {
            appendOptimisticMessage(sid, userRow('local-cmd', 'local-cmd', '/compact', { seq: null, createdAt: 2_000, status: 'sending', originalText: '/compact' }))
        })
        expect(screen.queryByText('chat.translated.pending')).toBeNull()
    })

    it('shows what the user typed once the hub translated the prompt, with the text sent to the agent one tap away', async () => {
        render(withChat(false, <>
            <QueuedMessageActionsProvider api={api} sessionId={sid} pendingSchedule={null} pendingScheduleRevision={0}>
                <PendingUserMessages sessionId={sid} agentBusy={false} />
            </QueuedMessageActionsProvider>
        </>))
        act(() => {
            appendOptimisticMessage(sid, userRow('local-new', 'local-new', 'bonjour', { seq: null, createdAt: 2_000, status: 'sending', originalText: 'bonjour' }))
        })
        // The hub's copy: the English that reached it, and what the user typed.
        act(() => {
            ingestIncomingMessages(sid, [userRow('server-9', 'local-new', 'hello there', {
                seq: 7, status: 'sent',
                content: { role: 'user', content: { type: 'text', text: 'hello there' }, meta: { translatedFrom: 'bonjour' } },
            })])
        })
        // The window tells its readers on a later tick.
        const toggle = await screen.findByRole('button', { name: /chat\.translated\.label/ })
        expect(screen.getByText('bonjour')).toBeTruthy()
        expect(screen.queryByText('hello there')).toBeNull()
        fireEvent.click(toggle)
        expect(screen.getByText('hello there')).toBeTruthy()
        expect(screen.queryByText('bonjour')).toBeNull()
    })

})
