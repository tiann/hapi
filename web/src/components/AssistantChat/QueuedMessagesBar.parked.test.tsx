import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import { clearMessageWindow, ingestIncomingMessages, markMessagesConsumed } from '@/lib/message-window-store'
import { PARKED_AFTER_MS, noteStopped, resetParkedMessages } from '@/lib/parked-messages'
import { isQueuedOperationPending } from '@/lib/queued-edit-recovery'
import { QueuedMessagesBar } from './QueuedMessagesBar'

const { addToast } = vi.hoisted(() => ({ addToast: vi.fn() }))
vi.mock('@assistant-ui/react', () => ({
    useAui: () => ({ composer: () => ({ getState: () => ({ text: '' }) }) }),
    useAuiState: () => '',
}))
vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@/lib/toast-context', () => ({ useToast: () => ({ addToast }) }))

const sid = 'parked-rows'
function seed(...rows: Array<{ id: string; text: string; scheduledAt?: number }>) {
    ingestIncomingMessages(sid, rows.map((row, index) => ({
        id: `server-${row.id}`, localId: `local-${row.id}`, seq: index + 1, createdAt: 1000 + index,
        invokedAt: null, status: 'sent', scheduledAt: row.scheduledAt ?? null,
        content: { role: 'user', content: { type: 'text', text: row.text } },
    } as DecryptedMessage)))
}
function renderBar(props: Partial<Parameters<typeof QueuedMessagesBar>[0]> = {}) {
    const deliverQueuedMessageNow = vi.fn().mockResolvedValue({ status: 'delivered', localId: 'local-one' })
    const resumeSession = vi.fn().mockResolvedValue(sid)
    const api = { deliverQueuedMessageNow } as unknown as ApiClient
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    const view = render(<QueryClientProvider client={client}>
        <QueuedMessagesBar
            sessionId={sid}
            api={api}
            pendingSchedule={null}
            pendingScheduleRevision={0}
            agentBusy={false}
            resumeSession={resumeSession}
            {...props}
        />
    </QueryClientProvider>)
    const row = (text: string) => within(screen.getByText(text).closest('li')!)
    return { ...view, row, deliverQueuedMessageNow, resumeSession, rerender: (next: Partial<Parameters<typeof QueuedMessagesBar>[0]>) => view.rerender(
        <QueryClientProvider client={client}>
            <QueuedMessagesBar sessionId={sid} api={api} pendingSchedule={null} pendingScheduleRevision={0} agentBusy={false} resumeSession={resumeSession} {...props} {...next} />
        </QueryClientProvider>
    ) }
}

beforeEach(() => {
    resetParkedMessages()
    clearMessageWindow(sid)
})
afterEach(() => {
    clearMessageWindow(sid)
    resetParkedMessages()
    addToast.mockClear()
    vi.useRealTimers()
})

it('nothing is parked while the agent is on a turn, and a row is parked once it has waited with the agent free', async () => {
    vi.useFakeTimers()
    seed({ id: 'one', text: 'Behind the turn' })
    const view = renderBar({ agentBusy: true })
    expect(view.row('Behind the turn').queryByText('queuedMessages.parked')).toBeNull()
    // The turn is over, and the agent does not take the row
    view.rerender({ agentBusy: false })
    expect(view.row('Behind the turn').queryByText('queuedMessages.parked')).toBeNull()
    // A turn that ends normally has the agent take the next row at once: it is given a moment
    await act(async () => { await vi.advanceTimersByTimeAsync(PARKED_AFTER_MS - 100) })
    expect(view.row('Behind the turn').queryByText('queuedMessages.parked')).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    const row = view.row('Behind the turn')
    expect(row.getByText('queuedMessages.parked')).toBeInTheDocument()
    expect(row.getByTestId('queued-row-send')).toHaveTextContent('queuedMessages.sendParked')
    expect(row.queryByRole('button', { name: 'queuedMessages.deliverNow' })).toBeNull()
    // Edit and Cancel are where they were
    expect(row.getByRole('button', { name: 'Edit queued message' })).toBeEnabled()
    expect(row.getByRole('button', { name: 'Cancel queued message' })).toBeEnabled()
})

it('after a stop a row is parked at once, with no wait', () => {
    noteStopped(sid, true)
    seed({ id: 'one', text: 'Left by the stop' })
    const view = renderBar()
    expect(view.row('Left by the stop').getByText('queuedMessages.parked')).toBeInTheDocument()
    expect(view.row('Left by the stop').getByTestId('queued-row-send')).toBeInTheDocument()
})

it('a row that is not parked keeps the arrow for "send now"', () => {
    seed({ id: 'one', text: 'Merely waiting' })
    const view = renderBar()
    const row = view.row('Merely waiting')
    expect(row.queryByText('queuedMessages.parked')).toBeNull()
    expect(row.getByRole('button', { name: 'queuedMessages.deliverNow' })).toBeInTheDocument()
    expect(row.queryByTestId('queued-row-send')).toBeNull()
})

it('Send on a parked row asks for that row to be delivered now, once, and the row goes when it is taken', async () => {
    noteStopped(sid, true)
    seed({ id: 'one', text: 'Left by the stop' }, { id: 'two', text: 'Also left' })
    const view = renderBar()
    fireEvent.click(view.row('Left by the stop').getByTestId('queued-row-send'))
    await act(async () => {})
    expect(view.deliverQueuedMessageNow).toHaveBeenCalledTimes(1)
    expect(view.deliverQueuedMessageNow).toHaveBeenCalledWith(sid, 'server-one')
    // The agent takes it: the row is gone, and the other is still parked
    act(() => markMessagesConsumed(sid, ['local-one'], 2000, true))
    await waitFor(() => expect(screen.queryByText('Left by the stop')).toBeNull())
    expect(view.row('Also left').getByText('queuedMessages.parked')).toBeInTheDocument()
    expect(isQueuedOperationPending(sid)).toBe(false)
})

it('a row is no longer parked once the agent works again', () => {
    noteStopped(sid, true)
    seed({ id: 'one', text: 'Left by the stop' })
    const view = renderBar()
    expect(view.row('Left by the stop').getByText('queuedMessages.parked')).toBeInTheDocument()
    view.rerender({ agentBusy: true })
    expect(view.row('Left by the stop').queryByText('queuedMessages.parked')).toBeNull()
})

it('a row scheduled for later is the scheduler\'s to send: it is never parked', () => {
    noteStopped(sid, true)
    seed({ id: 'one', text: 'Tomorrow at nine', scheduledAt: Date.now() + 60_000 })
    const view = renderBar()
    expect(view.row('Tomorrow at nine').queryByText('queuedMessages.parked')).toBeNull()
})

it('for a parked row of an offline session the button resumes the session, and nothing is asked of an agent', async () => {
    noteStopped(sid, true)
    seed({ id: 'one', text: 'Left by the forced stop' })
    const view = renderBar({ sessionOffline: true })
    const button = view.row('Left by the forced stop').getByTestId('queued-row-resume-send')
    expect(button).toHaveTextContent('queuedMessages.resumeAndSend')
    expect(view.row('Left by the forced stop').queryByTestId('queued-row-send')).toBeNull()
    fireEvent.click(button)
    await act(async () => {})
    expect(view.resumeSession).toHaveBeenCalledTimes(1)
    expect(view.resumeSession).toHaveBeenCalledWith(sid)
    expect(view.deliverQueuedMessageNow).not.toHaveBeenCalled()
})

it('an offline session that cannot be resumed leaves a parked row with its label and nothing to press', () => {
    noteStopped(sid, true)
    seed({ id: 'one', text: 'Left behind' })
    const view = renderBar({ sessionOffline: true, resumeSession: undefined })
    const row = view.row('Left behind')
    expect(row.getByText('queuedMessages.parked')).toBeInTheDocument()
    expect(row.queryByTestId('queued-row-resume-send')).toBeNull()
    expect(row.queryByTestId('queued-row-send')).toBeNull()
})

it('a session that is online and can be resumed has no "resume and send": its rows are sent to its agent', () => {
    noteStopped(sid, true)
    seed({ id: 'one', text: 'Left by the stop' })
    const view = renderBar({ sessionOffline: false })
    expect(view.row('Left by the stop').queryByTestId('queued-row-resume-send')).toBeNull()
    expect(view.row('Left by the stop').getByTestId('queued-row-send')).toBeInTheDocument()
})

it('the hub refuses deliver-now for a shared-native session: a parked row there says so, with nothing to send it', () => {
    noteStopped(sid, true)
    seed({ id: 'one', text: 'Left by the stop' })
    const view = renderBar({ sharedNative: true })
    const row = view.row('Left by the stop')
    expect(row.getByText('queuedMessages.parked')).toBeInTheDocument()
    expect(row.queryByTestId('queued-row-send')).toBeNull()
})

it('two sessions are judged apart', () => {
    noteStopped(sid, true)
    seed({ id: 'one', text: 'Left by the stop' })
    const view = renderBar()
    expect(view.row('Left by the stop').getByText('queuedMessages.parked')).toBeInTheDocument()
    view.unmount()
    clearMessageWindow(sid)
    // The same row under another session, which has not been stopped: nothing is parked there
    ingestIncomingMessages('other-session', [{
        id: 'server-one', localId: 'local-one', seq: 1, createdAt: 1000, invokedAt: null, status: 'sent',
        content: { role: 'user', content: { type: 'text', text: 'Left by the stop' } },
    } as DecryptedMessage])
    render(<QueryClientProvider client={new QueryClient()}>
        <QueuedMessagesBar sessionId="other-session" api={null} pendingSchedule={null} pendingScheduleRevision={0} agentBusy={false} />
    </QueryClientProvider>)
    expect(screen.getByText('Left by the stop').closest('li')!.textContent).not.toContain('queuedMessages.parked')
})
