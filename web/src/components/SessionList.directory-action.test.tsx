import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState, type ReactNode } from 'react'
import { ApiError, type ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { markSessionSeen, markSessionUnread } from '@/lib/sessionLastSeen'
import { SessionList, SessionListSearch } from './SessionList'


const SEARCH_LABEL = 'Search sessions (title, path, Agent, machine name, ID, and more)'
const SEARCH_PLACEHOLDER = 'Search title/path/Agent/machine/ID…'

afterEach(() => {
    cleanup()
    localStorage.removeItem('hapi-session-preview-limit')
    // Explicit off — unset now defaults to `jobs` (session-attached jobs stand).
    localStorage.setItem('hapi-pin-in-progress-sessions', 'off')
    localStorage.removeItem('hapi-session-list-machine-filter')
    localStorage.removeItem('hapi-session-list-status')
    localStorage.removeItem('hapi-session-list-unread-only')
})

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
    return {
        active: false,
        thinking: false,
        activeAt: 0,
        updatedAt: 0,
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

function renderWithProviders(children: ReactNode) {
    const queryClient = new QueryClient({
        defaultOptions: {
            queries: { retry: false },
            mutations: { retry: false },
        }
    })

    return render(
        <QueryClientProvider client={queryClient}>
            <ToastProvider>
                <I18nProvider>
                    {children}
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

function getSessionPath(label: string) {
    const element = screen.getAllByText(label).find((node) => node.getAttribute('title') === label)
    if (!element) {
        throw new Error(`Session path not found: ${label}`)
    }
    return element
}

describe('SessionList directory action', () => {
    it('reopens a locked list session and preserves its lock through a user rename', async () => {
        const renameSession = vi.fn(async () => {})
        const session = makeSession({ id: 'list-locked', updatedAt: Date.now(), metadata: {
            path: '/work/locked', name: 'Locked list title', titleLocked: true, flavor: 'codex'
        } })
        renderWithProviders(<SessionList sessions={[session]} selectedSessionId={session.id} onSelect={vi.fn()}
            onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} renderHeader={false}
            api={{ renameSession } as unknown as ApiClient} />)
        const open = () => {
            fireEvent.contextMenu(screen.getByRole('button', { name: /Locked list title/ }))
            fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
        }
        open()
        expect(screen.getByRole('button', { name: 'Lock title against agent updates' })).toHaveAttribute('aria-pressed', 'true')
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
        open()
        expect(screen.getByRole('button', { name: 'Lock title against agent updates' })).toHaveAttribute('aria-pressed', 'true')
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'New human title' } })
        fireEvent.click(screen.getByRole('button', { name: 'Save' }))
        await waitFor(() => expect(renameSession).toHaveBeenCalledWith('list-locked', 'New human title', undefined))
    })

    it('starts a new session with the project machine and directory', () => {
        const onNewSessionInDirectory = vi.fn()
        const session = makeSession({
            id: 'session-1',
            updatedAt: Date.now(),
            metadata: {
                path: '/home/ubuntu',
                machineId: 'machine-1',
                name: 'Greeting',
                flavor: 'codex',
            }
        })

        renderWithProviders(
            <SessionList
                sessions={[session]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onNewSessionInDirectory={onNewSessionInDirectory}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
                machineLabelsById={{ 'machine-1': 'Mint' }}
            />
        )

        const newSessionButton = screen.getByRole('button', { name: 'New session in this directory' })
        // Touch devices have no hover, so the hover-reveal must not be the base state.
        expect(newSessionButton).toHaveClass('opacity-70')
        expect(newSessionButton).not.toHaveClass('opacity-0')
        fireEvent.click(newSessionButton)

        expect(onNewSessionInDirectory).toHaveBeenCalledWith({
            machineId: 'machine-1',
            directory: '/home/ubuntu',
        })
    })

    it('archives only the live sessions of a project from its context menu', async () => {
        const archiveSession = vi.fn(async () => {})
        const metadata = (name: string, lifecycleState: string) => ({
            path: '/work/proj', machineId: 'machine-1', name, flavor: 'codex', lifecycleState
        })
        renderWithProviders(
            <SessionList
                sessions={[
                    makeSession({ id: 'live', active: true, updatedAt: 3, metadata: metadata('Live', 'running') }),
                    makeSession({ id: 'stale', updatedAt: 2, metadata: metadata('Stale', 'idle') }),
                    makeSession({ id: 'done', updatedAt: 1, metadata: metadata('Done', 'archived') }),
                ]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={{ archiveSession } as unknown as ApiClient}
            />
        )

        fireEvent.contextMenu(screen.getByTitle('/work/proj'))
        expect(screen.getByRole('menuitem', { name: 'Copy path' })).toBeInTheDocument()
        fireEvent.click(screen.getByRole('menuitem', { name: 'Archive all' }))
        expect(screen.getByText('Archive 2 sessions in "proj"?')).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))

        await waitFor(() => expect(archiveSession).toHaveBeenCalledTimes(2))
        expect(archiveSession).toHaveBeenCalledWith('live')
        expect(archiveSession).toHaveBeenCalledWith('stale')
    })

    it('opens the project menu from the keyboard with Shift+F10', () => {
        renderWithProviders(
            <SessionList
                sessions={[makeSession({ id: 's1', metadata: { path: '/work/proj', name: 'S1', flavor: 'codex' } })]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        const header = screen.getByTitle('/work/proj')
        expect(header).toHaveAttribute('tabindex', '0')
        fireEvent.keyDown(header, { key: 'F10', shiftKey: true })
        expect(screen.getByRole('menuitem', { name: 'Copy path' })).toBeInTheDocument()
    })

    it('keeps the sticky project header opaque and aligned with the list viewport', () => {
        const session = makeSession({
            id: 'session-1',
            updatedAt: Date.now(),
            metadata: {
                path: '/home/ubuntu',
                name: 'Greeting',
                flavor: 'codex',
            }
        })

        renderWithProviders(
            <SessionList
                sessions={[session]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        const projectHeader = screen.getByTitle('/home/ubuntu')
        expect(projectHeader).toHaveClass('bg-[var(--app-bg)]')
        expect(projectHeader).toHaveClass('hover:bg-[var(--app-secondary-bg)]')
        expect(projectHeader).not.toHaveClass('hover:bg-[var(--app-subtle-bg)]')

        const listContent = projectHeader.parentElement?.parentElement
        expect(listContent).not.toHaveClass('pt-1')

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const headerRow = screen.getByTestId('session-list-header-row')
        expect(headerRow).toHaveClass('px-2')
        expect(headerRow).toHaveClass('py-1')
        expect(headerRow).toHaveClass('@container')
        expect(headerRow).toHaveClass('flex-nowrap')
        expect(headerRow.className.split(/\s+/)).not.toContain('flex-wrap')
    })

    it('hides the directory action for sessions without path metadata', () => {
        renderWithProviders(
            <SessionList
                sessions={[makeSession({ id: 'session-without-path' })]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onNewSessionInDirectory={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        expect(screen.queryByRole('button', { name: 'New session in this directory' })).toBeNull()
    })
})

describe('SessionList time filter', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        vi.setSystemTime(new Date(2026, 6, 18, 12))
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it('opens the date filter from the unified menu and filters without expanding search', () => {
        const recent = makeSession({
            id: 'recent',
            updatedAt: Date.now(),
            metadata: { path: '/work/recent', name: 'Recent session' }
        })
        const old = makeSession({
            id: 'old',
            updatedAt: new Date(2020, 0, 1).getTime(),
            metadata: { path: '/work/old', name: 'Old session' }
        })

        renderWithProviders(
            <SessionList
                sessions={[recent, old]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        // Inactive groups start collapsed and do not mount their rows.
        fireEvent.click(screen.getByTitle('/work/recent'))
        fireEvent.click(screen.getByTitle('/work/old'))
        expect(screen.getByRole('button', { name: /Recent session/ })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /Old session/ })).toBeInTheDocument()

        const searchButton = screen.getByRole('button', { name: SEARCH_LABEL })
        const filterButton = screen.getByRole('button', { name: 'Sort and filter' })
        const searchControl = searchButton.parentElement
        // #2039: collapsed search must not shrink under neighbors (overlap);
        // header wraps trailing actions instead.
        expect(searchControl?.parentElement).toHaveClass('relative', 'gap-1', 'shrink-0', 'max-w-full')
        expect(searchControl?.parentElement?.className.split(/\s+/)).not.toContain('min-w-0')
        expect(screen.getByTestId('session-list-header-row')).toHaveClass('flex-nowrap', '@container')
        expect(screen.getByTestId('session-list-header-actions')).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Filter sessions by update date' })).toBeNull()
        expect(screen.queryByPlaceholderText(SEARCH_PLACEHOLDER)).toBeNull()

        fireEvent.click(filterButton)
        fireEvent.click(screen.getByRole('menuitem', { name: 'Updated date' }))
        const calendar = screen.getByRole('dialog', { name: 'Filter sessions by update date' })
        const emptyDate = within(calendar).getByRole('button', { name: new Date(2026, 6, 17).toLocaleDateString() })
        const activeDate = within(calendar).getByRole('button', { name: `${new Date(2026, 6, 18).toLocaleDateString()}, has session activity` })
        expect(emptyDate).toHaveClass('text-[var(--app-hint)]')
        expect(activeDate).toHaveClass('text-[var(--app-fg)]')
        expect(activeDate).toHaveAttribute('title', `${new Date(2026, 6, 18).toLocaleDateString()}, has session activity`)
        fireEvent.click(emptyDate)
        fireEvent.click(activeDate)

        expect(screen.getByRole('button', { name: /Recent session/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /Old session/ })).toBeNull()
        expect(screen.queryByPlaceholderText(SEARCH_PLACEHOLDER)).toBeNull()
        expect(filterButton).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByRole('menuitem', { name: /^Updated date/ })).toHaveAccessibleName('Updated date: 2026-07-17 – 2026-07-18')
    })

    it('keeps the selected session visible when the date range excludes it', () => {
        const recent = makeSession({
            id: 'recent-selected-time-filter',
            updatedAt: Date.now(),
            metadata: { path: '/work/recent-time', name: 'Recent selected-time row' }
        })
        const selected = makeSession({
            id: 'selected-outside-time-filter',
            updatedAt: new Date(2020, 0, 1).getTime(),
            metadata: { path: '/work/selected-time', name: 'Selected outside range' }
        })

        renderWithProviders(
            <SessionList
                sessions={[recent, selected]}
                selectedSessionId={selected.id}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        expect(screen.getByRole('button', { name: /Selected outside range/ })).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Updated date' }))
        const calendar = screen.getByRole('dialog', { name: 'Filter sessions by update date' })
        fireEvent.click(within(calendar).getByRole('button', { name: new Date(2026, 6, 17).toLocaleDateString() }))
        fireEvent.click(within(calendar).getByRole('button', { name: `${new Date(2026, 6, 18).toLocaleDateString()}, has session activity` }))

        expect(screen.getByRole('button', { name: /Selected outside range/ })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /Recent selected-time row/ })).toBeInTheDocument()
    })

    it('highlights today without requiring hover or session activity', () => {
        const old = makeSession({
            id: 'old',
            updatedAt: new Date(2020, 0, 1).getTime(),
            metadata: { path: '/work/old', name: 'Old session' }
        })

        renderWithProviders(
            <SessionList
                sessions={[old]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Updated date' }))
        const calendar = screen.getByRole('dialog', { name: 'Filter sessions by update date' })
        const today = within(calendar).getByRole('button', { name: new Date(2026, 6, 18).toLocaleDateString() })
        const anotherDay = within(calendar).getByRole('button', { name: new Date(2026, 6, 17).toLocaleDateString() })

        expect(today).toHaveClass('bg-[var(--app-subtle-bg)]')
        expect(today).toHaveAttribute('aria-current', 'date')
        expect(anotherDay).not.toHaveAttribute('aria-current')
    })

    it('uses the first calendar click as start and the second as end', () => {
        const session = makeSession({
            id: 'session-1',
            updatedAt: Date.now(),
            metadata: { path: '/work/hapi', name: 'Session' }
        })

        renderWithProviders(
            <SessionList
                sessions={[session]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        const filterButton = screen.getByRole('button', { name: 'Sort and filter' })
        fireEvent.click(filterButton)
        fireEvent.click(screen.getByRole('menuitem', { name: 'Updated date' }))
        const calendar = screen.getByRole('dialog', { name: 'Filter sessions by update date' })
        const startDate = within(calendar).getByRole('button', { name: new Date(2026, 6, 1).toLocaleDateString() })
        fireEvent.click(startDate)
        expect(startDate).toHaveClass('bg-[var(--app-button)]', 'text-[var(--app-button-text)]')
        expect(startDate).not.toHaveClass('text-white')
        expect(screen.getByText('Select end date')).toBeInTheDocument()
        fireEvent.click(within(calendar).getByRole('button', { name: `${new Date(2026, 6, 18).toLocaleDateString()}, has session activity` }))

        expect(filterButton).toHaveAttribute('aria-expanded', 'true')
    })

    it('returns focus to the date filter row after clearing the date range', () => {
        const session = makeSession({
            id: 'session-1',
            updatedAt: Date.now(),
            metadata: { path: '/work/hapi', name: 'Session' }
        })

        renderWithProviders(
            <SessionList
                sessions={[session]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        const filterButton = screen.getByRole('button', { name: 'Sort and filter' })
        fireEvent.click(filterButton)
        fireEvent.click(screen.getByRole('menuitem', { name: 'Updated date' }))
        let calendar = screen.getByRole('dialog', { name: 'Filter sessions by update date' })
        fireEvent.click(within(calendar).getByRole('button', { name: new Date(2026, 6, 1).toLocaleDateString() }))
        fireEvent.click(within(calendar).getByRole('button', { name: `${new Date(2026, 6, 18).toLocaleDateString()}, has session activity` }))

        // The footer Clear button unmounts with the range; focus must not drop to body.
        fireEvent.click(screen.getByRole('menuitem', { name: /^Updated date/ }))
        calendar = screen.getByRole('dialog', { name: 'Filter sessions by update date' })
        fireEvent.click(within(calendar).getByRole('button', { name: 'Clear' }))

        expect(screen.getByRole('menuitem', { name: 'Updated date' })).toHaveFocus()
        expect(screen.getByRole('menuitem', { name: 'Updated date' })).not.toHaveAttribute('aria-checked')
    })
})

describe('SessionList collapsed search', () => {
    it('keeps collapsed search compact beside the actions without expanding it', () => {
        renderWithProviders(
            <SessionList
                sessions={[makeSession({
                    id: 'session-1',
                    updatedAt: Date.now(),
                    metadata: { path: '/work/hapi', name: 'Session' }
                })]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        const searchGroup = screen.getByTestId('session-list-search')
        expect(searchGroup).toHaveAttribute('data-expanded', 'false')
        // #2039: collapsed search must not shrink under neighbors (overlap).
        expect(searchGroup).toHaveClass('relative', 'gap-1', 'shrink-0', 'max-w-full')
        expect(searchGroup.className.split(/\s+/)).not.toContain('min-w-0')
        expect(searchGroup.nextElementSibling).toBe(screen.getByTestId('session-list-header-actions'))
        expect(screen.getByTestId('session-list-header-row')).toHaveClass('flex-nowrap', '@container')
        expect(screen.queryByPlaceholderText(SEARCH_PLACEHOLDER)).toBeNull()
    })
})


describe('SessionList action menu parity', () => {
    it.each([
        ['running', true],
        ['closed', false]
    ] as const)('offers conversation export for a %s session', (_label, active) => {
        const session = makeSession({
            id: `session-${active ? 'running' : 'closed'}`,
            active,
            updatedAt: Date.now(),
            metadata: {
                path: '/home/ubuntu',
                machineId: 'machine-1',
                name: active ? 'Running session' : 'Closed session',
                flavor: 'codex'
            }
        })

        renderWithProviders(
            <SessionList
                sessions={[session]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        if (!active) {
            fireEvent.click(screen.getByTitle('/home/ubuntu'))
        }
        fireEvent.contextMenu(screen.getByRole('button', { name: new RegExp(active ? 'Running session' : 'Closed session') }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Export conversation' }))

        expect(screen.getByRole('dialog')).toBeInTheDocument()
        expect(screen.getByRole('heading', { name: 'Export conversation' })).toBeInTheDocument()
    })
})

describe('SessionList fork session action', () => {
    function previewResponse(mode: 'current' | 'latestCompleted' = 'current') {
        return {
            mode,
            boundary: { v: 1 as const, mode, epoch: 3, tailSeq: 4 },
            keptTail: [],
            excluded: [],
            counts: { kept: 4, excluded: 0 }
        }
    }

    it('previews a supported active session from the menu and forks through the hub boundary', async () => {
        const forkConversation = vi.fn(async () => ({ sessionId: 'child-session' }))
        const forkPreview = vi.fn(async () => previewResponse())
        const onSelect = vi.fn()
        const session = makeSession({
            id: 'source-session',
            active: true,
            updatedAt: Date.now(),
            metadata: {
                path: '/work/source',
                name: 'Source session',
                flavor: 'codex',
                conversationHistory: { forkCurrent: true, forkAtMessage: true },
            },
        })
        renderWithProviders(<SessionList sessions={[session]} selectedSessionId={session.id} onSelect={onSelect}
            onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} renderHeader={false}
            api={{ forkConversation, forkPreview } as unknown as ApiClient} />)

        fireEvent.contextMenu(screen.getByRole('button', { name: /Source session/ }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Fork session' }))
        const dialog = await screen.findByTestId('fork-preview-thread')
        expect(dialog).toBeInTheDocument()
        await waitFor(() => expect(forkPreview).toHaveBeenCalledWith('source-session', 'current', undefined))

        fireEvent.click(screen.getByTestId('fork-preview-confirm'))
        await waitFor(() => expect(forkConversation).toHaveBeenCalledWith('source-session', undefined, false,
            { v: 1, mode: 'current', epoch: 3, tailSeq: 4 }))
        expect(onSelect).toHaveBeenCalledWith('child-session')
    })

    it('forks a running capable session through the hub-resolved latest completed mode', async () => {
        const forkConversation = vi.fn(async () => ({ sessionId: 'child-session' }))
        const forkPreview = vi.fn(async () => previewResponse('latestCompleted'))
        const onSelect = vi.fn()
        const session = makeSession({
            id: 'source-session',
            active: true,
            thinking: true,
            updatedAt: Date.now(),
            metadata: {
                path: '/work/source',
                name: 'Source session',
                flavor: 'codex',
                conversationHistory: { forkCurrent: true, forkAtMessage: true, forkLatestCompleted: true },
            },
        })
        renderWithProviders(<SessionList sessions={[session]} selectedSessionId={session.id} onSelect={onSelect}
            onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} renderHeader={false}
            api={{ forkConversation, forkPreview } as unknown as ApiClient} />)

        fireEvent.contextMenu(screen.getByRole('button', { name: /Source session/ }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Fork session' }))
        await screen.findByTestId('fork-preview-thread')
        fireEvent.click(screen.getByTestId('fork-preview-confirm'))

        await waitFor(() => expect(forkConversation).toHaveBeenCalledWith('source-session', undefined, true,
            { v: 1, mode: 'latestCompleted', epoch: 3, tailSeq: 4 }))
        expect(onSelect).toHaveBeenCalledWith('child-session')
    })

    it('keeps Fork session disabled while the source turn is running', () => {
        const session = makeSession({
            id: 'running-source',
            active: true,
            thinking: true,
            metadata: {
                path: '/work/running',
                name: 'Running source',
                flavor: 'codex',
                conversationHistory: { forkCurrent: true },
            },
        })
        renderWithProviders(<SessionList sessions={[session]} selectedSessionId={null} onSelect={vi.fn()}
            onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} renderHeader={false}
            api={{ forkConversation: vi.fn() } as unknown as ApiClient} />)

        fireEvent.contextMenu(screen.getByRole('button', { name: /Running source/ }))
        expect(screen.getByRole('menuitem', { name: 'Fork session' })).toHaveAttribute('aria-disabled', 'true')
        expect(screen.queryByTestId('fork-preview-thread')).toBeNull()
    })

    it('hides Fork session for locally controlled sessions', () => {
        const session = {
            ...makeSession({
                id: 'locally-controlled',
                active: true,
                metadata: {
                    path: '/work/local',
                    name: 'Locally controlled session',
                    flavor: 'claude',
                    conversationHistory: { forkCurrent: true },
                },
            }),
            agentState: { controlledByUser: true, requests: {} },
        } as SessionSummary
        renderWithProviders(<SessionList sessions={[session]} selectedSessionId={null} onSelect={vi.fn()}
            onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} renderHeader={false}
            api={{ forkConversation: vi.fn() } as unknown as ApiClient} />)

        fireEvent.contextMenu(screen.getByRole('button', { name: /Locally controlled session/ }))
        expect(screen.queryByRole('menuitem', { name: 'Fork session' })).toBeNull()
    })

    it('hides Fork session when the active session does not advertise current-fork support', () => {
        const session = makeSession({
            id: 'unsupported-source',
            active: true,
            metadata: { path: '/work/unsupported', name: 'Unsupported source', flavor: 'gemini' },
        })
        renderWithProviders(<SessionList sessions={[session]} selectedSessionId={null} onSelect={vi.fn()}
            onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} renderHeader={false}
            api={{ forkConversation: vi.fn() } as unknown as ApiClient} />)

        fireEvent.contextMenu(screen.getByRole('button', { name: /Unsupported source/ }))
        expect(screen.queryByRole('menuitem', { name: 'Fork session' })).toBeNull()
    })

    it('offers Archive in the list for a session whose Codex start was never confirmed', () => {
        const session = makeSession({
            id: 'unconfirmed-start',
            active: false,
            metadata: { path: '/work/stuck', machineId: 'machine-1', name: 'Stuck start', flavor: 'codex', codexResumePending: true },
        })
        renderWithProviders(<SessionList sessions={[session]} selectedSessionId={null} onSelect={vi.fn()}
            onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} renderHeader={false} api={null} />)

        fireEvent.click(screen.getByTitle('/work/stuck'))
        fireEvent.contextMenu(screen.getByRole('button', { name: /Stuck start/ }))
        expect(screen.getByRole('menuitem', { name: 'Archive' })).toBeInTheDocument()
    })

    it('previews an archived Codex session directly from the list menu', async () => {
        const forkConversation = vi.fn(async () => ({ sessionId: 'archived-child' }))
        const forkPreview = vi.fn(async () => previewResponse())
        const onSelect = vi.fn()
        const session = makeSession({
            id: 'archived-source',
            active: false,
            metadata: {
                path: '/work/archived',
                machineId: 'machine-1',
                name: 'Archived source',
                flavor: 'codex',
                lifecycleState: 'archived',
                agentSessionId: 'native-source',
            },
        })
        renderWithProviders(<SessionList sessions={[session]} selectedSessionId={null} onSelect={onSelect}
            onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} renderHeader={false}
            api={{ forkConversation, forkPreview } as unknown as ApiClient} />)

        fireEvent.click(screen.getByTitle('/work/archived'))
        fireEvent.contextMenu(screen.getByRole('button', { name: /Archived source/ }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Fork session' }))
        await screen.findByTestId('fork-preview-thread')
        fireEvent.click(screen.getByTestId('fork-preview-confirm'))

        await waitFor(() => expect(forkConversation).toHaveBeenCalledWith('archived-source', undefined, false,
            { v: 1, mode: 'current', epoch: 3, tailSeq: 4 }))
        expect(onSelect).toHaveBeenCalledWith('archived-child')
    })

    it('reports a preview failure without navigating', async () => {
        const forkPreview = vi.fn(async () => { throw new Error('Session is busy') })
        const onSelect = vi.fn()
        const session = makeSession({
            id: 'failing-source',
            active: true,
            metadata: {
                path: '/work/failing',
                name: 'Failing source',
                flavor: 'codex',
                conversationHistory: { forkCurrent: true },
            },
        })
        renderWithProviders(<SessionList sessions={[session]} selectedSessionId={null} onSelect={onSelect}
            onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} renderHeader={false}
            api={{ forkPreview } as unknown as ApiClient} />)

        fireEvent.contextMenu(screen.getByRole('button', { name: /Failing source/ }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Fork session' }))
        const dialog = await screen.findByRole('dialog')
        await waitFor(() => expect(within(dialog).getByText('Session is busy')).toBeInTheDocument())
        expect(onSelect).not.toHaveBeenCalled()
    })

    it('falls back to the legacy confirm when the hub has no preview route', async () => {
        const forkConversation = vi.fn(async () => ({ sessionId: 'child-session' }))
        const forkPreview = vi.fn(async () => { throw new ApiError('HTTP 404 Not Found', 404) })
        const onSelect = vi.fn()
        const session = makeSession({
            id: 'legacy-source',
            active: true,
            metadata: {
                path: '/work/legacy',
                name: 'Legacy source',
                flavor: 'codex',
                conversationHistory: { forkCurrent: true },
            },
        })
        renderWithProviders(<SessionList sessions={[session]} selectedSessionId={session.id} onSelect={onSelect}
            onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} renderHeader={false}
            api={{ forkConversation, forkPreview } as unknown as ApiClient} />)

        fireEvent.contextMenu(screen.getByRole('button', { name: /Legacy source/ }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Fork session' }))
        const dialog = await screen.findByRole('dialog')
        expect(within(dialog).getByRole('heading', { name: 'Fork session' })).toBeInTheDocument()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }))

        await waitFor(() => expect(forkConversation).toHaveBeenCalledWith('legacy-source', undefined))
        expect(onSelect).toHaveBeenCalledWith('child-session')
    })

    it('forks latest completed on the legacy fallback of a running capable session', async () => {
        const forkConversation = vi.fn(async () => ({ sessionId: 'child-session' }))
        const forkPreview = vi.fn(async () => { throw new ApiError('HTTP 404 Not Found', 404) })
        const onSelect = vi.fn()
        const session = makeSession({
            id: 'legacy-source',
            active: true,
            thinking: true,
            metadata: {
                path: '/work/legacy',
                name: 'Legacy source',
                flavor: 'codex',
                conversationHistory: { forkCurrent: true, forkLatestCompleted: true },
            },
        })
        renderWithProviders(<SessionList sessions={[session]} selectedSessionId={session.id} onSelect={onSelect}
            onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} renderHeader={false}
            api={{ forkConversation, forkPreview } as unknown as ApiClient} />)

        fireEvent.contextMenu(screen.getByRole('button', { name: /Legacy source/ }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Fork session' }))
        const dialog = await screen.findByRole('dialog')
        expect(within(dialog).getByRole('heading', { name: 'Fork session' })).toBeInTheDocument()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }))

        // The summary carries the capability flat on metadata (not under
        // capabilities): a running session must still fork latest completed.
        await waitFor(() => expect(forkConversation).toHaveBeenCalledWith('legacy-source', undefined, true))
        expect(onSelect).toHaveBeenCalledWith('child-session')
    })
})

describe('SessionList selection', () => {
    it('moves the current page marker to the session the user opens', () => {
        const sessions = ['First', 'Second'].map((name) => makeSession({
            id: name,
            active: true,
            metadata: { path: '/work/selection', name: `${name} session` },
        }))

        function SelectableList() {
            const [selectedSessionId, setSelectedSessionId] = useState(sessions[0].id)
            return (
                <SessionList
                    sessions={sessions}
                    selectedSessionId={selectedSessionId}
                    onSelect={setSelectedSessionId}
                    onNewSession={vi.fn()}
                    onRefresh={vi.fn()}
                    isLoading={false}
                    renderHeader={false}
                    api={null}
                />
            )
        }

        renderWithProviders(<SelectableList />)
        expect(screen.getByRole('button', { current: 'page' })).toHaveAccessibleName(/First session/)

        fireEvent.click(screen.getByRole('button', { name: /Second session/ }))

        expect(screen.getByRole('button', { current: 'page' })).toHaveAccessibleName(/Second session/)
    })

    it('does not select the row that moves under the pointer during a live reorder', () => {
        const onSelect = vi.fn()
        const first = makeSession({
            id: 'session-first',
            active: true,
            updatedAt: 200,
            lastUserMessageAt: 200,
            metadata: { path: '/work/hapi', name: 'First session', flavor: 'codex' }
        })
        const second = makeSession({
            id: 'session-second',
            active: true,
            updatedAt: 100,
            lastUserMessageAt: 100,
            metadata: { path: '/work/hapi', name: 'Second session', flavor: 'codex' }
        })

        const renderList = (sessions: SessionSummary[]) => (
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionList
                            sessions={sessions}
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

        const { rerender } = render(renderList([first, second]))
        fireEvent.mouseDown(screen.getByRole('button', { name: /First session/ }), { button: 0 })

        rerender(renderList([
            { ...first, updatedAt: 200 },
            { ...second, updatedAt: 300, lastUserMessageAt: 300 }
        ]))

        fireEvent.mouseUp(screen.getByRole('button', { name: /Second session/ }), { button: 0 })

        expect(onSelect).not.toHaveBeenCalled()
    })
})

describe('SessionList collapse behavior', () => {
    function renderSessionList(
        sessions: SessionSummary[],
        selectedSessionId: string | null = 'session-running',
        machineLabelsById: Record<string, string> = {}
    ) {
        return (
            <QueryClientProvider client={new QueryClient({
                defaultOptions: {
                    queries: { retry: false },
                    mutations: { retry: false },
                }
            })}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionList
                            sessions={sessions}
                            selectedSessionId={selectedSessionId}
                            onSelect={vi.fn()}
                            onNewSession={vi.fn()}
                            onRefresh={vi.fn()}
                            isLoading={false}
                            renderHeader={false}
                            api={null}
                            machineLabelsById={machineLabelsById}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
    }

    function getProjectPanel(): Element {
        const header = screen.getByTitle('/work/hapi')
        const panel = header.nextElementSibling
        if (!panel) {
            throw new Error('Expected project collapse panel')
        }
        return panel
    }

    it('keeps a selected running path collapsed across live session-list refreshes', async () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'all')
        const baseSessions = [
            makeSession({
                id: 'session-running',
                active: true,
                thinking: true,
                pendingRequestsCount: 1,
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Running task', flavor: 'codex' },
            }),
            makeSession({
                id: 'session-old',
                updatedAt: 50,
                metadata: { path: '/work/hapi', name: 'Older task', flavor: 'codex' },
            })
        ]
        const { rerender } = render(renderSessionList(baseSessions))

        // The running session is pinned in the "in progress" section; the
        // directory group now only holds inactive sessions and starts
        // collapsed.
        expect(getProjectPanel().getAttribute('data-open')).toBeNull()

        rerender(renderSessionList([
            {
                ...baseSessions[0]!,
                pendingRequestsCount: 2,
                updatedAt: 200,
            },
            baseSessions[1]!
        ]))

        await waitFor(() => {
            expect(getProjectPanel().getAttribute('data-open')).toBeNull()
        })
    })

    it('leaves active sessions in directory groups when pin-in-progress is off', () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'off')
        const sessions = [
            makeSession({
                id: 'session-running',
                active: true,
                thinking: true,
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Running task', flavor: 'codex' },
            }),
            makeSession({
                id: 'session-idle',
                updatedAt: 50,
                metadata: { path: '/work/other', name: 'Other task', flavor: 'codex' },
            }),
        ]
        render(renderSessionList(sessions, null))

        expect(screen.queryByTitle('In progress')).toBeNull()
        expect(screen.getByTitle('/work/hapi')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /Running task/ })).toBeInTheDocument()
        // Active group stays expanded by default so the project glance is immediate.
        expect(screen.getByTitle('/work/hapi').nextElementSibling?.getAttribute('data-open')).toBe('true')
    })

    it('pins active sessions into In progress when mode is all activity', () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'all')
        const sessions = [
            makeSession({
                id: 'session-running',
                active: true,
                thinking: true,
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Running task', flavor: 'codex' },
            }),
            makeSession({
                id: 'session-idle',
                updatedAt: 50,
                metadata: { path: '/work/hapi', name: 'Idle task', flavor: 'codex' },
            }),
        ]
        render(renderSessionList(sessions, null))

        expect(screen.getByTitle('In progress')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /Running task/ })).toBeInTheDocument()
        // Directory group retains only the inactive session.
        expect(getProjectPanel().getAttribute('data-open')).toBeNull()
    })

    it('keeps project-pinned active sessions in their project group when the preference is on', () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'all')
        const sessions = [
            makeSession({
                id: 'session-pinned-running',
                active: true,
                thinking: true,
                pinned: true,
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Pinned running task', flavor: 'codex' },
            }),
            makeSession({
                id: 'session-idle',
                updatedAt: 50,
                metadata: { path: '/work/hapi', name: 'Idle task', flavor: 'codex' },
            }),
        ]
        render(renderSessionList(sessions, null))

        expect(screen.queryByTitle('In progress')).toBeNull()
        expect(getProjectPanel().getAttribute('data-open')).toBe('true')
        expect(screen.getByRole('button', { name: /Pinned running task/ })).toBeInTheDocument()
    })

    it('keeps In progress above project-pin groups; project pin stays first inside its group', () => {
        // Legacy true → all (tri-state); floater under In progress; project folders stay below.
        localStorage.setItem('hapi-pin-in-progress-sessions', 'true')
        const sessions = [
            makeSession({
                id: 'session-global',
                globalPinned: true,
                updatedAt: 300,
                metadata: { path: '/work/global', name: 'Global pin', flavor: 'codex' },
            }),
            makeSession({
                id: 'session-project-pin',
                pinned: true,
                updatedAt: 100,
                metadata: { path: '/work/pinned-project', name: 'Project pin', flavor: 'codex' },
            }),
            makeSession({
                id: 'session-project-idle',
                updatedAt: 200,
                metadata: { path: '/work/pinned-project', name: 'Project idle', flavor: 'codex' },
            }),
            makeSession({
                id: 'session-floater',
                active: true,
                thinking: true,
                updatedAt: 250,
                metadata: { path: '/work/other', name: 'Unpinned floater', flavor: 'codex' },
            }),
            makeSession({
                id: 'session-idle-other',
                updatedAt: 50,
                metadata: { path: '/work/other', name: 'Other idle', flavor: 'codex' },
            }),
        ]
        render(renderSessionList(sessions, null))

        const globalSection = screen.getByTitle('Pinned sessions')
        const inProgress = screen.getByTitle('In progress')
        const projectPinGroup = screen.getByTitle('/work/pinned-project')
        const otherGroup = screen.getByTitle('/work/other')
        const projectPinRow = screen.getByRole('button', { name: /Project pin/ })
        const projectIdleRow = screen.getByRole('button', { name: /Project idle/ })

        // Section order: global pin band → In progress → directory groups
        // (project-pin groups may sort first among groups, but never above In progress).
        expect(globalSection).toAppearBefore(inProgress)
        expect(inProgress).toAppearBefore(projectPinGroup)
        expect(projectPinGroup).toAppearBefore(otherGroup)
        // Intra-group: project pin stays first inside its folder.
        expect(projectPinRow).toAppearBefore(projectIdleRow)
        expect(screen.getByRole('button', { name: /Unpinned floater/ })).toBeInTheDocument()
    })

    it('omits the redundant machine label from global pinned rows with one machine', () => {
        const sessions = [
            makeSession({
                id: 'session-global-pinned',
                globalPinned: true,
                updatedAt: 100,
                metadata: {
                    path: '/work/hapi',
                    machineId: 'machine-1',
                    name: 'Global pinned task',
                    flavor: 'codex',
                },
            }),
        ]

        render(renderSessionList(sessions, null, { 'machine-1': 'NUC' }))

        expect(screen.getByTitle('work/hapi')).toBeInTheDocument()
        expect(screen.queryByText('work/hapi · NUC')).toBeNull()
    })

    it('keeps machine labels on global pinned rows with multiple machines', () => {
        const sessions = [
            makeSession({
                id: 'session-global-pinned-one',
                globalPinned: true,
                updatedAt: 100,
                metadata: {
                    path: '/work/hapi',
                    machineId: 'machine-1',
                    name: 'Global pinned task',
                    flavor: 'codex',
                },
            }),
            makeSession({
                id: 'session-global-pinned-two',
                globalPinned: true,
                updatedAt: 90,
                metadata: {
                    path: '/work/docs',
                    machineId: 'machine-2',
                    name: 'Other global pinned task',
                    flavor: 'codex',
                },
            }),
        ]

        render(renderSessionList(sessions, null, {
            'machine-1': 'NUC',
            'machine-2': 'Laptop',
        }))

        expect(screen.getByText('work/hapi · NUC')).toHaveAttribute('title', 'work/hapi · NUC')
        expect(screen.getByText('work/docs · Laptop')).toHaveAttribute('title', 'work/docs · Laptop')
    })

    it('omits the machine label from global pinned rows when filtered to one machine', () => {
        localStorage.setItem('hapi-session-list-machine-filter', 'machine-1')
        const sessions = [
            makeSession({
                id: 'session-global-pinned-one',
                globalPinned: true,
                updatedAt: 100,
                metadata: {
                    path: '/work/hapi',
                    machineId: 'machine-1',
                    name: 'Global pinned task',
                    flavor: 'codex',
                },
            }),
            makeSession({
                id: 'session-global-pinned-two',
                globalPinned: true,
                updatedAt: 90,
                metadata: {
                    path: '/work/docs',
                    machineId: 'machine-2',
                    name: 'Other global pinned task',
                    flavor: 'codex',
                },
            }),
        ]

        render(renderSessionList(sessions, null, {
            'machine-1': 'NUC',
            'machine-2': 'Laptop',
        }))

        expect(screen.getByTitle('work/hapi')).toBeInTheDocument()
        expect(screen.queryByText('work/hapi · NUC')).toBeNull()
        expect(screen.queryByRole('button', { name: /Other global pinned task/ })).toBeNull()
    })

    it('omits the redundant machine label from pinned rows with one machine', () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'true')
        const sessions = [
            makeSession({
                id: 'session-running',
                active: true,
                thinking: true,
                updatedAt: 100,
                metadata: {
                    path: '/work/hapi',
                    machineId: 'machine-1',
                    name: 'Running task',
                    flavor: 'codex',
                },
            }),
        ]

        render(renderSessionList(sessions, null, { 'machine-1': 'NUC' }))

        expect(getSessionPath('work/hapi')).toHaveAttribute('title', 'work/hapi')
        expect(screen.queryByText('work/hapi · NUC')).toBeNull()
    })

    it('keeps machine labels on pinned rows with multiple machines', () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'true')
        const sessions = [
            makeSession({
                id: 'session-running',
                active: true,
                thinking: true,
                updatedAt: 100,
                metadata: {
                    path: '/work/hapi',
                    machineId: 'machine-1',
                    name: 'Running task',
                    flavor: 'codex',
                },
            }),
            makeSession({
                id: 'session-pending',
                active: true,
                pendingRequestsCount: 1,
                updatedAt: 90,
                metadata: {
                    path: '/work/docs',
                    machineId: 'machine-2',
                    name: 'Pending task',
                    flavor: 'codex',
                },
            }),
        ]

        render(renderSessionList(sessions, null, {
            'machine-1': 'NUC',
            'machine-2': 'Laptop',
        }))

        expect(getSessionPath('work/hapi · NUC')).toHaveAttribute('title', 'work/hapi · NUC')
        expect(getSessionPath('work/docs · Laptop')).toHaveAttribute('title', 'work/docs · Laptop')
    })

    it('omits the machine label when a multi-machine list is filtered to one machine', () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'true')
        localStorage.setItem('hapi-session-list-machine-filter', 'machine-1')
        const sessions = [
            makeSession({
                id: 'session-running',
                active: true,
                thinking: true,
                updatedAt: 100,
                metadata: {
                    path: '/work/hapi',
                    machineId: 'machine-1',
                    name: 'Running task',
                    flavor: 'codex',
                },
            }),
            makeSession({
                id: 'session-other-machine',
                active: true,
                thinking: true,
                updatedAt: 90,
                metadata: {
                    path: '/work/docs',
                    machineId: 'machine-2',
                    name: 'Other machine task',
                    flavor: 'codex',
                },
            }),
        ]

        render(renderSessionList(sessions, null, {
            'machine-1': 'NUC',
            'machine-2': 'Laptop',
        }))

        expect(getSessionPath('work/hapi')).toHaveAttribute('title', 'work/hapi')
        expect(screen.queryByText('work/hapi · NUC')).toBeNull()
        expect(screen.queryByRole('button', { name: /Other machine task/ })).toBeNull()
    })

    it('pins idle sessions with a running attachedJob when mode is jobs (default)', () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'jobs')
        const sessions = [
            makeSession({
                id: 'session-beets',
                active: false,
                updatedAt: 100,
                metadata: { path: '/music', name: 'Music drain', flavor: 'claude' },
                attachedJob: {
                    key: 'beets',
                    label: 'beets import',
                    status: 'running',
                    remaining: 12,
                    heartbeatAt: Date.now(),
                    startedAt: 1,
                    updatedAt: 1,
                },
            }),
            makeSession({
                id: 'session-thinking',
                active: true,
                thinking: true,
                updatedAt: 90,
                metadata: { path: '/work/hapi', name: 'Thinking agent', flavor: 'codex' },
            }),
        ]
        render(renderSessionList(sessions, null))

        expect(screen.getByTitle('In progress')).toBeInTheDocument()
        expect(screen.getByText(/Jobs \(1\)/)).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /Music drain/ })).toBeInTheDocument()
        // Thinking agent is not a long-running job — stays in directory under jobs mode.
        expect(screen.getByTitle('/work/hapi')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /Thinking agent/ })).toBeInTheDocument()
    })

    it('moves a disconnected job back to its project when its heartbeat expires without an SSE event', () => {
        vi.useFakeTimers()
        try {
            const now = Date.now()
            localStorage.setItem('hapi-pin-in-progress-sessions', 'jobs')
            const sessions = [makeSession({ id: 'stale', active: false, updatedAt: now,
                metadata: { path: '/batch', name: 'History' }, attachedJob: {
                    key: 'job', label: 'Batch', status: 'running', startedAt: now - 900_000,
                    heartbeatAt: now - 899_999, updatedAt: now,
                } })]
            render(renderSessionList(sessions, null))
            expect(screen.getByTitle('In progress')).toBeInTheDocument()
            act(() => vi.advanceTimersByTime(60_000))
            expect(screen.queryByTitle('In progress')).toBeNull()
            fireEvent.click(screen.getByTitle('/batch'))
            expect(screen.getByTestId('attached-job-status')).toHaveTextContent('no heartbeat')
            expect(screen.getByTestId('attached-job-status')).not.toHaveTextContent('running')
            expect(screen.queryByTestId('session-activity')).toBeNull()
        } finally { vi.useRealTimers() }
    })

    it('keeps a real agent turn in Running when a job is also attached (#1553)', () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'all')
        const sessions = [
            makeSession({
                id: 'session-job-thinking',
                active: true,
                thinking: true,
                updatedAt: 100,
                metadata: { path: '/music', name: 'Comfy batch', flavor: 'cursor' },
                attachedJob: {
                    key: 'comfy',
                    label: 'Animate stills',
                    status: 'running',
                    remaining: 16,
                    heartbeatAt: Date.now(),
                    startedAt: 1,
                    updatedAt: 1,
                },
            }),
        ]
        render(renderSessionList(sessions, null))

        expect(screen.getByTitle('In progress')).toBeInTheDocument()
        expect(screen.getByText(/^Running \(1\)/i)).toBeInTheDocument()
        expect(screen.queryByText(/^Jobs \(/i)).toBeNull()
        expect(screen.getByRole('button', { name: /Comfy batch/ })).toBeInTheDocument()
    })

    it('puts pending operator action ahead of Jobs when both apply', () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'jobs')
        const sessions = [
            makeSession({
                id: 'session-job-and-pending',
                active: true,
                thinking: false,
                pendingRequestsCount: 1,
                pendingRequestKinds: ['permission'],
                updatedAt: 100,
                metadata: { path: '/music', name: 'Needs approval', flavor: 'claude' },
                attachedJob: {
                    key: 'beets',
                    label: 'beets import',
                    status: 'running',
                    remaining: 8,
                    heartbeatAt: Date.now(),
                    startedAt: 1,
                    updatedAt: 1,
                },
            }),
        ]
        render(renderSessionList(sessions, null))

        // #1717 keeps this precedence but changes the destination: a pending
        // operator prompt is a blocker, so the row floats to the Blocked
        // section rather than the In-progress Jobs bucket. The thing this test
        // guards — a waiting prompt outranking the Jobs meter — still holds.
        expect(screen.getByTestId('blocked-section')).toBeInTheDocument()
        expect(screen.queryByText(/^Jobs \(/i)).toBeNull()
        expect(screen.getByRole('button', { name: /Needs approval/ })).toBeInTheDocument()
        expect(document.querySelectorAll('[data-session-id="session-job-and-pending"]')).toHaveLength(1)
    })

    it('does not label quiet connected sessions as Idle', () => {
        const sessions = [
            makeSession({
                id: 'session-quiet',
                active: true,
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Quiet task', flavor: 'codex' },
            }),
        ]
        render(renderSessionList(sessions, null))

        expect(screen.getByRole('button', { name: /Quiet task/ })).toBeInTheDocument()
        expect(screen.queryByText('Idle')).toBeNull()
        expect(screen.queryByTitle('Idle')).toBeNull()
    })

    it('keeps quiet connected sessions in directory groups when pin-in-progress is on', () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'all')
        const sessions = [
            makeSession({
                id: 'session-running',
                active: true,
                thinking: true,
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Running task', flavor: 'codex' },
            }),
            makeSession({
                id: 'session-quiet',
                active: true,
                updatedAt: 90,
                metadata: { path: '/work/hapi', name: 'Quiet task', flavor: 'codex' },
            }),
            makeSession({
                id: 'session-pending',
                active: true,
                pendingRequestsCount: 1,
                updatedAt: 80,
                metadata: { path: '/work/other', name: 'Pending task', flavor: 'codex' },
            }),
        ]
        render(renderSessionList(sessions, null))

        expect(screen.getByTitle('In progress')).toBeInTheDocument()
        expect(screen.getByText(/Running \(1\)/)).toBeInTheDocument()
        // #1717: a session awaiting an operator prompt is a blocker, so it sits
        // in the Blocked section rather than the In-progress pending bucket.
        expect(screen.getByTestId('blocked-section')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /Pending task/ })).toBeInTheDocument()
        expect(screen.queryByText(/Idle \(/)).toBeNull()
        // Quiet active stays under its project directory, not an Idle pin bucket.
        expect(screen.getByTitle('/work/hapi')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /Quiet task/ })).toBeInTheDocument()
        expect(getProjectPanel().getAttribute('data-open')).toBe('true')
    })

    it('keeps new-session-in-directory actions for projects whose rows all floated', () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'all')
        const onNewSessionInDirectory = vi.fn()
        const sessions = [
            makeSession({
                id: 'session-running',
                active: true,
                thinking: true,
                updatedAt: 100,
                metadata: { path: '/work/hapi', machineId: 'machine-1', name: 'Running task', flavor: 'codex' },
            }),
        ]
        renderWithProviders(
            <SessionList
                sessions={sessions}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
                onNewSessionInDirectory={onNewSessionInDirectory}
            />
        )

        expect(screen.getByTitle('In progress')).toBeInTheDocument()
        // The project header survives as an action-only header.
        const header = screen.getByTitle('/work/hapi')
        expect(header.nextElementSibling).toBeNull()

        fireEvent.click(screen.getByRole('button', { name: 'New session in this directory' }))
        expect(onNewSessionInDirectory).toHaveBeenCalledWith({
            machineId: 'machine-1',
            directory: '/work/hapi',
        })
    })

    it('keeps an explicit fold when a selected job expires and moves back into its project', async () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'all')
        const idle = makeSession({ id: 'idle', active: true, metadata: { path: '/work/hapi', name: 'Idle' } })
        const job = makeSession({ id: 'job', active: false, metadata: { path: '/work/hapi', name: 'Batch' },
            attachedJob: { key: 'batch', label: 'Batch', status: 'running', startedAt: 1, updatedAt: 1, heartbeatAt: Date.now() } })
        const { rerender } = render(renderSessionList([idle, job], null))
        fireEvent.click(screen.getByTitle('/work/hapi'))
        expect(getProjectPanel().getAttribute('data-open')).toBeNull()
        rerender(renderSessionList([idle, job], 'job'))
        rerender(renderSessionList([idle, { ...job, attachedJob: { ...job.attachedJob!, heartbeatAt: 1 } }], 'job'))
        await waitFor(() => expect(screen.queryByTitle('In progress')).toBeNull())
        expect(getProjectPanel().getAttribute('data-open')).toBeNull()
    })

    it('auto-expands the path again when the selected session changes', async () => {
        const sessions = [
            makeSession({
                id: 'session-first',
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Running task', flavor: 'codex' },
            }),
            makeSession({
                id: 'session-next',
                updatedAt: 90,
                metadata: { path: '/work/hapi', name: 'Next task', flavor: 'codex' },
            })
        ]
        const { rerender } = render(renderSessionList(sessions))

        // Inactive-only groups start collapsed; selecting a session inside
        // one auto-expands it.
        expect(getProjectPanel().getAttribute('data-open')).toBeNull()

        rerender(renderSessionList([
            ...sessions,
            makeSession({
                id: 'session-running',
                active: true,
                thinking: true,
                updatedAt: 110,
                metadata: { path: '/work/hapi', name: 'Running task', flavor: 'codex' },
            }),
        ], 'session-next'))

        await waitFor(() => {
            expect(getProjectPanel().getAttribute('data-open')).toBe('true')
        })
    })

    it('keeps an inactive project-pinned group expanded with no selection', () => {
        const sessions = [
            makeSession({
                id: 'session-pinned',
                pinned: true,
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Pinned task', flavor: 'codex' },
            }),
            makeSession({
                id: 'session-idle',
                updatedAt: 50,
                metadata: { path: '/work/hapi', name: 'Idle task', flavor: 'codex' },
            }),
        ]
        render(renderSessionList(sessions, null))

        expect(getProjectPanel().getAttribute('data-open')).toBe('true')
        expect(screen.getByRole('button', { name: /Pinned task/ })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /Idle task/ })).toBeInTheDocument()
    })

    it('does not pin quiet connected sessions as in-progress (#1404 jobs stand)', () => {
        // Connected (session.active) ≠ working. Mode key `all` floats jobs +
        // working + pending only — never quiet connected sockets.
        localStorage.setItem('hapi-pin-in-progress-sessions', 'all')
        const sessions = [
            makeSession({
                id: 'session-running',
                active: true,
                thinking: true,
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Running task', flavor: 'codex' },
            }),
            makeSession({
                id: 'session-quiet',
                active: true,
                updatedAt: 90,
                metadata: { path: '/work/hapi', name: 'Quiet task', flavor: 'codex' },
            }),
        ]
        render(renderSessionList(sessions, null))

        expect(screen.getByTitle('In progress')).toBeInTheDocument()
        expect(screen.queryByTitle('Active sessions')).toBeNull()
        expect(screen.getByRole('button', { name: /Quiet task/ })).toBeInTheDocument()
        expect(getProjectPanel().getAttribute('data-open')).toBe('true')
        // Quiet connected stays under the project; working floats.
        expect(screen.getByRole('button', { name: /Running task/ })).toBeInTheDocument()
    })

    it('keeps the running section open while searching even when collapsed', () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'all')
        const sessions = [
            makeSession({
                id: 'session-running',
                active: true,
                thinking: true,
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Running task', flavor: 'codex' },
            }),
            makeSession({
                id: 'session-idle',
                updatedAt: 50,
                metadata: { path: '/work/hapi', name: 'Idle task', flavor: 'codex' },
            }),
        ]
        render(renderSessionList(sessions))

        const runningPanel = () => screen.getByTitle('In progress').nextElementSibling

        expect(runningPanel()?.getAttribute('data-open')).toBe('true')
        expect(screen.getByTitle('In progress').getAttribute('aria-expanded')).toBe('true')

        fireEvent.click(screen.getByTitle('In progress'))
        expect(runningPanel()?.getAttribute('data-open')).toBeNull()
        expect(screen.getByTitle('In progress').getAttribute('aria-expanded')).toBe('false')

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        fireEvent.change(screen.getByPlaceholderText(SEARCH_PLACEHOLDER), {
            target: { value: 'Running' },
        })

        expect(runningPanel()?.getAttribute('data-open')).toBe('true')
        // The section stays reported open while searching even though the
        // underlying collapsed state is still set.
        expect(screen.getByTitle('In progress').getAttribute('aria-expanded')).toBe('true')
    })

    it.each([false, true])('keeps search collapse temporary when Pinned starts collapsed=%s', (collapsed) => {
        const sessions = [
            makeSession({
                id: 'global-pin-match',
                globalPinned: true,
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Matching pinned task', flavor: 'unknown' },
            }),
        ]
        renderWithProviders(
            <SessionList
                sessions={sessions}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                api={null}
            />
        )

        const header = screen.getByTitle('Pinned sessions')
        const panel = header.nextElementSibling
        expect(panel?.getAttribute('data-open')).toBe('true')

        if (collapsed) {
            fireEvent.click(header)
            fireEvent.transitionEnd(panel!)
        }
        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        fireEvent.change(screen.getByPlaceholderText(SEARCH_PLACEHOLDER), {
            target: { value: 'Matching' },
        })
        expect(panel?.getAttribute('data-open')).toBe('true')
        const row = screen.getByRole('button', { name: /Matching pinned task/ })
        expect(row.closest('[inert]')).toBeNull()
        act(() => header.focus())
        fireEvent.keyDown(header, { key: 'Enter' })
        expect(header).toHaveFocus()
        expect(row).toBeInTheDocument()
        expect(row.closest('[inert]')).not.toBeNull()
        expect(panel?.getAttribute('data-open')).toBeNull()
        expect(header.getAttribute('aria-expanded')).toBe('false')
        fireEvent.transitionEnd(panel!)
        expect(screen.queryByRole('button', { name: /Matching pinned task/ })).toBeNull()

        fireEvent.click(screen.getByRole('button', { name: `${SEARCH_LABEL}: Matching` }))
        fireEvent.change(screen.getByPlaceholderText(SEARCH_PLACEHOLDER), {
            target: { value: '' },
        })
        expect(header.getAttribute('aria-expanded')).toBe(String(!collapsed))
        fireEvent.transitionEnd(panel!)
        expect(Boolean(screen.queryByRole('button', { name: /Matching pinned task/ }))).toBe(!collapsed)
        fireEvent.change(screen.getByPlaceholderText(SEARCH_PLACEHOLDER), { target: { value: 'Matching' } })
        expect(panel?.getAttribute('data-open')).toBe('true')
    })

    it.each([
        ['machine', false, false],
        ['machine', false, true],
        ['Active only', false, false],
        ['Active only', false, true],
        ['Archived only', false, false],
        ['machine', true, false],
        ['Active only', true, false],
    ] as const)('handles the temporary Pinned fold under %s (jump=%s, new match=%s)', (filter, jump, newMatch) => {
        const blocker = makeSession({
            id: 'pinned-blocker',
            active: filter !== 'Archived only',
            globalPinned: true,
            lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
            metadata: { path: '/work/hapi', machineId: 'one', name: 'Pinned blocker', flavor: 'unknown' },
        })
        const other = makeSession({
            id: 'other',
            metadata: { path: '/work/docs', machineId: 'two', name: 'Other task', flavor: 'unknown' },
        })
        const sessions = [blocker, other]
        if (newMatch) sessions.push(makeSession({
            id: 'second-pin',
            active: true,
            globalPinned: true,
            metadata: { path: '/work/docs', machineId: 'one', name: 'Second task', flavor: 'unknown' },
        }))
        renderWithProviders(
            <SessionList sessions={sessions} selectedSessionId={null} onSelect={vi.fn()}
                machineLabelsById={{ one: 'Mint', two: 'Teemo' }}
                onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null} />
        )

        const setFilter = (enabled: boolean) => {
            if (filter === 'machine') {
                fireEvent.click(screen.getByRole('button', { name: enabled ? /^Mint \(/ : /^All \(/ }))
            } else {
                fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
                fireEvent.click(screen.getByRole('menuitemradio', { name: enabled ? filter : 'All sessions' }))
                fireEvent.keyDown(document, { key: 'Escape' })
            }
        }
        const header = screen.getByTitle('Pinned sessions')
        if (jump) {
            fireEvent.click(header)
            fireEvent.transitionEnd(header.nextElementSibling!)
        }
        setFilter(true)
        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const search = screen.getByPlaceholderText(SEARCH_PLACEHOLDER)
        fireEvent.change(search, { target: { value: 'Pinned' } })
        fireEvent.click(header)
        fireEvent.transitionEnd(header.nextElementSibling!)
        fireEvent.change(search, { target: { value: '' } })
        if (jump) {
            fireEvent.change(search, { target: { value: 'unrelated' } })
            Element.prototype.scrollIntoView = vi.fn()
            fireEvent.click(screen.getByTestId('blocked-jump-pill'), { detail: 0 })
            expect(document.activeElement).toHaveAttribute('data-session-id', blocker.id)
        }
        expect(screen.getByTitle('Pinned sessions')).toHaveAttribute('aria-expanded', String(jump || newMatch))
        if (newMatch) expect(document.querySelector('[data-session-id="second-pin"]')).toBeTruthy()
        if (!jump) fireEvent.blur(search)
        setFilter(false)
        expect(screen.getByTitle('Pinned sessions')).toHaveAttribute('aria-expanded', String(!jump))
    })

    it.each([false, true])('keeps the Pinned fold under blocked only and reveals a blocker (excluded=%s)', (excluded) => {
        const blocker = makeSession({
            id: 'pinned-blocker',
            globalPinned: true,
            lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
            metadata: { path: '/work/hapi', name: 'Pinned blocker', flavor: 'unknown' },
        })
        renderWithProviders(
            <SessionList sessions={[blocker]} selectedSessionId={null} onSelect={vi.fn()}
                onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null} />
        )

        const toggleBlockedOnly = () => {
            fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
            fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
            fireEvent.keyDown(document, { key: 'Escape' })
        }
        const header = screen.getByTitle('Pinned sessions')
        const panel = header.nextElementSibling!
        if (excluded) {
            fireEvent.click(header)
            fireEvent.transitionEnd(panel)
        }
        toggleBlockedOnly()
        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const search = screen.getByPlaceholderText(SEARCH_PLACEHOLDER)
        fireEvent.change(search, { target: { value: 'Pinned' } })
        fireEvent.click(header)
        fireEvent.transitionEnd(panel)
        fireEvent.change(search, { target: { value: '' } })
        expect(header).toHaveAttribute('aria-expanded', 'false')

        if (excluded) fireEvent.change(search, { target: { value: 'unrelated' } })
        Element.prototype.scrollIntoView = vi.fn()
        fireEvent.click(screen.getByTestId('blocked-jump-pill'), { detail: 0 })
        expect(screen.getByTitle('Pinned sessions')).toHaveAttribute('aria-expanded', 'true')
        expect(document.activeElement).toHaveAttribute('data-session-id', blocker.id)
        toggleBlockedOnly()
        expect(screen.getByTitle('Pinned sessions')).toHaveAttribute('aria-expanded', String(!excluded))
    })

    it.each([false, true])('reveals a filtered pinned blocker without changing the saved fold=%s', (collapsed) => {
        const sessions = [
            makeSession({
                id: 'global-pin-match',
                globalPinned: true,
                lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Matching pinned task', flavor: 'unknown' },
            }),
        ]
        renderWithProviders(
            <SessionList
                sessions={sessions}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                api={null}
            />
        )

        const header = screen.getByTitle('Pinned sessions')
        const panel = header.nextElementSibling
        expect(panel?.getAttribute('data-open')).toBe('true')

        if (collapsed) {
            fireEvent.click(header)
            fireEvent.transitionEnd(panel!)
        }
        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        fireEvent.change(screen.getByPlaceholderText(SEARCH_PLACEHOLDER), {
            target: { value: 'Matching' },
        })
        expect(panel?.getAttribute('data-open')).toBe('true')
        expect(screen.getByRole('button', { name: /Matching pinned task/ })).toBeInTheDocument()

        fireEvent.click(header)
        expect(panel?.getAttribute('data-open')).toBeNull()
        expect(header.getAttribute('aria-expanded')).toBe('false')
        fireEvent.transitionEnd(panel!)
        expect(screen.queryByRole('button', { name: /Matching pinned task/ })).toBeNull()

        Element.prototype.scrollIntoView = vi.fn()
        fireEvent.click(screen.getByTestId('blocked-jump-pill'), { detail: 0 })
        expect(header.getAttribute('aria-expanded')).toBe('true')
        expect(document.activeElement).toBe(document.querySelector('[data-session-id="global-pin-match"]'))
        fireEvent.click(screen.getByRole('button', { name: `${SEARCH_LABEL}: Matching` }))
        expect(screen.getByPlaceholderText(SEARCH_PLACEHOLDER)).toHaveValue('Matching')

        fireEvent.change(screen.getByPlaceholderText(SEARCH_PLACEHOLDER), {
            target: { value: '' },
        })
        expect(header.getAttribute('aria-expanded')).toBe(String(!collapsed))
        fireEvent.transitionEnd(panel!)
        expect(Boolean(screen.queryByRole('button', { name: /Matching pinned task/ }))).toBe(!collapsed)
        fireEvent.change(screen.getByPlaceholderText(SEARCH_PLACEHOLDER), { target: { value: 'Matching' } })
        expect(panel?.getAttribute('data-open')).toBe('true')
    })

    it('keeps Pinned folded when jumping to a matching unpinned blocker', () => {
        const sessions = [
            makeSession({
                id: 'matching-pin', globalPinned: true, updatedAt: 100,
                metadata: { path: '/work/project', name: 'Matching pinned task', flavor: 'unknown' },
            }),
            makeSession({
                id: 'matching-blocker', updatedAt: 100,
                lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
                metadata: { path: '/work/project', name: 'Matching blocker', flavor: 'unknown' },
            }),
        ]
        renderWithProviders(<SessionList sessions={sessions} selectedSessionId={null}
            onSelect={vi.fn()} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null} />)
        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        fireEvent.change(screen.getByPlaceholderText(SEARCH_PLACEHOLDER), { target: { value: 'Matching' } })
        const header = screen.getByTitle('Pinned sessions')
        const panel = header.nextElementSibling!
        fireEvent.click(header)
        fireEvent.transitionEnd(panel)
        expect(header).toHaveAttribute('aria-expanded', 'false')
        const scroll = vi.fn()
        Element.prototype.scrollIntoView = scroll
        fireEvent.click(screen.getByTestId('blocked-jump-pill'), { detail: 0 })
        expect(header).toHaveAttribute('aria-expanded', 'false')
        expect(screen.queryByRole('button', { name: /Matching pinned task/ })).toBeNull()
        expect(scroll).toHaveBeenCalled()
        expect(document.activeElement).toBe(document.querySelector('[data-session-id="matching-blocker"]'))
        fireEvent.click(screen.getByRole('button', { name: `${SEARCH_LABEL}: Matching` }))
        expect(screen.getByPlaceholderText(SEARCH_PLACEHOLDER)).toHaveValue('Matching')
        delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
    })

    it.each([false, true])('reveals a read pinned blocker under Unread only and preserves saved fold=%s', (collapsed) => {
        const sessions = [
            makeSession({
                id: 'unread-pin', globalPinned: true, updatedAt: 100, contentRevision: 1,
                readState: { readRevision: 0, manualUnread: false, version: 0 },
                metadata: { path: '/work/project', name: 'Unread pinned task', flavor: 'unknown' },
            }),
            makeSession({
                id: 'read-blocker', globalPinned: true, updatedAt: 100, contentRevision: 1,
                readState: { readRevision: 1, manualUnread: false, version: 0 },
                lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
                metadata: { path: '/work/project', name: 'Read pinned blocker', flavor: 'unknown' },
            }),
        ]
        renderWithProviders(<SessionList sessions={sessions} selectedSessionId={null}
            onSelect={vi.fn()} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null} />)
        const header = screen.getByTitle('Pinned sessions')
        const panel = header.nextElementSibling!
        if (collapsed) {
            fireEvent.click(header)
            fireEvent.transitionEnd(panel)
        }
        const toggleUnread = () => {
            fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
            fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Unread only' }))
            fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        }
        toggleUnread()
        expect(screen.queryByRole('button', { name: /Read pinned blocker/ })).toBeNull()
        fireEvent.click(header)
        fireEvent.transitionEnd(panel)
        expect(header).toHaveAttribute('aria-expanded', 'false')
        const scroll = vi.fn()
        Element.prototype.scrollIntoView = scroll
        fireEvent.click(screen.getByTestId('blocked-jump-pill'), { detail: 0 })
        expect(header).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByRole('button', { name: /Read pinned blocker/ })).toBeInTheDocument()
        expect(scroll).toHaveBeenCalled()
        expect(document.activeElement).toBe(document.querySelector('[data-session-id="read-blocker"]'))
        toggleUnread()
        expect(header).toHaveAttribute('aria-expanded', String(!collapsed))
        fireEvent.transitionEnd(panel)
        delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
    })

    it('reveals collapsed global pins in Unread only and resets overrides when filtering ends', () => {
        const sessions = [makeSession({
            id: 'unread-global-pin',
            globalPinned: true,
            updatedAt: 100,
            contentRevision: 1,
            readState: { readRevision: 0, manualUnread: false, version: 0 },
            metadata: { path: '/work/project', name: 'Unread pinned task', flavor: 'unknown' },
        })]
        renderWithProviders(
            <SessionList
                sessions={sessions}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                api={null}
            />
        )

        const header = screen.getByTitle('Pinned sessions')
        const panel = header.nextElementSibling!
        fireEvent.click(header)
        fireEvent.transitionEnd(panel)
        expect(header).toHaveAttribute('aria-expanded', 'false')
        expect(screen.queryByRole('button', { name: /Unread pinned task/ })).toBeNull()

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Unread only' }))
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        expect(panel).toHaveAttribute('data-open', 'true')
        expect(header).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByRole('button', { name: /Unread pinned task/ })).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        fireEvent.change(screen.getByPlaceholderText(SEARCH_PLACEHOLDER), {
            target: { value: 'Unread' },
        })
        expect(panel).toHaveAttribute('data-open', 'true')
        expect(header).toHaveAttribute('aria-expanded', 'true')
        fireEvent.keyDown(header, { key: 'Enter' })
        fireEvent.transitionEnd(panel)
        expect(panel).not.toHaveAttribute('data-open')

        fireEvent.change(screen.getByPlaceholderText(SEARCH_PLACEHOLDER), {
            target: { value: '' },
        })
        expect(panel).not.toHaveAttribute('data-open')
        fireEvent.blur(screen.getByTestId('session-list-search'), { relatedTarget: document.body })
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Unread only' }))
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        expect(header).toHaveAttribute('aria-expanded', 'false')
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Unread only' }))
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        expect(panel).toHaveAttribute('data-open', 'true')
        expect(header).toHaveAttribute('aria-expanded', 'true')
    })

    it('reveals collapsed global pins when Working only is enabled', () => {
        const sessions = [makeSession({
            id: 'working-global-pin',
            globalPinned: true,
            active: true,
            thinking: true,
            metadata: { path: '/work/project', name: 'Working pinned task', flavor: 'unknown' },
        })]
        renderWithProviders(
            <SessionList
                sessions={sessions}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                api={null}
            />
        )
        const header = screen.getByTitle('Pinned sessions')
        const panel = header.nextElementSibling!
        fireEvent.click(header)
        fireEvent.transitionEnd(panel)
        expect(header).toHaveAttribute('aria-expanded', 'false')

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Working only' }))
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        expect(panel).toHaveAttribute('data-open', 'true')
        expect(header).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByRole('button', { name: /Working pinned task/ })).toBeInTheDocument()
    })

    it('allows a directory group to collapse while searching', () => {
        const sessions = [
            makeSession({
                id: 'session-match',
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Matching task', flavor: 'codex' },
            }),
            makeSession({
                id: 'session-other',
                updatedAt: 90,
                metadata: { path: '/work/hapi', name: 'Other task', flavor: 'codex' },
            }),
        ]
        render(renderSessionList(sessions, null))

        const projectHeader = screen.getByTitle('/work/hapi')
        const projectPanel = projectHeader.nextElementSibling
        expect(projectPanel?.getAttribute('data-open')).toBeNull()

        // Establish a manual collapsed state before filtering. The filter
        // still opens the group by default so matching sessions remain visible.
        fireEvent.click(projectHeader)
        fireEvent.click(projectHeader)
        expect(projectPanel?.getAttribute('data-open')).toBeNull()

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const searchInput = screen.getByPlaceholderText(SEARCH_PLACEHOLDER)
        fireEvent.change(searchInput, {
            target: { value: 'Matching' },
        })

        expect(projectPanel?.getAttribute('data-open')).toBe('true')

        fireEvent.click(projectHeader)
        expect(projectPanel?.getAttribute('data-open')).toBeNull()

        fireEvent.click(projectHeader)
        expect(projectPanel?.getAttribute('data-open')).toBe('true')

        fireEvent.change(searchInput, { target: { value: '' } })
        expect(projectPanel?.getAttribute('data-open')).toBeNull()
    })

    it('restores a selected group collapse after filtering excludes the selected session', async () => {
        const sessions = [
            makeSession({
                id: 'session-selected',
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Selected task', flavor: 'codex' },
            }),
            makeSession({
                id: 'session-match',
                updatedAt: 90,
                metadata: { path: '/work/hapi', name: 'Matching task', flavor: 'codex' },
            }),
        ]
        render(renderSessionList(sessions, 'session-selected'))

        const projectHeader = screen.getByTitle('/work/hapi')
        const projectPanel = projectHeader.nextElementSibling
        await waitFor(() => {
            expect(projectPanel?.getAttribute('data-open')).toBe('true')
        })

        fireEvent.click(projectHeader)
        expect(projectPanel?.getAttribute('data-open')).toBeNull()

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const searchInput = screen.getByPlaceholderText(SEARCH_PLACEHOLDER)
        fireEvent.change(searchInput, { target: { value: 'Matching' } })
        expect(screen.queryByRole('button', { name: /Selected task/ })).toBeNull()
        expect(screen.getByRole('button', { name: /Matching task/ })).toBeInTheDocument()

        fireEvent.change(searchInput, { target: { value: '' } })
        await waitFor(() => {
            expect(projectPanel?.getAttribute('data-open')).toBeNull()
        })
    })

    it('toggles the running section with the keyboard', () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'all')
        const sessions = [
            makeSession({
                id: 'session-running',
                active: true,
                thinking: true,
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Running task', flavor: 'codex' },
            }),
        ]
        render(renderSessionList(sessions))

        const header = screen.getByRole('button', { name: /In progress/ })
        expect(header.getAttribute('aria-expanded')).toBe('true')

        fireEvent.keyDown(header, { key: 'Enter' })
        expect(header.getAttribute('aria-expanded')).toBe('false')

        fireEvent.keyDown(header, { key: ' ' })
        expect(header.getAttribute('aria-expanded')).toBe('true')
    })

    it('keeps the previous selected path open when selection moves', async () => {
        const sessions = [
            makeSession({
                id: 'session-first',
                updatedAt: 100,
                metadata: { path: '/work/first', name: 'First task', flavor: 'codex' },
            }),
            makeSession({
                id: 'session-second',
                updatedAt: 90,
                metadata: { path: '/work/second', name: 'Second task', flavor: 'codex' },
            })
        ]
        const { rerender } = render(renderSessionList(sessions, 'session-first'))
        const firstPanel = screen.getByTitle('/work/first').nextElementSibling

        expect(firstPanel?.getAttribute('data-open')).toBe('true')

        rerender(renderSessionList(sessions, 'session-second'))

        await waitFor(() => {
            expect(firstPanel?.getAttribute('data-open')).toBe('true')
        })
    })

    it('keeps the configured session preview fold while searching', () => {
        localStorage.setItem('hapi-session-preview-limit', '2')
        const sessions = Array.from({ length: 4 }, (_, index) => makeSession({
            id: `matching-${index + 1}`,
            updatedAt: 100 - index,
            metadata: {
                path: '/work/hapi',
                name: `Matching task ${index + 1}`,
                flavor: 'codex',
            },
        }))

        render(renderSessionList(sessions, null))
        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        fireEvent.change(screen.getByPlaceholderText(SEARCH_PLACEHOLDER), {
            target: { value: 'Matching task' },
        })

        expect(screen.getByRole('button', { name: /Matching task 1/ })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /Matching task 2/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /Matching task 3/ })).toBeNull()
        expect(screen.queryByRole('button', { name: /Matching task 4/ })).toBeNull()

        fireEvent.click(screen.getByRole('button', { name: 'Expand 2' }))

        expect(screen.getByRole('button', { name: /Matching task 3/ })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /Matching task 4/ })).toBeInTheDocument()
    })

    it('mounts collapsed group rows only while open or closing', () => {
        const sessions = [makeSession({
            id: 'session-closed',
            updatedAt: 100,
            metadata: { path: '/work/hapi', name: 'Closed task', flavor: 'codex' },
        })]
        render(renderSessionList(sessions, null))

        const header = screen.getByTitle('/work/hapi')
        expect(screen.queryByRole('button', { name: /Closed task/ })).toBeNull()

        fireEvent.click(header)
        const row = screen.getByRole('button', { name: /Closed task/ })

        fireEvent.click(header)
        expect(row).toBeInTheDocument()
        const panel = row.closest('.collapsible-panel')!
        fireEvent.transitionEnd(panel.querySelector('.collapsible-inner')!)
        expect(row).toBeInTheDocument()
        fireEvent.transitionEnd(panel)
        expect(screen.queryByRole('button', { name: /Closed task/ })).toBeNull()
    })

    it('keeps a collapsing row mounted while its rename dialog is open', () => {
        const sessions = [makeSession({
            id: 'session-closed',
            updatedAt: 100,
            metadata: { path: '/work/hapi', name: 'Closed task', flavor: 'codex' },
        })]
        render(renderSessionList(sessions, null))

        const header = screen.getByTitle('/work/hapi')
        fireEvent.click(header)
        const row = screen.getByRole('button', { name: /Closed task/ })
        fireEvent.contextMenu(row)
        fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
        expect(screen.getByRole('dialog', { name: 'Rename Session' })).toBeInTheDocument()

        fireEvent.click(header)
        const panel = row.closest('.collapsible-panel')!
        fireEvent.transitionEnd(panel)
        expect(screen.getByRole('dialog', { name: 'Rename Session' })).toBeInTheDocument()

        fireEvent.keyDown(screen.getByRole('dialog', { name: 'Rename Session' }), { key: 'Escape' })
        expect(screen.queryByRole('dialog', { name: 'Rename Session' })).toBeNull()
        expect(screen.queryByRole('button', { name: /Closed task/ })).toBeNull()
    })

    it('expands and collapses the session preview one batch at a time', () => {
        localStorage.setItem('hapi-session-preview-limit', '2')
        const sessions = Array.from({ length: 6 }, (_, index) => makeSession({
            id: `session-${index + 1}`,
            updatedAt: 100 - index,
            metadata: {
                path: '/work/hapi',
                name: `Task ${index + 1}`,
                flavor: 'codex',
            },
        }))

        render(renderSessionList(sessions, null))
        fireEvent.click(screen.getByTitle('/work/hapi'))

        expect(screen.getByRole('button', { name: 'Expand 2' })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Collapse 2' })).toBeNull()

        fireEvent.click(screen.getByRole('button', { name: 'Expand 2' }))

        expect(screen.getByRole('button', { name: /Task 4/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /Task 5/ })).toBeNull()
        expect(screen.getByRole('button', { name: 'Collapse 2' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Expand 2' })).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Expand 2' }))

        expect(screen.getByRole('button', { name: /Task 6/ })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Collapse 2' })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Expand 2' })).toBeNull()

        fireEvent.click(screen.getByRole('button', { name: 'Collapse 2' }))

        expect(screen.queryByRole('button', { name: /Task 5/ })).toBeNull()
        expect(screen.getByRole('button', { name: 'Collapse 2' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Expand 2' })).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Collapse 2' }))

        expect(screen.queryByRole('button', { name: /Task 3/ })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Collapse 2' })).toBeNull()
        expect(screen.getByRole('button', { name: 'Expand 2' })).toBeInTheDocument()
    })

    it('keeps Collapse after expanding a partial batch before an unread tail', async () => {
        localStorage.setItem('hapi-session-preview-limit', '8')
        const sessions = Array.from({ length: 17 }, (_, index) => makeSession({
            id: `session-${index + 1}`,
            updatedAt: 100 - index,
            createdAt: 100 - index,
            active: true,
            readState: index >= 9 ? { readRevision: 0, manualUnread: true, version: 0 } : undefined,
            metadata: { path: '/work/hapi', name: `Row ${index + 1}`, flavor: 'pi' },
        }))

        render(renderSessionList(sessions, null))
        expect(screen.getByTitle('/work/hapi')).toHaveAttribute('aria-expanded', 'true')
        expect(screen.queryByRole('button', { name: /Row 9\b/ })).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Expand 1' }))
        await waitFor(() => expect(screen.getByRole('button', { name: /Row 9\b/ })).toBeInTheDocument())
        expect(screen.queryByRole('button', { name: /Expand/ })).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Collapse 1' }))
        expect(screen.queryByRole('button', { name: /Row 9\b/ })).toBeNull()
        expect(screen.getByRole('button', { name: /Row 17\b/ })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Expand 1' })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /Collapse/ })).toBeNull()
    })

    it('does not offer a no-op collapse when required sessions exceed the preview limit', () => {
        localStorage.setItem('hapi-session-preview-limit', '2')
        const sessions = Array.from({ length: 4 }, (_, index) => makeSession({
            id: `session-${index + 1}`,
            updatedAt: 100 - index,
            // Required via unread rather than a pending request. #1717 floats
            // every prompt-parked row into the Blocked section, so a pending
            // row can no longer be both group-resident and required — unread
            // is the other `requiredIds` trigger and stays in its group.
            active: index > 0,
            readState: index > 0 ? { readRevision: 0, manualUnread: true, version: 0 } : undefined,
            metadata: {
                path: '/work/hapi',
                name: `Task ${index + 1}`,
                flavor: 'codex',
            },
        }))

        render(renderSessionList(sessions, null))

        expect(screen.queryByRole('button', { name: /Collapse/ })).toBeNull()
        expect(screen.queryByRole('button', { name: /Task 1/ })).toBeNull()
        expect(screen.getByRole('button', { name: 'Expand 1' })).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Expand 1' }))

        expect(screen.getByRole('button', { name: /Task 1/ })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Collapse 1' })).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Collapse 1' }))

        expect(screen.queryByRole('button', { name: /Task 1/ })).toBeNull()
        expect(screen.queryByRole('button', { name: /Collapse/ })).toBeNull()
    })

    it('expands from the rendered count when required sessions exceed the preview limit', () => {
        localStorage.setItem('hapi-session-preview-limit', '2')
        const sessions = Array.from({ length: 8 }, (_, index) => makeSession({
            id: `session-${index + 1}`,
            updatedAt: 100 - index,
            // See above: unread keeps a required row in its group.
            active: index < 5,
            readState: index < 5 ? { readRevision: 0, manualUnread: true, version: 0 } : undefined,
            metadata: {
                path: '/work/hapi',
                name: `Task ${index + 1}`,
                flavor: 'codex',
            },
        }))

        render(renderSessionList(sessions, null))

        expect(screen.getByRole('button', { name: /Task 5/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /Task 6/ })).toBeNull()
        expect(screen.getByRole('button', { name: 'Expand 2' })).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Expand 2' }))

        expect(screen.getByRole('button', { name: /Task 6/ })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /Task 7/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /Task 8/ })).toBeNull()
        expect(screen.getByRole('button', { name: 'Expand 1' })).toBeInTheDocument()
    })
})

describe('SessionList search toggle', () => {
    it('expands on icon click and keeps filtering after collapsing on blur', () => {
        const sessions = [
            makeSession({
                id: 'session-match',
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Matching task', flavor: 'codex' },
            }),
            makeSession({
                id: 'session-other',
                updatedAt: 90,
                metadata: { path: '/work/hapi', name: 'Other task', flavor: 'codex' },
            }),
        ]

        renderWithProviders(
            <SessionList
                sessions={sessions}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        // Collapsed by default: only the toggle icon is rendered.
        expect(screen.queryByPlaceholderText(SEARCH_PLACEHOLDER)).toBeNull()

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const input = screen.getByPlaceholderText(SEARCH_PLACEHOLDER)
        expect(input).toHaveFocus()

        fireEvent.change(input, { target: { value: 'Matching' } })
        expect(screen.getByRole('button', { name: /Matching task/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /Other task/ })).toBeNull()

        // Blur collapses back to the icon; the query stays applied.
        fireEvent.blur(input)
        expect(screen.queryByPlaceholderText(SEARCH_PLACEHOLDER)).toBeNull()
        expect(screen.getByRole('button', { name: /Search sessions/ })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /Matching task/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /Other task/ })).toBeNull()
    })

    it('clears stale content results before the next query debounce finishes', async () => {
        vi.useFakeTimers()
        try {
            const matchingSession = makeSession({
                id: 'content-match',
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Content match', flavor: 'codex' },
            })
            const api = {
                searchSessionContent: vi.fn().mockResolvedValue({
                    results: [{
                        session: matchingSession,
                        match: {
                            messageId: 'message-1',
                            role: 'user' as const,
                            seq: 1,
                            createdAt: 1,
                            snippet: 'old query result',
                        },
                    }],
                }),
            } as unknown as ApiClient

            renderWithProviders(
                <SessionList
                    sessions={[matchingSession]}
                    selectedSessionId={null}
                    onSelect={vi.fn()}
                    onNewSession={vi.fn()}
                    onRefresh={vi.fn()}
                    isLoading={false}
                    renderHeader={false}
                    api={api}
                />
            )

            fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
            fireEvent.click(screen.getByTestId('session-list-search-scope'))
            const input = screen.getByRole('searchbox')
            fireEvent.change(input, { target: { value: 'old query' } })

            await act(async () => {
                vi.advanceTimersByTime(180)
                await Promise.resolve()
                await Promise.resolve()
            })
            expect(screen.getByRole('button', { name: /Content match/ })).toBeInTheDocument()

            fireEvent.change(input, { target: { value: 'new query' } })

            expect(screen.queryByRole('button', { name: /Content match/ })).toBeNull()
            expect(screen.getByText('Searching message content…')).toBeInTheDocument()
        } finally {
            vi.useRealTimers()
        }
    })

    it('does not re-run an open content search on a revision-only patch with the same candidate ids (#1717 cold-review round 36)', async () => {
        // A keepalive broadcast bumps thinkingRevision on every tick, which
        // isRenderIrrelevantPatch treats as render-relevant on purpose — so
        // the session gets a NEW object reference (and the candidate list a
        // new array) even though nothing visible, including which sessions
        // are candidates, actually changed. A search keyed on that array by
        // REFERENCE would abort and restart on every such tick.
        vi.useFakeTimers()
        try {
            const matchingSession = makeSession({
                id: 'content-match-stable',
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Content match', flavor: 'codex' },
            })
            const searchSessionContent = vi.fn().mockResolvedValue({
                results: [{
                    session: matchingSession,
                    match: {
                        messageId: 'message-1',
                        role: 'user' as const,
                        seq: 1,
                        createdAt: 1,
                        snippet: 'query result',
                    },
                }],
            })
            const api = { searchSessionContent } as unknown as ApiClient

            const { rerender } = renderWithProviders(
                <SessionList
                    sessions={[matchingSession]}
                    selectedSessionId={null}
                    onSelect={vi.fn()}
                    onNewSession={vi.fn()}
                    onRefresh={vi.fn()}
                    isLoading={false}
                    renderHeader={false}
                    api={api}
                />
            )

            fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
            fireEvent.click(screen.getByTestId('session-list-search-scope'))
            fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'query' } })

            await act(async () => {
                vi.advanceTimersByTime(180)
                await Promise.resolve()
                await Promise.resolve()
            })
            expect(searchSessionContent).toHaveBeenCalledTimes(1)
            expect(screen.getByRole('button', { name: /Content match/ })).toBeInTheDocument()

            // Same id, same visible content, but a NEW object reference —
            // exactly what a revision-only keepalive patch produces.
            const revisionOnlyBump = { ...matchingSession }
            rerender(
                <QueryClientProvider client={new QueryClient()}>
                    <ToastProvider>
                        <I18nProvider>
                            <SessionList
                                sessions={[revisionOnlyBump]}
                                selectedSessionId={null}
                                onSelect={vi.fn()}
                                onNewSession={vi.fn()}
                                onRefresh={vi.fn()}
                                isLoading={false}
                                renderHeader={false}
                                api={api}
                            />
                        </I18nProvider>
                    </ToastProvider>
                </QueryClientProvider>
            )

            await act(async () => {
                vi.advanceTimersByTime(180)
                await Promise.resolve()
                await Promise.resolve()
            })

            expect(searchSessionContent).toHaveBeenCalledTimes(1)
            expect(screen.getByRole('button', { name: /Content match/ })).toBeInTheDocument()
        } finally {
            vi.useRealTimers()
        }
    })

    it('refetches content search when a candidate gets a new operator prompt, even with the same candidate ids (#1717 cold-review round 37)', async () => {
        // contentRevision only advances for eligible AGENT output (the
        // unread badge's own definition), so a new OPERATOR message needs
        // its own signal or a prompt the operator just typed would never
        // surface as a content-search match.
        vi.useFakeTimers()
        try {
            const candidate = makeSession({
                id: 'content-new-prompt',
                updatedAt: 100,
                contentRevision: 1,
                lastUserMessageAt: 50,
                metadata: { path: '/work/hapi', name: 'New prompt', flavor: 'codex' },
            })
            const searchSessionContent = vi.fn().mockResolvedValue({ results: [] })
            const api = { searchSessionContent } as unknown as ApiClient

            const { rerender } = renderWithProviders(
                <SessionList
                    sessions={[candidate]}
                    selectedSessionId={null}
                    onSelect={vi.fn()}
                    onNewSession={vi.fn()}
                    onRefresh={vi.fn()}
                    isLoading={false}
                    renderHeader={false}
                    api={api}
                />
            )

            fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
            fireEvent.click(screen.getByTestId('session-list-search-scope'))
            fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'query' } })

            await act(async () => {
                vi.advanceTimersByTime(180)
                await Promise.resolve()
                await Promise.resolve()
            })
            expect(searchSessionContent).toHaveBeenCalledTimes(1)

            // Same id, same membership, contentRevision unchanged — only a
            // new operator prompt arrived.
            const withNewPrompt = { ...candidate, lastUserMessageAt: 9000 }
            rerender(
                <QueryClientProvider client={new QueryClient()}>
                    <ToastProvider>
                        <I18nProvider>
                            <SessionList
                                sessions={[withNewPrompt]}
                                selectedSessionId={null}
                                onSelect={vi.fn()}
                                onNewSession={vi.fn()}
                                onRefresh={vi.fn()}
                                isLoading={false}
                                renderHeader={false}
                                api={api}
                            />
                        </I18nProvider>
                    </ToastProvider>
                </QueryClientProvider>
            )

            await act(async () => {
                vi.advanceTimersByTime(10_000)
                await Promise.resolve()
                await Promise.resolve()
            })

            expect(searchSessionContent).toHaveBeenCalledTimes(2)
        } finally {
            vi.useRealTimers()
        }
    })

    it('refetches content search when a candidate transcript grows, even with the same candidate ids (#1717 cold-review round 37)', async () => {
        // Membership-stability (round 36) correctly stops refetching when
        // nothing joined or left the candidate set. But a NEW matching
        // message inside an EXISTING candidate's transcript doesn't change
        // membership either — only `contentRevision`. Without that signal
        // in the effect's own dependencies, a fresh match (or an updated
        // snippet/target for an existing one) would never surface.
        vi.useFakeTimers()
        try {
            const candidate = makeSession({
                id: 'content-growing-transcript',
                updatedAt: 100,
                contentRevision: 1,
                metadata: { path: '/work/hapi', name: 'Growing transcript', flavor: 'codex' },
            })
            const searchSessionContent = vi.fn().mockResolvedValue({ results: [] })
            const api = { searchSessionContent } as unknown as ApiClient

            const { rerender } = renderWithProviders(
                <SessionList
                    sessions={[candidate]}
                    selectedSessionId={null}
                    onSelect={vi.fn()}
                    onNewSession={vi.fn()}
                    onRefresh={vi.fn()}
                    isLoading={false}
                    renderHeader={false}
                    api={api}
                />
            )

            fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
            fireEvent.click(screen.getByTestId('session-list-search-scope'))
            fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'query' } })

            await act(async () => {
                vi.advanceTimersByTime(180)
                await Promise.resolve()
                await Promise.resolve()
            })
            expect(searchSessionContent).toHaveBeenCalledTimes(1)

            // Same id, same membership — only the transcript grew.
            const withNewMessage = { ...candidate, contentRevision: 2 }
            rerender(
                <QueryClientProvider client={new QueryClient()}>
                    <ToastProvider>
                        <I18nProvider>
                            <SessionList
                                sessions={[withNewMessage]}
                                selectedSessionId={null}
                                onSelect={vi.fn()}
                                onNewSession={vi.fn()}
                                onRefresh={vi.fn()}
                                isLoading={false}
                                renderHeader={false}
                                api={api}
                            />
                        </I18nProvider>
                    </ToastProvider>
                </QueryClientProvider>
            )

            await act(async () => {
                vi.advanceTimersByTime(10_000)
                await Promise.resolve()
                await Promise.resolve()
            })

            expect(searchSessionContent).toHaveBeenCalledTimes(2)
        } finally {
            vi.useRealTimers()
        }
    })

    it('keeps content results on screen and refreshes them at most every 10 seconds while a session is running', async () => {
        vi.useFakeTimers()
        try {
            const running = makeSession({
                id: 'content-running',
                updatedAt: 100,
                contentRevision: 1,
                metadata: { path: '/work/hapi', name: 'Running session', flavor: 'codex' },
            })
            const idle = makeSession({
                id: 'content-idle',
                updatedAt: 200,
                metadata: { path: '/work/hapi', name: 'Idle session', flavor: 'codex' },
            })
            const response = {
                results: [{ session: running, match: { messageId: 'message-1', role: 'assistant' as const, seq: 1, createdAt: 1, snippet: 'query result' } }],
            }
            // Each search takes longer than the time until the next message.
            const searchSessionContent = vi.fn((_query: string, _limit: number, signal: AbortSignal) => new Promise((resolve, reject) => {
                const timer = setTimeout(() => resolve(response), 1500)
                signal.addEventListener('abort', () => {
                    clearTimeout(timer)
                    reject(new DOMException('Aborted', 'AbortError'))
                })
            }))
            const api = { searchSessionContent } as unknown as ApiClient
            let produceOutput: () => void = () => {}
            function Search() {
                const [contentRevision, setContentRevision] = useState(1)
                produceOutput = () => setContentRevision(revision => revision + 1)
                const sessions = [{ ...running, contentRevision }, idle]
                return (
                    <SessionList
                        sessions={contentRevision % 2 === 0 ? sessions : sessions.reverse()}
                        selectedSessionId={null}
                        onSelect={vi.fn()}
                        onNewSession={vi.fn()}
                        onRefresh={vi.fn()}
                        isLoading={false}
                        renderHeader={false}
                        api={api}
                    />
                )
            }
            renderWithProviders(<Search />)
            fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
            fireEvent.click(screen.getByTestId('session-list-search-scope'))
            fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'query' } })

            for (let second = 1; second <= 25; second++) {
                act(produceOutput)
                await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
                if (second < 2) continue
                expect(screen.getByRole('button', { name: /Running session/ })).toBeInTheDocument()
                expect(screen.queryByText('Searching message content…')).toBeNull()
            }
            expect(searchSessionContent).toHaveBeenCalledTimes(3)
        } finally {
            vi.useRealTimers()
        }
    })

    it('retries a failed content search, but not for an invalid query or a changed session order', async () => {
        vi.useFakeTimers()
        try {
            const sessions = ['first', 'second'].map(id => makeSession({
                id, contentRevision: 1, metadata: { path: '/work/hapi', name: 'Session ' + id, flavor: 'codex' },
            }))
            const searchSessionContent = vi.fn().mockResolvedValue({
                results: [{ session: sessions[0], match: { messageId: 'message-1', role: 'assistant' as const, seq: 1, createdAt: 1, snippet: 'query result' } }],
            })
            const api = { searchSessionContent } as unknown as ApiClient
            let update: (sessions: SessionSummary[]) => void = () => {}
            function Search() {
                const [current, setCurrent] = useState(sessions)
                update = setCurrent
                return (
                    <SessionList
                        sessions={current} selectedSessionId={null} onSelect={vi.fn()} onNewSession={vi.fn()}
                        onRefresh={vi.fn()} isLoading={false} renderHeader={false} api={api}
                    />
                )
            }
            const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
            renderWithProviders(<Search />)
            fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
            fireEvent.click(screen.getByTestId('session-list-search-scope'))

            searchSessionContent.mockRejectedValueOnce(new Error('Temporary search failure'))
            fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'query' } })
            await advance(180)
            expect(screen.getByText('Message content search failed.')).toBeInTheDocument()
            expect(screen.queryByText('Searching message content…')).toBeNull()
            // Stops other requests of the same search before the next attempt.
            expect(searchSessionContent.mock.lastCall?.[2].aborted).toBe(true)
            await advance(10_000)
            expect(searchSessionContent).toHaveBeenCalledTimes(2)
            expect(screen.queryByText('Message content search failed.')).toBeNull()

            searchSessionContent.mockRejectedValueOnce(new Error('Temporary search failure'))
            act(() => update([{ ...sessions[0], contentRevision: 2 }, sessions[1]]))
            await advance(10_000)
            expect(searchSessionContent).toHaveBeenCalledTimes(3)
            expect(screen.getByRole('button', { name: /Session first/ })).toBeInTheDocument()
            await advance(10_000)
            expect(searchSessionContent).toHaveBeenCalledTimes(4)

            act(() => update([sessions[1], { ...sessions[0], contentRevision: 2 }]))
            await advance(30_000)
            expect(searchSessionContent).toHaveBeenCalledTimes(4)

            searchSessionContent.mockRejectedValueOnce(new ApiError('Query is too long', 400))
            fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'a rejected query' } })
            await advance(180)
            await advance(30_000)
            act(() => update([sessions[1], { ...sessions[0], contentRevision: 3 }]))
            await advance(30_000)
            expect(searchSessionContent).toHaveBeenCalledTimes(5)
            expect(screen.getByText('Message content search failed.')).toBeInTheDocument()

            fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'query' } })
            await advance(180)
            act(() => update([sessions[1], { ...sessions[0], contentRevision: 4 }]))
            await advance(10_000)
            expect(searchSessionContent).toHaveBeenCalledTimes(7)
        } finally {
            vi.useRealTimers()
        }
    })

    it('reflects a live dismissal in content-search results without needing a refetch (#1717 cold-review round 37)', async () => {
        // The round-36 fix above stops refetching when the candidate id set
        // is unchanged. That is correct for the refetch itself, but a search
        // hit's own rendered row must still track the LIVE session, not the
        // one frozen in the search response, or a dismissal that doesn't
        // change membership never becomes visible until something else
        // forces a refetch.
        vi.useFakeTimers()
        try {
            const blockedSession = makeSession({
                id: 'content-dismiss-stale',
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Dismiss me', flavor: 'codex' },
                lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' }
            })
            const searchSessionContent = vi.fn().mockResolvedValue({
                results: [{
                    session: blockedSession,
                    match: {
                        messageId: 'message-1',
                        role: 'user' as const,
                        seq: 1,
                        createdAt: 1,
                        snippet: 'query result',
                    },
                }],
            })
            const api = { searchSessionContent } as unknown as ApiClient

            const { rerender } = renderWithProviders(
                <SessionList
                    sessions={[blockedSession]}
                    selectedSessionId={null}
                    onSelect={vi.fn()}
                    onNewSession={vi.fn()}
                    onRefresh={vi.fn()}
                    isLoading={false}
                    renderHeader={false}
                    api={api}
                />
            )

            fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
            fireEvent.click(screen.getByTestId('session-list-search-scope'))
            fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'query' } })

            await act(async () => {
                vi.advanceTimersByTime(180)
                await Promise.resolve()
                await Promise.resolve()
            })
            expect(searchSessionContent).toHaveBeenCalledTimes(1)
            expect(document.querySelector('[data-session-id="content-dismiss-stale"]'))
                .toHaveAttribute('data-session-blocked', 'active')

            // Same id, same membership (so the round-36 stabilization keeps
            // the candidate array reference and does not refetch) but the
            // operator just dismissed the blocker.
            const dismissed = { ...blockedSession, blockedAck: { at: Date.now(), reason: 'handled' } }
            rerender(
                <QueryClientProvider client={new QueryClient()}>
                    <ToastProvider>
                        <I18nProvider>
                            <SessionList
                                sessions={[dismissed]}
                                selectedSessionId={null}
                                onSelect={vi.fn()}
                                onNewSession={vi.fn()}
                                onRefresh={vi.fn()}
                                isLoading={false}
                                renderHeader={false}
                                api={api}
                            />
                        </I18nProvider>
                    </ToastProvider>
                </QueryClientProvider>
            )

            await act(async () => {
                vi.advanceTimersByTime(180)
                await Promise.resolve()
                await Promise.resolve()
            })

            expect(searchSessionContent).toHaveBeenCalledTimes(1)
            expect(document.querySelector('[data-session-id="content-dismiss-stale"]'))
                .not.toHaveAttribute('data-session-blocked')
        } finally {
            vi.useRealTimers()
        }
    })

    it('applies the active-only sidebar filter to content-search results', async () => {
        localStorage.setItem('hapi-show-active-sessions-only', 'true')
        vi.useFakeTimers()
        try {
            const inactiveMatch = makeSession({
                id: 'inactive-content-match',
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Inactive content match', flavor: 'codex' },
            })
            const api = {
                searchSessionContent: vi.fn().mockResolvedValue({
                    results: [{
                        session: inactiveMatch,
                        match: {
                            messageId: 'message-1',
                            role: 'user' as const,
                            seq: 1,
                            createdAt: 1,
                            snippet: 'content result',
                        },
                    }],
                }),
            } as unknown as ApiClient

            renderWithProviders(
                <SessionList
                    sessions={[inactiveMatch]}
                    selectedSessionId={null}
                    onSelect={vi.fn()}
                    onNewSession={vi.fn()}
                    onRefresh={vi.fn()}
                    isLoading={false}
                    renderHeader={false}
                    api={api}
                />
            )

            fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
            fireEvent.click(screen.getByTestId('session-list-search-scope'))
            fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'content' } })

            await act(async () => {
                vi.advanceTimersByTime(180)
                await Promise.resolve()
                await Promise.resolve()
            })

            expect(screen.queryByRole('button', { name: /Inactive content match/ })).toBeNull()
        } finally {
            vi.useRealTimers()
            localStorage.removeItem('hapi-show-active-sessions-only')
        }
    })

    it('passes the filtered sidebar session scope before applying the content result limit', async () => {
        localStorage.setItem('hapi-show-active-sessions-only', 'true')
        vi.useFakeTimers()
        try {
            const activeMatch = makeSession({
                id: 'active-content-match',
                active: true,
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Active content match', flavor: 'codex' },
            })
            const inactiveMatch = makeSession({
                id: 'inactive-content-match',
                updatedAt: 90,
                metadata: { path: '/work/hapi', name: 'Inactive content match', flavor: 'codex' },
            })
            const api = {
                searchSessionContent: vi.fn().mockResolvedValue({ results: [] }),
            } as unknown as ApiClient

            renderWithProviders(
                <SessionList
                    sessions={[activeMatch, inactiveMatch]}
                    selectedSessionId={null}
                    onSelect={vi.fn()}
                    onNewSession={vi.fn()}
                    onRefresh={vi.fn()}
                    isLoading={false}
                    renderHeader={false}
                    api={api}
                />
            )

            fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
            fireEvent.click(screen.getByTestId('session-list-search-scope'))
            fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'content' } })

            await act(async () => {
                vi.advanceTimersByTime(180)
                await Promise.resolve()
            })

            expect(api.searchSessionContent).toHaveBeenCalledWith(
                'content',
                50,
                expect.any(AbortSignal),
                ['active-content-match']
            )
        } finally {
            vi.useRealTimers()
            localStorage.removeItem('hapi-show-active-sessions-only')
        }
    })


    it('explains when no content result may be incomplete because long messages were truncated', async () => {
        vi.useFakeTimers()
        try {
            const session = makeSession({
                id: 'content-truncated',
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Content truncated', flavor: 'codex' },
            })
            const api = {
                searchSessionContent: vi.fn().mockResolvedValue({
                    results: [],
                    hasPotentiallyIncompleteResults: true,
                }),
            } as unknown as ApiClient

            renderWithProviders(
                <SessionList
                    sessions={[session]}
                    selectedSessionId={null}
                    onSelect={vi.fn()}
                    onNewSession={vi.fn()}
                    onRefresh={vi.fn()}
                    isLoading={false}
                    renderHeader={false}
                    api={api}
                />
            )

            fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
            fireEvent.click(screen.getByTestId('session-list-search-scope'))
            fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'missing' } })

            await act(async () => {
                vi.advanceTimersByTime(180)
                await Promise.resolve()
                await Promise.resolve()
            })

            expect(screen.getByText(/Some long messages were truncated/)).toBeInTheDocument()
        } finally {
            vi.useRealTimers()
        }
    })

    it('shows incomplete coverage when content results are nonempty', async () => {
        vi.useFakeTimers()
        try {
            const session = makeSession({
                id: 'content-partial',
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Content partial', flavor: 'codex' },
            })
            const api = {
                searchSessionContent: vi.fn().mockResolvedValue({
                    results: [{
                        session,
                        match: {
                            messageId: 'message-1',
                            role: 'user' as const,
                            seq: 1,
                            createdAt: 1,
                            snippet: 'partial result',
                            truncated: false,
                        },
                    }],
                    hasPotentiallyIncompleteResults: true,
                }),
            } as unknown as ApiClient

            renderWithProviders(
                <SessionList
                    sessions={[session]}
                    selectedSessionId={null}
                    onSelect={vi.fn()}
                    onNewSession={vi.fn()}
                    onRefresh={vi.fn()}
                    isLoading={false}
                    renderHeader={false}
                    api={api}
                />
            )

            fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
            fireEvent.click(screen.getByTestId('session-list-search-scope'))
            fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'partial' } })

            await act(async () => {
                vi.advanceTimersByTime(180)
                await Promise.resolve()
                await Promise.resolve()
            })

            expect(screen.getByRole('button', { name: /Content partial/ })).toBeInTheDocument()
            expect(screen.getByText(/Some long messages were truncated/)).toBeInTheDocument()
        } finally {
            vi.useRealTimers()
        }
    })

    it('does not issue a corpus search for a one-character content query', async () => {
        vi.useFakeTimers()
        try {
            const api = {
                searchSessionContent: vi.fn().mockResolvedValue({ results: [] }),
            } as unknown as ApiClient

            renderWithProviders(
                <SessionList
                    sessions={[makeSession({
                        id: 'short-query-session',
                        updatedAt: 100,
                        metadata: { path: '/work/hapi', name: 'Short query session', flavor: 'codex' },
                    })]}
                    selectedSessionId={null}
                    onSelect={vi.fn()}
                    onNewSession={vi.fn()}
                    onRefresh={vi.fn()}
                    isLoading={false}
                    renderHeader={false}
                    api={api}
                />
            )

            fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
            fireEvent.click(screen.getByTestId('session-list-search-scope'))
            fireEvent.change(screen.getByRole('searchbox'), { target: { value: '你' } })

            await act(async () => {
                vi.advanceTimersByTime(500)
                await Promise.resolve()
            })

            expect(api.searchSessionContent).not.toHaveBeenCalled()
        } finally {
            vi.useRealTimers()
        }
    })

    it('shows truncated query text on the collapsed search control when a text filter is active', () => {
        const sessions = [
            makeSession({
                id: 'session-jelly',
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'jellybot task', flavor: 'codex' },
            }),
            makeSession({
                id: 'session-other',
                updatedAt: 90,
                metadata: { path: '/work/hapi', name: 'Other task', flavor: 'codex' },
            }),
        ]

        renderWithProviders(
            <SessionList
                sessions={sessions}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const input = screen.getByPlaceholderText(SEARCH_PLACEHOLDER)
        fireEvent.change(input, { target: { value: 'jellybot' } })
        fireEvent.blur(input)

        expect(screen.queryByPlaceholderText(SEARCH_PLACEHOLDER)).toBeNull()
        const collapsed = screen.getByRole('button', { name: /Search sessions/ })
        expect(collapsed).toHaveTextContent('jellybot')
        expect(collapsed.className).toContain('bg-[var(--app-chat-user-chip-bg)]')
        expect(collapsed.className).toContain('text-[var(--app-chat-user-chip-fg)]')
        const clearButton = screen.getByRole('button', { name: 'Clear search' })
        expect(clearButton.className).toContain('bg-[var(--app-chat-user-chip-action-bg)]')
        expect(clearButton.className).toContain('text-[var(--app-chat-user-chip-action-fg)]')
        expect(clearButton.className).toContain('hover:text-[var(--app-chat-user-chip-action-hover-fg)]')
        expect(screen.getByRole('button', { name: /jellybot task/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /Other task/ })).toBeNull()
    })

    it('clears a collapsed text filter without expanding the search control', () => {
        const sessions = [
            makeSession({
                id: 'session-match',
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Matching task', flavor: 'codex' },
            }),
            makeSession({
                id: 'session-other',
                updatedAt: 90,
                metadata: { path: '/work/hapi', name: 'Other task', flavor: 'codex' },
            }),
        ]

        renderWithProviders(
            <SessionList
                sessions={sessions}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const input = screen.getByPlaceholderText(SEARCH_PLACEHOLDER)
        fireEvent.change(input, { target: { value: 'Matching' } })
        fireEvent.blur(input)

        expect(screen.queryByPlaceholderText(SEARCH_PLACEHOLDER)).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))

        expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull()
        expect(screen.queryByPlaceholderText(SEARCH_PLACEHOLDER)).toBeNull()
        expect(screen.getByRole('button', { name: SEARCH_LABEL })).toHaveFocus()
        // The filter no longer narrows the (collapsed again) project group.
        expect(within(screen.getByTitle('/work/hapi')).getByText('2')).toBeInTheDocument()
    })

    it('keeps collapsed search chrome from sharing a shrink row with header actions (tiann/hapi#2039)', () => {
        renderWithProviders(
            <SessionList
                sessions={[makeSession({
                    id: 'session-1',
                    updatedAt: 100,
                    metadata: { path: '/work/hapi', name: 'Matching task', flavor: 'codex' },
                })]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                headerActions={<button type="button">Settings</button>}
                api={null}
            />
        )

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const input = screen.getByPlaceholderText(SEARCH_PLACEHOLDER)
        fireEvent.change(input, { target: { value: 'Matching' } })
        fireEvent.blur(input)

        const searchGroup = screen.getByTestId('session-list-search')
        const headerRow = screen.getByTestId('session-list-header-row')
        const actions = screen.getByTestId('session-list-header-actions')
        const clearButton = screen.getByRole('button', { name: 'Clear search' })

        expect(searchGroup).toHaveAttribute('data-expanded', 'false')
        // Active query yields (min-w-0) so More stays on-screen; idle search keeps shrink-0.
        expect(searchGroup).toHaveClass('min-w-0')
        expect(searchGroup.className.split(/\s+/)).not.toContain('shrink-0')
        expect(headerRow).toContainElement(searchGroup)
        expect(headerRow).toContainElement(actions)
        expect(actions).not.toContainElement(clearButton)
        expect(searchGroup).toContainElement(clearButton)
        // Actions stay on the same row; with a query chip, primaries fold into More
        // so [chip][⋯] fits ~320px instead of pushing Settings offscreen.
        expect(searchGroup.nextElementSibling).toBe(actions)
        // Actions stay flex-1 so the budget is the row leftover, not the icon cluster.
        expect(actions).toHaveClass('flex-1', 'min-w-0', 'flex-nowrap')
        expect(actions.className.split(/\s+/)).not.toContain('shrink-0')
        expect(actions.className.split(/\s+/)).not.toContain('flex-wrap')
        expect(headerRow).toHaveClass('flex-nowrap', '@container')
        expect(headerRow.className.split(/\s+/)).not.toContain('flex-wrap')
        // Unmeasured query: keep the daily lens on the row. Do not collapse
        // to [chip][⋯] and waste the right half of a Quest sidebar.

        expect(within(actions).getByTestId('session-toolbar-slot-view')).toBeInTheDocument()
        expect(within(actions).getByRole('button', { name: 'Sort and filter' })).toBeInTheDocument()

        expect(within(actions).getByRole('button', { name: 'Settings' })).toBeInTheDocument()
        expect(screen.queryByTestId('session-list-header-overflow')).toBeNull()
    })

    it('reobserves the actions box after search expands and collapses (tiann/hapi#2040)', () => {
        const observed: Element[] = []
        class FakeResizeObserver {
            observe = (target: Element) => { observed.push(target) }
            unobserve = vi.fn()
            disconnect = vi.fn()
        }
        vi.stubGlobal('ResizeObserver', FakeResizeObserver)

        renderWithProviders(
            <SessionList
                sessions={[makeSession({
                    id: 'session-1',
                    updatedAt: 100,
                    metadata: { path: '/work/hapi', name: 'Matching task', flavor: 'codex' },
                })]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        const first = screen.getByTestId('session-list-header-actions')
        expect(observed).toContain(first)
        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        expect(screen.queryByTestId('session-list-header-actions')).toBeNull()
        fireEvent.blur(screen.getByPlaceholderText(SEARCH_PLACEHOLDER))
        const second = screen.getByTestId('session-list-header-actions')
        expect(second).not.toBe(first)
        expect(observed).toContain(second)
        vi.unstubAllGlobals()
    })

    function stubHeaderWidth(width: number | { row: number; actions: number }) {
        const widths = typeof width === 'number'
            ? { row: width, actions: width }
            : width
        class FakeResizeObserver {
            callback: ResizeObserverCallback
            constructor(cb: ResizeObserverCallback) {
                this.callback = cb
            }
            observe = (target: Element) => {
                const isRow = (target as HTMLElement).dataset?.testid === 'session-list-header-row'
                const reported = isRow ? widths.row : widths.actions
                this.callback(
                    [{ target, contentRect: { width: reported } as DOMRectReadOnly } as ResizeObserverEntry],
                    this as unknown as ResizeObserver
                )
            }
            unobserve = vi.fn()
            disconnect = vi.fn()
        }
        vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    }

    it('folds primary actions into More on a narrow empty-query header (tiann/hapi#2040)', () => {
        localStorage.setItem('hapi-font-scale', '1.3')
        stubHeaderWidth(320)

        const now = Date.now()
        renderWithProviders(
            <SessionList
                sessions={[
                    makeSession({
                        id: 'session-a',
                        updatedAt: now,
                        metadata: {
                            path: '/work/hapi',
                            name: 'Machine A task',
                            flavor: 'codex',
                            machineId: 'machine-a',
                        },
                    }),
                    makeSession({
                        id: 'session-b',
                        updatedAt: now - 1000,
                        metadata: {
                            path: '/work/other',
                            name: 'Machine B task',
                            flavor: 'codex',
                            machineId: 'machine-b',
                        },
                    }),
                ]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader
                headerActions={<button type="button">Settings</button>}
                api={null}
                machineLabelsById={{ 'machine-a': 'Mint', 'machine-b': 'Teemo' }}
            />
        )

        // Empty query + 320px still fits the daily controls. Do not collapse
        // the row to [search][⋯]. Machine choices live in the unified view menu.
        const actions = screen.getByTestId('session-list-header-actions')

        expect(within(actions).getByRole('button', { name: 'Sort and filter' })).toBeInTheDocument()

        expect(within(actions).getByRole('button', { name: 'New Session' })).toBeInTheDocument()
        expect(within(actions).getByRole('button', { name: 'Settings' })).toBeInTheDocument()
        expect(screen.queryByTestId('session-list-header-overflow')).toBeNull()

        vi.unstubAllGlobals()
        localStorage.removeItem('hapi-font-scale')
    })

    it('lets a long query chip yield so More stays on-screen at 320px / 130% (tiann/hapi#2040)', () => {
        localStorage.setItem('hapi-font-scale', '1.3')
        // Phone row 320px; actions leftover crushed to ~80px (the bug geometry).
        // Search must cap itself so machine menu + More still fit in that row.
        stubHeaderWidth({ row: 320, actions: 80 })
        const machineMenuPx = 0
        const morePx = 47
        const originalOffset = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')
        Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
            configurable: true,
            get() {
                if ((this as HTMLElement).dataset?.testid === 'session-list-header-machine-menu') {
                    return machineMenuPx
                }
                if ((this as HTMLElement).dataset?.measureId === '__more') {
                    return morePx
                }
                return originalOffset?.get?.call(this) ?? 0
            },
        })

        const now = Date.now()
        renderWithProviders(
            <SessionList
                sessions={[
                    makeSession({
                        id: 'session-a',
                        updatedAt: now,
                        metadata: {
                            path: '/work/hapi',
                            name: 'Machine A task',
                            flavor: 'codex',
                            machineId: 'machine-a',
                        },
                    }),
                    makeSession({
                        id: 'session-b',
                        updatedAt: now - 1000,
                        metadata: {
                            path: '/work/other',
                            name: 'Machine B task',
                            flavor: 'codex',
                            machineId: 'machine-b',
                        },
                    }),
                ]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader
                headerActions={<button type="button">Settings</button>}
                api={null}
                machineLabelsById={{ 'machine-a': 'Mint', 'machine-b': 'Teemo' }}
            />
        )

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const input = screen.getByPlaceholderText(SEARCH_PLACEHOLDER)
        fireEvent.change(input, {
            target: { value: 'a very long session search query that fills the chip' },
        })
        fireEvent.blur(input)

        const searchGroup = screen.getByTestId('session-list-search')
        const actions = screen.getByTestId('session-list-header-actions')
        // Chip text may shrink; More (+ machine menu) must not be crushed offscreen.
        expect(searchGroup).toHaveClass('min-w-0')
        expect(actions).toHaveClass('flex-1', 'min-w-0')
        // row 320 - pad 16 - gap - machine - gap - More ≈ 201 at 130% metrics.
        const maxWidth = Number.parseFloat(searchGroup.style.maxWidth)
        expect(maxWidth).toBeGreaterThan(0)
        expect(maxWidth).toBeLessThanOrEqual(320 - machineMenuPx - morePx)
        expect(screen.getByTestId('session-list-header-overflow')).toBeInTheDocument()
        expect(within(actions).getByRole('button', { name: /more/i })).toBeInTheDocument()

        if (originalOffset) {
            Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffset)
        }
        vi.unstubAllGlobals()
        localStorage.removeItem('hapi-font-scale')
    })

    it('keeps primary actions inline on a Quest-width empty-query header (tiann/hapi#2040)', () => {
        // ~400px empty query must NOT collapse to [search][⋯] — that was the
        // 32rem-for-everything regression on Quest dogfood.
        stubHeaderWidth(400)

        renderWithProviders(
            <SessionList
                sessions={[makeSession({
                    id: 'session-1',
                    updatedAt: Date.now(),
                    metadata: { path: '/work/hapi', name: 'Quest width', flavor: 'codex' },
                })]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader
                headerActions={<button type="button">Settings</button>}
                api={null}
            />
        )

        const actions = screen.getByTestId('session-list-header-actions')
        expect(actions).toHaveClass('flex-1')

        expect(within(actions).getByTestId('session-toolbar-slot-view')).toBeInTheDocument()
        expect(within(actions).getByRole('button', { name: 'Sort and filter' })).toBeInTheDocument()

        expect(within(actions).getByRole('button', { name: 'New Session' })).toBeInTheDocument()
        expect(within(actions).getByRole('button', { name: 'Settings' })).toBeInTheDocument()
        // Nothing shed — no More, and no ml-auto hole between + and ⋯.
        expect(screen.queryByTestId('session-list-header-overflow')).toBeNull()

        vi.unstubAllGlobals()
    })

    it('keeps primary actions inline with a query chip when the header is wide (tiann/hapi#2040)', () => {
        const observe = vi.fn()
        const disconnect = vi.fn()
        class FakeResizeObserver {
            callback: ResizeObserverCallback
            constructor(cb: ResizeObserverCallback) {
                this.callback = cb
            }
            observe = (target: Element) => {
                observe(target)
                this.callback(
                    [{ target, contentRect: { width: 640 } as DOMRectReadOnly } as ResizeObserverEntry],
                    this as unknown as ResizeObserver
                )
            }
            unobserve = vi.fn()
            disconnect = disconnect
        }
        vi.stubGlobal('ResizeObserver', FakeResizeObserver)

        renderWithProviders(
            <SessionList
                sessions={[makeSession({
                    id: 'session-1',
                    updatedAt: 100,
                    metadata: { path: '/work/hapi', name: 'Wide header', flavor: 'codex' },
                })]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader
                headerActions={<button type="button">Settings</button>}
                api={null}
            />
        )

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const input = screen.getByPlaceholderText(SEARCH_PLACEHOLDER)
        fireEvent.change(input, { target: { value: 'Wide' } })
        fireEvent.blur(input)

        // Wide header + query: New stays inline (not folded into More-only).
        expect(screen.getByRole('button', { name: 'New Session' })).toBeInTheDocument()

        expect(within(screen.getByTestId('session-list-header-actions')).getByTestId('session-toolbar-slot-view')).toBeInTheDocument()
        expect(within(screen.getByTestId('session-list-header-actions')).getByRole('button', { name: 'Sort and filter' })).toBeInTheDocument()


        vi.unstubAllGlobals()
    })

    it('keeps secondary headerActions inline via container query when search is idle (tiann/hapi#2039)', () => {
        renderWithProviders(
            <SessionList
                sessions={[makeSession({
                    id: 'session-1',
                    updatedAt: 100,
                    metadata: { path: '/work/hapi', name: 'Idle search', flavor: 'codex' },
                })]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                headerActions={<button type="button">Settings</button>}
                api={null}
            />
        )

        expect(screen.getByRole('button', { name: 'Settings' })).toBeInTheDocument()

        expect(screen.getByTestId('session-toolbar-slot-view')).toBeInTheDocument()
expect(screen.getByRole('button', { name: 'Sort and filter' })).toBeInTheDocument()

        expect(screen.queryByTestId('session-list-header-overflow')).toBeNull()
    })

    it('gives expanded search a 48px clear end-cap at the end of the field (tiann/hapi#2019)', () => {
        renderWithProviders(
            <SessionList
                sessions={[makeSession({
                    id: 'session-1',
                    updatedAt: 100,
                    metadata: { path: '/work/hapi', name: 'Task', flavor: 'codex' },
                })]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const input = screen.getByPlaceholderText(SEARCH_PLACEHOLDER)
        fireEvent.change(input, { target: { value: 'DJ' } })

        const clearButton = screen.getByRole('button', { name: 'Clear search' })
        expect(clearButton.className).toMatch(/session-list-search-clear-endcap/)
        expect(clearButton.className).toMatch(/min-h-\[48px\]/)
        expect(clearButton.className).toMatch(/min-w-\[48px\]/)


        expect(screen.queryByTestId('session-list-search-date-embedded')).toBeNull()
    })

    it('keeps the embedded calendar when expanded search enables date filtering', () => {
        renderWithProviders(
            <SessionListSearch
                value="DJ"
                onChange={vi.fn()}
                customStart=""
                customEnd=""
                sessionActivityDates={new Set()}
                onDateRangeChange={vi.fn()}
                expanded={true}
                onExpandedChange={vi.fn()}
            />
        )

        const dateButton = screen.getByTestId('session-list-search-date-embedded')
        expect(dateButton.className).toMatch(/min-h-\[48px\]/)
        expect(dateButton.className).toMatch(/min-w-\[48px\]/)
        const clearButton = screen.getByRole('button', { name: 'Clear search' })
        expect(clearButton.parentElement?.contains(dateButton)).toBe(true)


        const fieldChildren = Array.from(clearButton.parentElement?.children ?? [])
        const dateIndex = fieldChildren.findIndex((node) => node === dateButton.parentElement || node.contains(dateButton))
        const clearIndex = fieldChildren.indexOf(clearButton)
        expect(dateIndex).toBeGreaterThanOrEqual(0)
        expect(clearIndex).toBeGreaterThan(dateIndex)
    })

    it('stays expanded with focus on the input after clearing the query', () => {
        renderWithProviders(
            <SessionList
                sessions={[makeSession({
                    id: 'session-1',
                    updatedAt: 100,
                    metadata: { path: '/work/hapi', name: 'Task', flavor: 'codex' },
                })]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const input = screen.getByPlaceholderText(SEARCH_PLACEHOLDER)
        fireEvent.change(input, { target: { value: 'Task' } })

        // The clear button unmounts itself; focus must return to the input so a
        // later outside click still collapses the search via the wrapper blur.
        fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))

        expect(input).toHaveFocus()
        expect(input).toHaveValue('')
        expect(screen.getByPlaceholderText(SEARCH_PLACEHOLDER)).toBeInTheDocument()
    })

    it('keeps header actions visible when sessions become empty while search is expanded', () => {
        const renderList = (sessions: SessionSummary[]) => (
            <QueryClientProvider client={new QueryClient({
                defaultOptions: {
                    queries: { retry: false },
                    mutations: { retry: false },
                }
            })}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionList
                            sessions={sessions}
                            selectedSessionId={null}
                            onSelect={vi.fn()}
                            onNewSession={vi.fn()}
                            onRefresh={vi.fn()}
                            isLoading={false}
                            renderHeader={false}
                            headerActions={<button type="button">Refresh</button>}
                            api={null}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        const { rerender } = render(renderList([
            makeSession({
                id: 'session-1',
                updatedAt: 100,
                metadata: { path: '/work/hapi', name: 'Task', flavor: 'codex' },
            }),
        ]))

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull()

        rerender(renderList([]))

        expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: SEARCH_LABEL })).toBeNull()
    })
})
