import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { appendOptimisticMessage, clearMessageWindow, getMessageWindowState } from '@/lib/message-window-store'
import { isSendAborted, listAbortedSends, markSendAborted, noteAbortedSendWord, resetAbortedSends } from '@/lib/abortedSends'
import { rememberSend, resetSendOutbox } from '@/lib/sendOutbox'
import { keepSendAsFailed, keepStoppedSend, resetSendPipelines } from '@/hooks/mutations/useSendMessage'
import type { SendMessageInput } from '@/hooks/mutations/useSendMessage'
import { noteSendFailure, resetSendFailures } from '@/lib/sendFailures'
import { QueuedMessageActionsProvider } from '@/components/AssistantChat/queuedMessageActions'
import type { PendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import { HappyUserMessage } from './UserMessage'

const mocks = vi.hoisted(() => ({
    composerText: '',
    composerSetText: vi.fn(),
    addToast: vi.fn(),
    cancelMessage: vi.fn(),
    onRetryMessage: vi.fn(),
    invokedAt: null as number | null,
}))
const sid = 'failed-session'
const localId = 'local-failed'
const api = { cancelMessage: mocks.cancelMessage } as unknown as ApiClient

const state = {
    message: {
        id: 'server-failed', role: 'user', createdAt: new Date(10),
        content: [{ type: 'text', text: 'did not get through' }],
        metadata: { custom: { kind: 'user', status: 'failed' as const, localId, sourceMessageId: 'server-failed', invokedAt: null as number | null } },
    },
    thread: { isRunning: false, messages: [] },
}
const ctx = {
    sessionId: sid,
    metadata: { flavor: 'claude' },
    disabled: false,
    onRetryMessage: mocks.onRetryMessage,
}

vi.mock('@assistant-ui/react', () => ({
    useAuiState: (selector: (value: typeof state) => unknown) => selector(state),
    useAui: () => ({ composer: () => ({ getState: () => ({ text: mocks.composerText }), setText: mocks.composerSetText }) }),
    MessagePrimitive: { Root: ({ children, ...props }: PropsWithChildren) => <div {...props}>{children}</div> },
}))
vi.mock('@/components/AssistantChat/context', () => ({
    useHappyChatContext: () => ctx,
    useOptionalHappyChatContext: () => ctx,
}))
vi.mock('./MessageAttachments', () => ({ MessageAttachments: () => null }))
vi.mock('@/lib/use-translation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/lib/toast-context', () => ({ useToast: () => ({ addToast: mocks.addToast }) }))
vi.mock('./user-bubble', () => ({
    UserBubbleContent: ({ text }: { text: string }) => <span>{text}</span>,
    getUserBubbleClassName: () => 'happy-user-bubble',
    shouldShowMessageStatus: (status?: string) => status === 'failed',
}))
vi.mock('@/components/AssistantChat/messages/MessageActions', () => ({
    MessageActions: () => null,
    isConversationHistoryBlocked: () => false,
}))

function failedRow(overrides: Partial<DecryptedMessage> = {}): DecryptedMessage {
    return {
        id: 'server-failed', seq: 5, localId, createdAt: 1_000, invokedAt: null, scheduledAt: null, status: 'failed', originalText: 'did not get through',
        content: { role: 'user', content: { type: 'text', text: 'did not get through' } },
        ...overrides,
    } as DecryptedMessage
}
function mount(extra: { onCancelSending?: (localId: string) => 'dropped' | 'dropped-again' | 'aborted' | 'aborted-again' | false; pendingSchedule?: PendingSchedule | null } = {}) {
    return render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}>
            <I18nProvider>
                <QueuedMessageActionsProvider api={api} sessionId={sid} pendingSchedule={extra.pendingSchedule ?? null} pendingScheduleRevision={0} onCancelSending={extra.onCancelSending}>
                    <HappyUserMessage />
                </QueuedMessageActionsProvider>
            </I18nProvider>
        </QueryClientProvider>
    )
}

describe('a send that failed, in the thread', () => {
    beforeEach(() => {
        mocks.composerText = ''
        mocks.composerSetText.mockReset()
        mocks.addToast.mockReset()
        mocks.cancelMessage.mockReset()
        mocks.cancelMessage.mockResolvedValue({ status: 'cancelled', localId })
        mocks.onRetryMessage.mockReset()
        mocks.invokedAt = null
        state.message.metadata.custom.invokedAt = null
        resetSendFailures()
        resetAbortedSends()
        resetSendOutbox()
        resetSendPipelines()
        clearMessageWindow(sid)
        noteSendFailure(sid, localId, 'HTTP 502 Bad Gateway')
        // The device's own copy: the request failed, so the hub never echoed it.
        appendOptimisticMessage(sid, failedRow({ id: localId, seq: null }))
    })
    afterEach(() => {
        clearMessageWindow(sid)
        resetAbortedSends()
        resetSendFailures()
    })

    it('says it was not sent, and why, and offers to retry from the row', () => {
        mount()
        const status = screen.getByTestId('user-send-status')
        expect(status).toHaveAttribute('data-phase', 'failed')
        expect(status).toHaveTextContent('queuedMessages.failed')
        expect(status).toHaveTextContent('HTTP 502 Bad Gateway')

        fireEvent.click(screen.getByRole('button', { name: 'queuedMessages.retry' }))
        expect(mocks.onRetryMessage).toHaveBeenCalledWith(localId)
    })

    it('offers no retry and no edit while the cancel of the message it was kept for is unconfirmed, and both once the hub says it stands', () => {
        // Edit stopped a send on the wire, and the hub could not be asked in time: its text was kept as a
        // message that has not gone. Whether the original went out is not known yet, and a retry now could
        // send the same prompt twice.
        const original = 'local-original'
        markSendAborted(sid, original)
        const keptAs = keepStoppedSend(sid, original, failedRow({ id: original, localId: original, seq: null }))!
        keepSendAsFailed(keptAs)
        state.message.metadata.custom.localId = keptAs
        try {
            mount()
            expect(screen.queryByRole('button', { name: 'queuedMessages.retry' })).toBeNull()
            expect(screen.getByRole('button', { name: 'queuedMessages.edit' })).toBeDisabled()
            // It says why, and the message can still be dropped.
            expect(screen.getByTestId('user-send-status')).toHaveTextContent('queuedMessages.editAwaitingCancel')
            expect(screen.getByRole('button', { name: 'queuedMessages.dismissFailed' })).toBeEnabled()
            // The hub says the cancel stands: the message can be sent again, or edited.
            act(() => { noteAbortedSendWord(sid, original, 'accepted') })
            expect(screen.getByRole('button', { name: 'queuedMessages.retry' })).toBeEnabled()
            expect(screen.getByRole('button', { name: 'queuedMessages.edit' })).toBeEnabled()
            expect(screen.getByTestId('user-send-status')).not.toHaveTextContent('queuedMessages.editAwaitingCancel')
        } finally {
            state.message.metadata.custom.localId = localId
        }
    })

    it('offers no edit while it carries attachments, since their files could not be handed back; retry keeps them', () => {
        clearMessageWindow(sid)
        appendOptimisticMessage(sid, failedRow({
            id: localId, seq: null,
            content: { role: 'user', content: { type: 'text', text: 'did not get through', attachments: [{ id: 'att-1', filename: 'image.png', mimeType: 'image/png', size: 1_000, path: '/tmp/image.png' }] } },
        }))
        mount()
        expect(screen.getByRole('button', { name: 'queuedMessages.edit' })).toBeDisabled()
        expect(screen.getByRole('button', { name: 'queuedMessages.retry' })).toBeEnabled()
        expect(screen.getByRole('button', { name: 'queuedMessages.dismissFailed' })).toBeEnabled()
    })

    it('is retried with its text intact and nothing else', () => {
        mount()
        expect(screen.getByText('did not get through')).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'queuedMessages.cancel' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'queuedMessages.steer' })).toBeNull()
    })

    it('drops it on request, telling the hub at once though it never echoed it, and remembering it should a late echo show up', () => {
        mount()
        fireEvent.click(screen.getByRole('button', { name: 'queuedMessages.dismissFailed' }))
        expect(getMessageWindowState(sid).messages.some((message) => message.localId === localId)).toBe(false)
        // The request may have failed on the way and be about to land: the hub hears of the cancel now.
        expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, localId, { automatic: true })
        // The request may have failed after the hub committed it after all.
        expect(isSendAborted(sid, localId)).toBe(true)
    })

    it('and remembers as sent again one that was retried, since the retry may be on its way', () => {
        // The outbox still holds the send, as one that left the composer as a retry.
        resetSendOutbox()
        rememberSend({ sessionId: sid, localId, text: 'did not get through', draftWrites: [{ sessionId: sid, text: null, attachments: null }] } as SendMessageInput)
        try {
            mount()
            fireEvent.click(screen.getByRole('button', { name: 'queuedMessages.dismissFailed' }))
            expect(listAbortedSends(sid)).toEqual([expect.objectContaining({ localId, again: true })])
        } finally {
            resetSendOutbox()
        }
    })

    it('drops one the hub did echo by cancelling it there', async () => {
        clearMessageWindow(sid)
        appendOptimisticMessage(sid, failedRow())
        mount()
        fireEvent.click(screen.getByRole('button', { name: 'queuedMessages.dismissFailed' }))
        await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-failed', {}))
    })

    it('hands the text back to an empty composer to be edited, and leaves the message in place when a draft is already there', async () => {
        mocks.composerText = 'a newer draft'
        mount()
        fireEvent.click(screen.getByRole('button', { name: 'queuedMessages.edit' }))
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.editDraftKept' })))
        expect(mocks.composerSetText).not.toHaveBeenCalled()
        expect(getMessageWindowState(sid).messages.some((message) => message.localId === localId)).toBe(true)

        mocks.composerText = ''
        fireEvent.click(screen.getByRole('button', { name: 'queuedMessages.edit' }))
        await waitFor(() => expect(mocks.composerSetText).toHaveBeenCalledWith('did not get through'))
        expect(getMessageWindowState(sid).messages.some((message) => message.localId === localId)).toBe(false)
    })

    it('leaves the message in place when the composer holds a schedule picked for the next message, though nothing is typed', async () => {
        mount({ pendingSchedule: { type: 'absolute', ms: 9_000 } as PendingSchedule })
        fireEvent.click(screen.getByRole('button', { name: 'queuedMessages.edit' }))
        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.editDraftKept' })))
        expect(mocks.composerSetText).not.toHaveBeenCalled()
        expect(getMessageWindowState(sid).messages.some((message) => message.localId === localId)).toBe(true)
    })

    describe('one the hub did echo: the request reached it and failed all the same', () => {
        beforeEach(() => {
            clearMessageWindow(sid)
            appendOptimisticMessage(sid, failedRow())
        })

        it('hands its text back for editing once the hub confirms it cancelled the message', async () => {
            mount()
            fireEvent.click(screen.getByRole('button', { name: 'queuedMessages.edit' }))
            await waitFor(() => expect(mocks.composerSetText).toHaveBeenCalledWith('did not get through'))
            expect(getMessageWindowState(sid).messages.some((message) => message.localId === localId)).toBe(false)
        })

        it('stops a retry of it that is waiting on this device before asking the hub', async () => {
            // It was retried behind another send, so the retry has not left this device.
            const onCancelSending = vi.fn((): 'dropped' => 'dropped')
            mount({ onCancelSending })
            fireEvent.click(screen.getByRole('button', { name: 'queuedMessages.edit' }))
            expect(onCancelSending).toHaveBeenCalledWith(localId)
            await waitFor(() => expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-failed', {}))
            await waitFor(() => expect(mocks.composerSetText).toHaveBeenCalledWith('did not get through'))
        })

        it('and keeps watching after the hub has answered for the row of such a retry, without another word', async () => {
            // The request it repeats may have reached the hub, so the stop remembers the cancel. The retry itself
            // never left this device, but the request may still land: what the hub said of the row is kept with
            // the remembered cancel, which goes on being watched.
            const onCancelSending = vi.fn((): 'dropped-again' => {
                markSendAborted(sid, localId, { again: true })
                return 'dropped-again'
            })
            mount({ onCancelSending })
            fireEvent.click(screen.getByRole('button', { name: 'queuedMessages.edit' }))
            await waitFor(() => expect(mocks.composerSetText).toHaveBeenCalledWith('did not get through'))
            expect(mocks.cancelMessage).toHaveBeenCalledWith(sid, 'server-failed', {})
            await waitFor(() => expect(listAbortedSends(sid)).toEqual([expect.objectContaining({ localId, again: true, word: 'cancelled' })]))
        })

        it('leaves the hub to the reconciler when a retry of it is back on the wire, and hands nothing back', async () => {
            const onCancelSending = vi.fn((): 'aborted' => 'aborted')
            mount({ onCancelSending })
            fireEvent.click(screen.getByRole('button', { name: 'queuedMessages.edit' }))
            expect(onCancelSending).toHaveBeenCalledWith(localId)
            await act(async () => { await Promise.resolve() })
            expect(mocks.cancelMessage).not.toHaveBeenCalled()
            expect(mocks.composerSetText).not.toHaveBeenCalled()
        })

        it('does not hand it back when the agent already took the message', async () => {
            mocks.cancelMessage.mockResolvedValue({ status: 'invoked', message: failedRow({ status: 'sent', invokedAt: 9_000 }) })
            mount()
            fireEvent.click(screen.getByRole('button', { name: 'queuedMessages.edit' }))
            // The text in the composer would send the message a second time.
            await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.editAlreadyInvoked' })))
            expect(mocks.composerSetText).not.toHaveBeenCalled()
        })

        it('nor when the hub could not cancel it', async () => {
            mocks.cancelMessage.mockResolvedValue({ status: 'busy', localId })
            mount()
            fireEvent.click(screen.getByRole('button', { name: 'queuedMessages.edit' }))
            await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'queuedMessages.editBusyNotRestored' })))
            expect(mocks.composerSetText).not.toHaveBeenCalled()
        })
    })

    it('is only a sent message once the agent took it before the device heard the request failed', () => {
        state.message.metadata.custom.invokedAt = 9_000
        mount()
        expect(screen.queryByTestId('user-send-status')).toBeNull()
        expect(screen.queryByRole('button', { name: 'queuedMessages.retry' })).toBeNull()
        expect(screen.getByText('did not get through')).toBeTruthy()
    })
})
