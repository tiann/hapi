import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionList } from './SessionList'

vi.mock('@/hooks/queries/useFeatures', () => ({
    useFeatures: () => ({
        features: {
            githubPrAwareness: { enabled: true, envControlled: false },
            prChipDisplay: undefined
        },
        isLoading: false,
        error: null
    })
}))

afterEach(() => {
    cleanup()
    localStorage.removeItem('hapi-session-preview-limit')
    localStorage.removeItem('hapi-pin-in-progress-sessions')
})

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
    return {
        active: false,
        thinking: false,
        activeAt: 0,
        updatedAt: 1,
        metadata: null,
        metadataVersion: 0,
        agentStateVersion: 0,
        todosUpdatedAt: 0,
        todoProgress: null,
        pendingRequestsCount: 0,
        pendingRequestKinds: [],
        pendingRequests: [],
        backgroundTaskCount: 0,
        futureScheduledMessageCount: 0,
        nextScheduledAt: null,
        attachedJob: null,
        attachedJobUpdatedAt: 0,
        model: null,
        effort: null,
        ...overrides
    }
}

describe('SessionList PR chip', () => {
    it('restores focus to the search result when Escape is pressed on its menu PR link', async () => {
        const onClose = vi.fn()
        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider><I18nProvider><SessionList
                    sessions={[makeSession({ id: 'linked', active: true, metadata: {
                        path: '/tmp/demo', name: 'Linked session', externalRefs: [{
                            kind: 'github_pr', repo: 'tiann/hapi', number: 2963,
                            url: 'https://github.com/tiann/hapi/pull/2963', role: 'primary', source: 'user', linkedAt: 1,
                        }],
                    } })]}
                    searchDialog={{ shortcut: 'mod+k', onClose, onCloseAutoFocus: vi.fn() }}
                    onSelect={vi.fn()} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null}
                /></I18nProvider></ToastProvider>
            </QueryClientProvider>
        )
        const dialog = within(screen.getByRole('dialog'))
        const project = dialog.getByTitle('/tmp/demo')
        const row = dialog.getByRole('button', { name: /^Linked session\b/ })
        fireEvent.keyDown(project, { key: 'F10', shiftKey: true })
        fireEvent.contextMenu(row)
        expect(dialog.getAllByRole('menu')).toHaveLength(2)

        const link = within(dialog.getByTestId('session-action-menu-linked-pr')).getByRole('link')
        link.focus()
        fireEvent.keyDown(link, { key: 'Escape' })

        await waitFor(() => expect(row).toHaveFocus())
        expect(onClose).not.toHaveBeenCalled()
    })

    it('renders an interactive PR chip beside the row button that opens the PR', async () => {
        const onSelect = vi.fn()
        render(
            <QueryClientProvider
                client={new QueryClient({
                    defaultOptions: {
                        queries: { retry: false },
                        mutations: { retry: false }
                    }
                })}
            >
                <ToastProvider>
                    <I18nProvider>
                        <SessionList
                            sessions={[makeSession({
                                id: 'sess-pr',
                                metadata: {
                                    path: '/tmp/demo',
                                    name: 'PR linked session',
                                    externalRefs: [{
                                        kind: 'github_pr',
                                        repo: 'tiann/hapi',
                                        number: 1163,
                                        url: 'https://github.com/tiann/hapi/pull/1163',
                                        role: 'primary',
                                        source: 'user',
                                        linkedAt: 1
                                    }]
                                }
                            })]}
                            selectedSessionId={null}
                            onSelect={onSelect}
                            onNewSession={vi.fn()}
                            onRefresh={vi.fn()}
                            isLoading={false}
                            renderHeader={false}
                            api={null}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        // Upstream now starts inactive project groups collapsed.
        fireEvent.click(screen.getByTitle('/tmp/demo'))
        const chip = await screen.findByTestId('session-pr-chip')
        expect(chip.tagName).toBe('A')
        expect(chip).toHaveAttribute('href', 'https://github.com/tiann/hapi/pull/1163')
        expect(chip).toHaveTextContent(/#1163/)
        expect(chip.closest('button')).toBeNull()

        fireEvent.click(chip)
        expect(onSelect).not.toHaveBeenCalled()

        // Attention/schedule HoverTooltips use group-focus-visible/session-row;
        // the named group must sit on the focusable row button, not a wrapper div.
        const rowButton = screen.getByRole('button', { name: /PR linked session/i })
        expect(rowButton.className.split(/\s+/)).toContain('group/session-row')
        expect(rowButton.closest('div')?.className.split(/\s+/)).not.toContain('group/session-row')
    })

    it('reserves PR chip padding for two quick actions on a pinned active row', async () => {
        render(
            <QueryClientProvider
                client={new QueryClient({
                    defaultOptions: {
                        queries: { retry: false },
                        mutations: { retry: false }
                    }
                })}
            >
                <ToastProvider>
                    <I18nProvider>
                        <SessionList
                            sessions={[makeSession({
                                id: 'sess-pr-pinned',
                                active: true,
                                pinned: true,
                                metadata: {
                                    path: '/tmp/demo',
                                    name: 'Pinned PR session',
                                    externalRefs: [{
                                        kind: 'github_pr',
                                        repo: 'tiann/hapi',
                                        number: 1163,
                                        url: 'https://github.com/tiann/hapi/pull/1163',
                                        role: 'primary',
                                        source: 'user',
                                        linkedAt: 1
                                    }]
                                }
                            })]}
                            selectedSessionId={null}
                            onSelect={vi.fn()}
                            onNewSession={vi.fn()}
                            onRefresh={vi.fn()}
                            isLoading={false}
                            renderHeader={false}
                            api={null}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByTitle('/tmp/demo'))
        const chip = await screen.findByTestId('session-pr-chip')
        const row = chip.closest('.session-list-row')
        expect(row).toHaveAttribute('data-quick-action-count', '2')
        const chipWrap = screen.getByTestId('session-pr-chip-wrap')
        // Archive/unpin sit on the title line; the metadata chip must not
        // reserve their width or todos collide with the overlay link.
        expect(chipWrap.style.paddingRight).toBe('')
    })
})
