import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import {
    clearMessageWindow,
    getMessageWindowState,
    ingestIncomingMessages,
    markMessagesConsumed,
    markMessagesDispatching,
    markMessagesIndeterminate,
} from '@/lib/message-window-store'
import { isQueuedOperationPending } from '@/lib/queued-edit-recovery'
import { resetWaitingPlacement } from '@/lib/pending-messages'
import { QueuedMessageActionsProvider } from './queuedMessageActions'
import { PendingPanelHost } from './PendingPanel'
import { PendingUserMessages } from './PendingUserMessages'

vi.mock('./messages/MessageAttachments', () => ({ MessageAttachments: () => null }))
vi.mock('@/components/LazyRainbowText', () => ({
    LazyRainbowText: ({ text }: { text: string }) => <span>{text}</span>,
}))

const { addToast } = vi.hoisted(() => ({ addToast: vi.fn() }))
vi.mock('@assistant-ui/react', () => ({
    useAui: () => ({ composer: () => ({ getState: () => ({ text: '' }) }) }),
    useAuiState: () => '',
}))
vi.mock('@/lib/use-translation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/lib/toast-context', () => ({ useToast: () => ({ addToast }) }))

const sid = 'steer-feedback'
const localId = 'local-one'
const pendingState = { queuedLocalIds: ['local-two'], indeterminateLocalIds: [localId], dispatchingLocalIds: [localId], invokedLocalMessages: [] }
let finishRequest: (() => void) | undefined
function setup() {
    ingestIncomingMessages(sid, ['one', 'two'].map((id, i) => ({
        id: `server-${id}`, localId: `local-${id}`, seq: i + 1, createdAt: 1000 + i,
        invokedAt: null, status: 'sent', content: { role: 'user', content: { type: 'text', text: `Correction ${id}` } },
    } as DecryptedMessage)))
    let resolve!: (result: unknown) => void
    let reject!: (error: Error) => void
    const steerMessage = vi.fn(() => new Promise((yes, no) => {
        resolve = yes
        reject = no
        finishRequest = () => yes({ status: 'failed', localId })
    }))
    const getQueuedState = vi.fn().mockResolvedValue(pendingState)
    const api = { steerMessage, getQueuedState } as unknown as ApiClient
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    // The first message the agent has not taken yet is in the thread, as a bubble; the one behind it
    // is in the pending panel. They share one set of actions.
    render(<QueryClientProvider client={client}><QueuedMessageActionsProvider api={api} sessionId={sid} canSteer deliveryActive pendingSchedule={null} pendingScheduleRevision={0}><div className="happy-thread-messages flex flex-col gap-3"><PendingUserMessages sessionId={sid} agentBusy={false} /></div><PendingPanelHost sessionId={sid} agentBusy={false} open onOpenChange={() => {}} /></QueuedMessageActionsProvider></QueryClientProvider>)
    const first = within(screen.getByText('Correction one').closest('[data-hapi-pending-row]')!)
    const second = within(screen.getByText('Correction two').closest('[data-testid="pending-panel-row"]')!)
    const button = first.getByRole('button', { name: 'queuedMessages.steer' })
    const otherButton = second.getByRole('button', { name: 'queuedMessages.steer' })
    const click = async () => {
        fireEvent.click(button)
        await waitFor(() => expect(steerMessage).toHaveBeenCalledWith(sid, 'server-one'))
    }
    const reply = async (result: unknown) => {
        await act(async () => { resolve(result) })
        await waitFor(() => expect(isQueuedOperationPending(sid)).toBe(false))
    }
    return { first, second, button, otherButton, click, reply, reject: (error: Error) => reject(error), steerMessage, getQueuedState }
}
// Which rows the thread has drawn is remembered per session for as long as the page lives: each case
// starts from nothing drawn, or a row of the case before, with the same local id, would claim the thread.
beforeEach(() => {
    resetWaitingPlacement()
})
afterEach(async () => {
    await act(async () => finishRequest?.())
    await waitFor(() => expect(isQueuedOperationPending(sid)).toBe(false))
    finishRequest = undefined
    clearMessageWindow(sid)
    addToast.mockClear()
})

it('shows row-local request feedback before the reply and prevents repeated or competing actions', async () => {
    const view = setup()
    await view.click()
    expect(view.first.getByText('queuedMessages.steerRequesting')).toBeInTheDocument()
    expect(view.second.queryByText('queuedMessages.steerRequesting')).toBeNull()
    expect(screen.queryByText('queuedMessages.deliveryPending')).toBeNull()
    expect(getMessageWindowState(sid).messages.find(message => message.localId === localId)!.invokedAt).toBeNull()
    fireEvent.click(view.button)
    fireEvent.click(view.otherButton)
    for (const name of ['queuedMessages.edit', 'queuedMessages.cancel']) {
        expect(view.second.getByRole('button', { name })).toBeDisabled()
    }
    expect(view.steerMessage).toHaveBeenCalledTimes(1)
    await view.reply({ status: 'steered', localId })
    expect(view.first.queryByText('queuedMessages.steerRequesting')).toBeNull()
    expect(view.first.getByText('queuedMessages.deliveryPending')).toBeInTheDocument()
    expect(getMessageWindowState(sid).messages.find(message => message.localId === localId)!.invokedAt).toBeNull()
    act(() => markMessagesConsumed(sid, [localId], 2000, true))
    await waitFor(() => expect(screen.queryByText('Correction one')).toBeNull())
    expect(getMessageWindowState(sid).messages.find(message => message.localId === localId)!.invokedAt).toBe(2000)
})

it('lets pending and actual pickup events supersede an outstanding HTTP reply', async () => {
    const view = setup()
    await view.click()
    act(() => markMessagesDispatching(sid, [localId]))
    expect(view.first.queryByText('queuedMessages.steerRequesting')).toBeNull()
    expect(view.first.getByText('queuedMessages.deliveryPending')).toBeInTheDocument()
    act(() => markMessagesConsumed(sid, [localId], 2000, true))
    await waitFor(() => expect(screen.queryByText('Correction one')).toBeNull())
    await view.reply({ status: 'steered', localId })
    expect(view.getQueuedState).not.toHaveBeenCalled()
    expect(screen.queryByText('queuedMessages.steerRequesting')).toBeNull()
    expect(screen.queryByText('queuedMessages.deliveryPending')).toBeNull()
})

it('preserves a genuine unknown event and explicit resolution after the request completes', async () => {
    const view = setup()
    await view.click()
    act(() => markMessagesIndeterminate(sid, [localId]))
    expect(view.first.queryByText('queuedMessages.steerRequesting')).toBeNull()
    expect(view.first.getByText('queuedMessages.steerOutcomeUnknown')).toBeInTheDocument()
    await view.reply({ status: 'steered', localId })
    expect(view.getQueuedState).not.toHaveBeenCalled()
    expect(view.first.getByRole('button', { name: 'queuedMessages.retryOutcome' })).toBeEnabled()
    expect(view.first.getByRole('button', { name: 'queuedMessages.cancel' })).toBeEnabled()
})

it.each(['failed', 'network'])('clears request feedback after %s without claiming pickup', async (failure) => {
    const view = setup()
    await view.click()
    expect(view.first.getByText('queuedMessages.steerRequesting')).toBeInTheDocument()
    if (failure === 'failed') {
        await view.reply({ status: 'failed', localId, error: 'No active turn' })
    } else {
        await act(async () => view.reject(new Error('offline')))
        await waitFor(() => expect(isQueuedOperationPending(sid)).toBe(false))
    }
    expect(view.first.queryByText('queuedMessages.steerRequesting')).toBeNull()
    expect(view.first.getByRole('button', { name: 'queuedMessages.steer' })).toBeEnabled()
    expect(getMessageWindowState(sid).messages.find(message => message.localId === localId)!.invokedAt).toBeNull()
    expect(addToast).toHaveBeenCalledTimes(1)
})
