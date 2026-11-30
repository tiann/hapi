import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import { clearMessageWindow, ingestIncomingMessages } from '@/lib/message-window-store'
import { resetWaitingPlacement } from '@/lib/pending-messages'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { QueuedMessageActionsProvider } from './queuedMessageActions'
import { PendingPanelHost } from './PendingPanel'
import { THREAD_SIDE_PANEL_WITH_SCRIM_STRIP_CLASS } from './ThreadSidePanel'

const MINUTE = 60_000
const sid = 'pending-session'

const mocks = vi.hoisted(() => ({ setText: vi.fn() }))
vi.mock('@assistant-ui/react', () => ({
    useAui: () => ({ composer: () => ({ getState: () => ({ text: '' }), setText: mocks.setText }) }),
    useAuiState: () => '',
}))

function scheduled(text: string, inMs: number, localId: string): DecryptedMessage {
    return {
        id: `server-${localId}`, localId, seq: 1, createdAt: 1, invokedAt: null, scheduledAt: Date.now() + inMs, status: 'queued',
        content: { role: 'user', content: { type: 'text', text } },
    } as DecryptedMessage
}

/**
 * The panel where the session puts it, with the two things around it that matter to it: the thread
 * it opens over, and the composer the user may go back to. Whether it is open is the session's to
 * keep, as in the chat.
 */
function Host(props: { api: ApiClient; queryClient: QueryClient; agentBusy?: boolean; threadAtTail?: boolean; initiallyOpen?: boolean; onOpenChange?: (open: boolean) => void }) {
    const [open, setOpen] = useState(props.initiallyOpen ?? false)
    const { queryClient } = props
    return (
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <ToastProvider>
                    <QueuedMessageActionsProvider api={props.api} sessionId={sid} pendingSchedule={null} pendingScheduleRevision={0}>
                        <div className="relative flex flex-1 flex-col">
                            <div data-testid="thread">the conversation</div>
                            <PendingPanelHost
                                sessionId={sid}
                                agentBusy={props.agentBusy ?? false}
                                threadAtTail={props.threadAtTail ?? true}
                                open={open}
                                onOpenChange={(next) => {
                                    setOpen(next)
                                    props.onOpenChange?.(next)
                                }}
                            />
                        </div>
                        <div data-testid="composer-shell">
                            <input aria-label="Message" />
                        </div>
                    </QueuedMessageActionsProvider>
                </ToastProvider>
            </I18nProvider>
        </QueryClientProvider>
    )
}

/** A message sent while the agent was working: it waits in the panel until the agent is free. */
function waiting(text: string, localId: string, seq: number, overrides: Partial<DecryptedMessage> = {}): DecryptedMessage {
    return {
        id: `server-${localId}`, localId, seq, createdAt: seq, invokedAt: null, scheduledAt: null, status: 'queued',
        content: { role: 'user', content: { type: 'text', text } },
        ...overrides,
    } as DecryptedMessage
}

type Options = {
    waiting?: DecryptedMessage[]
    /** The agent is working: what waits for it is the panel's, not the thread's. */
    agentBusy?: boolean
    /** The thread is at the end of the conversation; false while it shows an older part of it. */
    threadAtTail?: boolean
    scheduled?: DecryptedMessage[]
    open?: boolean
}

function mount(options: Options = {}) {
    const api = {
        cancelMessage: vi.fn(async (_sessionId: string, messageId: string) => ({ status: 'cancelled', localId: messageId.replace('server-', '') })),
    } as unknown as ApiClient
    ingestIncomingMessages(sid, [...(options.waiting ?? []), ...(options.scheduled ?? [])])
    const onOpenChange = vi.fn()
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    const view = render(<Host api={api} queryClient={queryClient} agentBusy={options.agentBusy} threadAtTail={options.threadAtTail} initiallyOpen={options.open} onOpenChange={onOpenChange} />)
    return { api, onOpenChange, queryClient, ...view }
}

/**
 * The clock held still at ten in the morning of a November day, wherever and whenever the test runs.
 * A day far ahead: the session's rows are judged against a clock that remembers when it was last
 * read (see useScheduledReleaseTick), in a test that ran before this one.
 */
function holdTheClock() {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2099, 10, 3, 10, 0))
}

const tab = () => screen.queryByTestId('pending-panel-tab')
const panel = () => screen.queryByRole('dialog', { name: 'Pending' })
const panelRows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="pending-panel-row"]')]
function opened() {
    fireEvent.click(tab()!)
    return screen.findByRole('dialog', { name: 'Pending' })
}

beforeEach(() => {
    mocks.setText.mockReset()
    clearMessageWindow(sid)
    // Which rows the thread has shown is remembered per session for as long as the page lives: each
    // case starts from nothing shown, or a row of the case before, with the same local id, would claim the thread.
    resetWaitingPlacement()
})
afterEach(() => {
    cleanup()
    vi.useRealTimers()
    clearMessageWindow(sid)
})

describe('the messages waiting for the agent', () => {
    const rowTexts = () => panelRows().map((row) => row.textContent ?? '')

    it('while the agent is working, they are the panel\'s: the tab counts them, and names no next time', async () => {
        await mount({ waiting: [waiting('typed during the turn', 'l-a', 3), waiting('typed behind it', 'l-b', 4)], agentBusy: true })
        expect(tab()).toHaveAttribute('aria-label', 'Pending: 2')
        expect(panel()).toBeNull()
    })

    it('lists them under their heading, in the order the agent takes them, each saying where it stands in the line', async () => {
        await mount({
            waiting: [waiting('typed behind it', 'l-b', 4), waiting('typed during the turn', 'l-a', 3)],
            agentBusy: true,
            open: true,
        })
        const opened = await screen.findByRole('dialog', { name: 'Pending' })
        const heading = within(opened).getByRole('heading', { name: 'In line to send' })
        expect(heading.parentElement!.textContent).toBe('In line to send· 2')
        expect(rowTexts()).toEqual([
            expect.stringContaining('typed during the turn'),
            expect.stringContaining('typed behind it'),
        ])
        expect(within(panelRows()[0]!).getByText('Queued · waiting for the agent')).toBeTruthy()
        expect(within(panelRows()[1]!).getByText('Queued · 2 in line to send')).toBeTruthy()
    })

    it('keeps what is still unsettled about a delivery ahead of its place in the line', async () => {
        await mount({
            waiting: [waiting('cannot be made out', 'l-a', 3, { deliveryState: 'indeterminate' }), waiting('behind it', 'l-b', 4)],
            agentBusy: true,
            open: true,
        })
        await screen.findByRole('dialog', { name: 'Pending' })
        expect(panelRows()[0]).toHaveTextContent('Delivery outcome unknown')
        expect(panelRows()[0]).not.toHaveTextContent('Queued ·')
        expect(panelRows()[1]).toHaveTextContent('Queued · 2 in line to send')
    })

    it('gives each of them the edit and cancel of the session', async () => {
        const view = await mount({ waiting: [waiting('typed during the turn', 'l-a', 3)], agentBusy: true, open: true })
        await screen.findByRole('dialog', { name: 'Pending' })
        fireEvent.click(within(panelRows()[0]!).getByRole('button', { name: 'Cancel message' }))
        await waitFor(() => expect(view.api.cancelMessage).toHaveBeenCalledWith(sid, 'server-l-a', {}))
        // Gone from the panel, and with it the panel: nothing else waits there.
        await waitFor(() => expect(panel()).toBeNull())
        expect(tab()).toBeNull()
    })

    it('hands the first of them to the thread once the agent is free, and keeps the others', async () => {
        const view = await mount({ waiting: [waiting('typed during the turn', 'l-a', 3), waiting('typed behind it', 'l-b', 4)], agentBusy: true, open: true })
        await screen.findByRole('dialog', { name: 'Pending' })
        expect(panelRows()).toHaveLength(2)
        view.rerender(<Host api={view.api} queryClient={view.queryClient} agentBusy={false} initiallyOpen onOpenChange={vi.fn()} />)
        // The first is on its way into the thread now; the second still waits here, first in line.
        await waitFor(() => expect(panelRows()).toHaveLength(1))
        expect(panelRows()[0]).toHaveTextContent('typed behind it')
        expect(within(panelRows()[0]!).getByText('Queued · waiting for the agent')).toBeTruthy()
    })

    it('while the thread shows an older part of the conversation, a message the thread would show waits here too', async () => {
        await mount({ waiting: [waiting('typed during the turn', 'l-a', 3)], agentBusy: false, threadAtTail: false })
        // The agent is free, but the thread is not at its end: nothing is drawn there.
        expect(tab()).toHaveAttribute('aria-label', 'Pending: 1')
    })

    it('is gone, panel and tab, once the agent has taken them', async () => {
        await mount({ waiting: [waiting('typed during the turn', 'l-a', 3)], agentBusy: true, open: true })
        await screen.findByRole('dialog', { name: 'Pending' })
        act(() => { clearMessageWindow(sid) })
        await waitFor(() => expect(panel()).toBeNull())
        expect(tab()).toBeNull()
    })
})

describe('the pending panel tab', () => {
    it('is not there while nothing is scheduled for later', () => {
        mount()
        expect(tab()).toBeNull()
        expect(panel()).toBeNull()
    })

    it('says how many messages wait there, and when the next one goes out', () => {
        holdTheClock()
        mount({ scheduled: [scheduled('later one', 60 * MINUTE, 'l-later'), scheduled('sooner one', 30 * MINUTE, 'l-sooner')] })
        expect(tab()).not.toBeNull()
        expect(within(tab()!).getByText('2')).toBeTruthy()
        expect(tab()).toHaveAttribute('aria-label', 'Pending: 2, next in 30m')
        // The clock time of that moment, for whoever reads the tab without opening it.
        expect(within(tab()!).getByText('10:30 AM')).toBeTruthy()
    })

    it('is read against the clock again every minute', () => {
        vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
        mount({ scheduled: [scheduled('the report', 90 * MINUTE, 'l-report')] })
        expect(tab()).toHaveAttribute('aria-label', 'Pending: 1, next in 2h')
        // Half an hour on, an hour is left of the hour and a half.
        act(() => { vi.advanceTimersByTime(30 * MINUTE) })
        expect(tab()).toHaveAttribute('aria-label', 'Pending: 1, next in 1h')
    })

    it('is drawn on the right edge, halfway down, over the thread', () => {
        mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')] })
        expect(tab()!.className.split(/\s+/)).toEqual(expect.arrayContaining(['absolute', 'right-0', 'top-1/2', '-translate-y-1/2']))
        // A press opens a dialog, which is what a screen reader is told.
        expect(tab()).toHaveAttribute('aria-haspopup', 'dialog')
    })
})

describe('the pending panel', () => {
    it('opens over the thread on a press, and the tab makes way for it', async () => {
        mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')] })
        expect(panel()).toBeNull()
        const openedPanel = await opened()
        expect(openedPanel).toBeTruthy()
        expect(tab()).toBeNull()
        // The thread is still there under it, with a scrim over it that closes the panel.
        expect(screen.getByTestId('thread')).toBeTruthy()
        // It is one of the thread's side panels, in the same shell as the conversation outline — short of a
        // phone's left edge, so that a strip of the scrim is left to press.
        expect(openedPanel.className.split(/\s+/)).toEqual(expect.arrayContaining(THREAD_SIDE_PANEL_WITH_SCRIM_STRIP_CLASS.split(/\s+/)))
    })

    it('says when the next one goes out', async () => {
        holdTheClock()
        mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')], open: true })
        const openedPanel = await screen.findByRole('dialog', { name: 'Pending' })
        expect(within(openedPanel).getByText('Next in 30m · Nov 3, 10:30 AM')).toBeTruthy()
    })

    it('takes the focus when it opens, so that Escape works after a click', async () => {
        mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')] })
        tab()!.focus()
        await opened()
        expect(document.activeElement).toBe(panel())
    })

    it('closes on its scrim, on its ✕ and on Escape, and the focus goes back to the tab', async () => {
        const view = mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')] })
        await opened()
        // The scrim is the first thing named for closing: it covers the thread.
        const closers = screen.getAllByRole('button', { name: 'Close the pending panel' })
        expect(closers).toHaveLength(2)
        fireEvent.click(closers[0]!)
        await waitFor(() => expect(panel()).toBeNull())
        expect(view.onOpenChange).toHaveBeenLastCalledWith(false)
        expect(tab()).not.toBeNull()
        expect(document.activeElement).toBe(tab())

        await opened()
        fireEvent.click(within(panel()!).getByRole('button', { name: 'Close the pending panel' }))
        await waitFor(() => expect(panel()).toBeNull())
        expect(document.activeElement).toBe(tab())

        await opened()
        fireEvent.keyDown(panel()!, { key: 'Escape' })
        await waitFor(() => expect(panel()).toBeNull())
        expect(document.activeElement).toBe(tab())
    })

    it('takes the focus once, as it opens: from then on the focus is the user\'s to move inside it', async () => {
        const view = mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')], open: true })
        const openedPanel = await screen.findByRole('dialog', { name: 'Pending' })
        expect(document.activeElement).toBe(openedPanel)
        // The user moves on to a button of the panel, and the session around it renders again, as it does
        // all the while a conversation is streaming.
        const button = within(openedPanel).getByRole('button', { name: 'Edit message' })
        act(() => { button.focus() })
        view.rerender(<Host api={view.api} queryClient={view.queryClient} initiallyOpen onOpenChange={vi.fn()} />)
        expect(document.activeElement).toBe(button)
    })

    it('stays open on the Escape that dismisses an IME candidate list', async () => {
        mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')], open: true })
        const openedPanel = await screen.findByRole('dialog', { name: 'Pending' })
        fireEvent.keyDown(openedPanel, { key: 'Escape', isComposing: true })
        expect(panel()).not.toBeNull()
    })

    it('does not take the scrim landing the focus for a leaving: the press closes it, with the focus going back to the tab', async () => {
        mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')] })
        await opened()
        // What a mouse does to a button it is pressed on: the focus lands before the click.
        const scrim = document.querySelector<HTMLElement>('[data-thread-side-panel-scrim]')!
        act(() => { scrim.focus() })
        expect(panel()).not.toBeNull()
        fireEvent.click(scrim)
        await waitFor(() => expect(panel()).toBeNull())
        expect(document.activeElement).toBe(tab())
    })

    it('closes when the focus leaves it: the user went back to the composer', async () => {
        const view = mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')] })
        await opened()
        const message = screen.getByRole('textbox', { name: 'Message' })
        act(() => { message.focus() })
        await waitFor(() => expect(panel()).toBeNull())
        // The focus stays where the user put it.
        expect(document.activeElement).toBe(message)
        expect(view.onOpenChange).toHaveBeenLastCalledWith(false)
    })

    it('closes by itself when the last row is gone, and the tab goes with it', async () => {
        const view = mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')], open: true })
        await screen.findByRole('dialog', { name: 'Pending' })
        expect(panelRows()).toHaveLength(1)
        // It was cancelled from another device, or its time came: it is not in the panel's list any more.
        act(() => { clearMessageWindow(sid) })
        await waitFor(() => expect(panel()).toBeNull())
        expect(view.onOpenChange).toHaveBeenLastCalledWith(false)
        expect(tab()).toBeNull()
    })

    it('lists the scheduled sends, soonest first, each with the edit and cancel of the session', async () => {
        const view = mount({
            scheduled: [scheduled('later one', 60 * MINUTE, 'l-later'), scheduled('sooner one', 30 * MINUTE, 'l-sooner')],
            open: true,
        })
        await screen.findByRole('dialog', { name: 'Pending' })
        const heading = screen.getByRole('heading', { name: 'Scheduled sends' })
        expect(heading.textContent).toBe('Scheduled sends')
        expect(heading.parentElement!.textContent).toBe('Scheduled sends· 2')
        expect(panelRows().map((row) => row.textContent)).toEqual([
            expect.stringContaining('sooner one'),
            expect.stringContaining('later one'),
        ])
        expect(within(panelRows()[0]!).getByText(/^Scheduled for /)).toBeTruthy()
        // Edit takes the text back to the composer, once the hub has dropped the message.
        fireEvent.click(within(panelRows()[0]!).getByRole('button', { name: 'Edit message' }))
        await waitFor(() => expect(view.api.cancelMessage).toHaveBeenCalledWith(sid, 'server-l-sooner', {}))
        await waitFor(() => expect(mocks.setText).toHaveBeenCalledWith('sooner one'))
        // Gone from the panel; the other one is left.
        await waitFor(() => expect(panelRows()).toHaveLength(1))
        expect(panelRows()[0]).toHaveTextContent('later one')

        // Cancel drops the other at the hub, and with it the panel: there is nothing left to show.
        fireEvent.click(within(panelRows()[0]!).getByRole('button', { name: 'Cancel message' }))
        await waitFor(() => expect(view.api.cancelMessage).toHaveBeenCalledWith(sid, 'server-l-later', {}))
        await waitFor(() => expect(panel()).toBeNull())
        expect(tab()).toBeNull()
    })

    it('starts closed, wherever the session was last left', () => {
        mount({ scheduled: [scheduled('the report', 30 * MINUTE, 'l-report')] })
        expect(panel()).toBeNull()
        expect(tab()).not.toBeNull()
    })
})
