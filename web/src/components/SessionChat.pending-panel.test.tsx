import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import { SessionChat } from './SessionChat'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { clearMessageWindow, ingestIncomingMessages } from '@/lib/message-window-store'
import { resetWaitingPlacement } from '@/lib/pending-messages'
import type { DecryptedMessage, Session } from '@/types/api'

vi.mock('@tanstack/react-router', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    useNavigate: () => async () => {}
}))
// The terminal itself needs a PTY; here only where it is drawn matters.
vi.mock('@/components/AgentTerminal/AgentTerminalView', () => ({
    AgentTerminalView: (props: { visible: boolean; className?: string }) => (
        <div data-testid="agent-terminal" data-visible={String(props.visible)} className={props.className} />
    )
}))

class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
}
if (typeof globalThis.ResizeObserver === 'undefined') {
    ;(globalThis as Record<string, unknown>).ResizeObserver = ResizeObserverStub
}
if (typeof Element.prototype.scrollTo !== 'function') {
    Element.prototype.scrollTo = function scrollTo() {}
}

function makeSession(metadata: Record<string, unknown> = {}): Session {
    return {
        id: 'ses-1',
        active: true,
        thinking: false,
        activeTurnStartedAt: null,
        metadata: { flavor: 'claude', path: '/repo', host: 'machine', permissionMode: 'default', ...metadata },
        permissionMode: 'default'
    } as unknown as Session
}

const rows: DecryptedMessage[] = [
    { id: 'u1', seq: 1, localId: 'u1-local', createdAt: 1000, invokedAt: 1000,
        content: { role: 'user', content: { type: 'text', text: 'first question' } } }
]

/** The same conversation with an answer under a heading: enough for the conversation outline to have something to list. */
const answered: DecryptedMessage[] = [
    ...rows,
    {
        id: 'a1', seq: 2, createdAt: 2000, role: 'assistant',
        content: { role: 'assistant', content: { type: 'text', text: '## What was found\n\nthe answer' } },
    } as unknown as DecryptedMessage,
]

/** A message sent while the agent was working: it waits in the pending panel until the agent is free. */
function waitingRow(localId: string, text: string, seq: number): DecryptedMessage {
    return { id: `server-${localId}`, localId, seq, createdAt: 1_000 + seq, invokedAt: null, scheduledAt: null, status: 'queued',
        content: { role: 'user', content: { type: 'text', text } } } as DecryptedMessage
}

/** A message scheduled for an hour ahead: not sent yet, so it waits in the pending panel. */
function scheduledRow(): DecryptedMessage {
    return { id: 'u2', seq: 2, localId: 'u2-local', createdAt: 2_000, invokedAt: null, scheduledAt: Date.now() + 60 * 60_000, status: 'queued',
        content: { role: 'user', content: { type: 'text', text: 'the report' } } } as DecryptedMessage
}

function shell(
    api: Record<string, unknown>,
    metadata: Record<string, unknown> = {},
    messages: DecryptedMessage[] = rows,
    extra: Record<string, unknown> = {}
) {
    api.fetchTranscriptionProviders = vi.fn(async () => [])
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return (
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <ToastProvider>
                    <SessionChat
                        api={api as unknown as ApiClient}
                        session={makeSession(metadata)}
                        messages={messages}
                        messagesWarning={null}
                        hasMoreMessages={false}
                        isSyncingTail={false}
                        isCatchingUpFromCache={false}
                        cachedTailFirstFrame={false}
                        isLoadingMoreMessages={false}
                        isSending={false}
                        viewMode="tail"
                        messagesVersion={0}
                        historyVersion={0}
                        tailRevision={0}
                        onBack={() => {}}
                        onRefresh={() => {}}
                        onLoadMore={async () => 'terminal-stop' as never}
                        onCancelLoadMore={() => {}}
                        onSend={async () => false}
                        onViewModeChange={() => {}}
                        onJumpToTail={() => {}}
                        {...extra}
                    />
                </ToastProvider>
            </I18nProvider>
        </QueryClientProvider>
    )
}

const tab = () => screen.queryByTestId('pending-panel-tab')
const panel = () => screen.queryByRole('dialog', { name: 'Pending' })
/** What holds the composer: a panel open over the conversation takes its place on a phone. Found from the
 *  tab, or from the panel that takes the tab's place while it is open. */
const composerBlock = () => (tab() ?? panel())!.closest('.relative')!.nextElementSibling as HTMLElement
/** The header's outline switch, named for what a press does. (The scrim over the thread, which closes the
 *  outline too, goes by the same name while it is open; the switch is the one that says whether it is open.) */
const outlineToggle = () => screen.getAllByRole('button', { name: /^(Conversation outline|Close outline)$/ })
    .find((button) => button.hasAttribute('aria-pressed'))!

describe('the pending panel in the chat', () => {
    afterEach(() => {
        cleanup()
        vi.restoreAllMocks()
        clearMessageWindow('ses-1')
        resetWaitingPlacement()
    })

    it('keeps a message waiting for the agent out of the thread while the agent is working: it is behind the tab', async () => {
        // Sent while the agent was working: it cannot go anywhere until the turn ends, so it is not
        // drawn in the conversation — a long one standing there would cover the answer being written.
        render(shell({}, {}, rows, { session: { ...makeSession(), thinking: true } as Session }))
        ingestIncomingMessages('ses-1', [waitingRow('w1', 'the follow-up, sent during the turn', 2)])
        const tab = await screen.findByRole('button', { name: 'Pending: 1' })
        expect(document.querySelector('[data-hapi-pending-row]')).toBeNull()
        expect(screen.queryByText('the follow-up, sent during the turn')).toBeNull()

        fireEvent.click(tab)
        const panel = await screen.findByRole('dialog', { name: 'Pending' })
        expect(within(panel).getByText('the follow-up, sent during the turn')).toBeTruthy()
        expect(within(panel).getByText('Queued · waiting for the agent')).toBeTruthy()
        expect(within(panel).getByRole('button', { name: 'Cancel message' })).toBeTruthy()
    })

    it('shows the first waiting message in the thread once the agent is free, and keeps the rest behind the tab', async () => {
        ingestIncomingMessages('ses-1', [waitingRow('w1', 'first in line', 2), waitingRow('w2', 'second in line', 3)])
        const view = render(shell({}, {}, rows, { session: { ...makeSession(), thinking: true } as Session }))
        await screen.findByRole('button', { name: 'Pending: 2' })
        expect(document.querySelector('[data-hapi-pending-row]')).toBeNull()
        // The agent is free: the first is on its way into the thread, the second still waits.
        view.rerender(shell({}, {}, rows))
        await waitFor(() => expect(document.querySelectorAll('[data-hapi-pending-row]')).toHaveLength(1))
        expect(document.querySelector('[data-hapi-pending-row]')).toHaveTextContent('first in line')
        expect(screen.getByRole('button', { name: 'Pending: 1' })).toBeTruthy()
    })

    it('keeps the conversation whole: what is scheduled for later is behind a tab on the thread\'s right edge, not above the composer', async () => {
        ingestIncomingMessages('ses-1', [scheduledRow()])
        render(shell({}))
        const pendingTab = await screen.findByRole('button', { name: /^Pending: 1, next in 1h/ })
        expect(pendingTab.className.split(/\s+/)).toEqual(expect.arrayContaining(['absolute', 'right-0', 'top-1/2']))
        // Nothing of it takes room from the conversation.
        expect(document.querySelector('[data-testid="pending-panel-row"]')).toBeNull()
        expect(panel()).toBeNull()
        expect(composerBlock().className).not.toContain('max-sm:hidden')

        fireEvent.click(pendingTab)
        const opened = await screen.findByRole('dialog', { name: 'Pending' })
        expect(within(opened).getByText('the report')).toBeTruthy()
        expect(composerBlock().className).toContain('max-sm:hidden')

        fireEvent.keyDown(opened, { key: 'Escape' })
        await waitFor(() => expect(panel()).toBeNull())
        expect(composerBlock().className).not.toContain('max-sm:hidden')
        // The tab is back, and the focus with it.
        expect(tab()).not.toBeNull()
        expect(document.activeElement).toBe(tab())
    })

    it('offers nothing to open while nothing is scheduled for later', async () => {
        render(shell({}))
        // The conversation is drawn, and no tab came with it.
        await screen.findByText('first question')
        expect(tab()).toBeNull()
        expect(panel()).toBeNull()
    })

    it('keeps the tab when the terminal replaces the thread, and opens the panel over it', async () => {
        ingestIncomingMessages('ses-1', [scheduledRow()])
        render(shell({}, { startingMode: 'pty' }))
        const pendingTab = await screen.findByRole('button', { name: /^Pending: 1/ })
        expect(screen.getByTestId('agent-terminal')).toHaveAttribute('data-visible', 'false')

        // The header's terminal switch swaps the thread for the terminal, in place (the composer's own button
        // opens the terminal page instead).
        const headerToggle = screen.getByRole('button', { name: 'Terminal', pressed: false })
        fireEvent.click(headerToggle)
        expect(screen.getByTestId('agent-terminal')).toHaveAttribute('data-visible', 'true')
        // The tab was not hidden with the thread: it is drawn beside the terminal, as beside the thread.
        expect(tab()).toBe(pendingTab)
        expect(pendingTab.closest('.hidden')).toBeNull()
        fireEvent.click(pendingTab)
        expect(await screen.findByRole('dialog', { name: 'Pending' })).toBeTruthy()
    })

    it('is never open at the same time as the outline', async () => {
        ingestIncomingMessages('ses-1', [scheduledRow()])
        const view = render(shell({}, {}, answered))
        const pendingTab = await screen.findByRole('button', { name: /^Pending: 1/ })

        // The outline is open; opening the panel closes it.
        fireEvent.click(outlineToggle())
        expect(outlineToggle()).toHaveAccessibleName('Close outline')
        fireEvent.click(pendingTab)
        await screen.findByRole('dialog', { name: 'Pending' })
        expect(outlineToggle()).toHaveAccessibleName('Conversation outline')

        // And the other way round.
        fireEvent.click(outlineToggle())
        expect(outlineToggle()).toHaveAccessibleName('Close outline')
        await waitFor(() => expect(panel()).toBeNull())

        // Or when a link opens the outline: the session list's, for the session that is already open.
        fireEvent.click(tab()!)
        await screen.findByRole('dialog', { name: 'Pending' })
        view.rerender(shell({}, {}, answered, { initialOutlineOpen: true, onInitialOutlineConsumed: () => {} }))
        await waitFor(() => expect(panel()).toBeNull())
        expect(outlineToggle()).toHaveAccessibleName('Close outline')
    })

    it('closes the panel when a scheduled message is taken back to the composer', async () => {
        const api = { cancelMessage: vi.fn(async () => ({ status: 'cancelled', localId: 'u2-local' })) }
        ingestIncomingMessages('ses-1', [scheduledRow()])
        render(shell(api))
        fireEvent.click(await screen.findByRole('button', { name: /^Pending: 1/ }))
        const opened = await screen.findByRole('dialog', { name: 'Pending' })
        fireEvent.click(within(opened).getByRole('button', { name: 'Edit message' }))
        await waitFor(() => expect(api.cancelMessage).toHaveBeenCalledWith('ses-1', 'u2', {}))
        // The text is in the composer now: the user is done with the panel, which closes on its own.
        // Nothing else waits there, so the tab goes too.
        await waitFor(() => expect(panel()).toBeNull())
        expect(tab()).toBeNull()
    })
})
