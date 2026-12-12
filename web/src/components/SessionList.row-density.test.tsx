import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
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
        updatedAt: Date.now(),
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
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
    })
    return render(
        <QueryClientProvider client={queryClient}>
            <ToastProvider>
                <I18nProvider>{children}</I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

const prRef = {
    kind: 'github_pr' as const,
    repo: 'tiann/hapi',
    number: 1163,
    url: 'https://github.com/tiann/hapi/pull/1163',
    role: 'primary' as const,
    source: 'user' as const,
    linkedAt: 1
}

describe('SessionList row density', () => {
    it('keeps the PR chip a sibling of the row button, on the metadata line', async () => {
        const onSelect = vi.fn()
        renderWithProviders(
            <SessionList
                sessions={[makeSession({
                    id: 'pr-density',
                    metadata: {
                        path: '/tmp/density',
                        name: 'Pull request session with a long title',
                        flavor: 'codex',
                        externalRefs: [prRef]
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
        )

        fireEvent.click(screen.getByTitle('/tmp/density'))
        const chip = await screen.findByTestId('session-pr-chip')
        const wrap = screen.getByTestId('session-pr-chip-wrap')
        expect(wrap.className).toContain('session-row-refs')
        expect(wrap.style.paddingRight).toBe('')
        expect(chip.closest('button')).toBeNull()
        expect(chip.closest('.session-list-row')).toHaveAttribute('data-ref-chips', 'pr')
        fireEvent.click(chip)
        expect(onSelect).not.toHaveBeenCalled()
    })

    it('does not pad the metadata PR chip for title-line archive actions', async () => {
        renderWithProviders(
            <SessionList
                sessions={[makeSession({
                    id: 'active-pr',
                    active: true,
                    pinned: true,
                    metadata: {
                        path: '/tmp/density',
                        name: 'Active pinned pull request session',
                        flavor: 'codex',
                        externalRefs: [prRef]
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
        )

        const wrap = await screen.findByTestId('session-pr-chip-wrap')
        const row = wrap.closest('.session-list-row')
        expect(row).toHaveAttribute('data-quick-action-count', '2')
        expect(wrap.style.paddingRight).toBe('')
        expect(wrap.style.paddingRight).not.toContain('session-row-action-span')
    })

    it('keeps the group summary under the leader and the member indent', async () => {
        renderWithProviders(
            <SessionList
                sessions={[
                    makeSession({
                        id: 'leader',
                        active: true,
                        updatedAt: 300,
                        metadata: {
                            path: '/work/proj',
                            name: 'Release leader',
                            flavor: 'claude',
                            externalRefs: [prRef]
                        },
                    }),
                    makeSession({
                        id: 'member-a',
                        active: true,
                        updatedAt: 200,
                        metadata: { path: '/work/proj', name: 'Fix login', flavor: 'claude', groupLeaderId: 'leader' },
                    }),
                    makeSession({
                        id: 'member-b',
                        active: true,
                        updatedAt: 100,
                        metadata: { path: '/work/other', name: 'Update docs', flavor: 'claude', groupLeaderId: 'leader' },
                    }),
                ]}
                selectedSessionId={null}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                renderHeader={false}
                api={null}
            />
        )

        const summary = await screen.findByTestId('session-group-summary')
        const leaderRow = summary.closest('.session-list-row')
        expect(leaderRow).not.toBeNull()
        const chip = await screen.findByTestId('session-pr-chip')
        expect(leaderRow?.contains(chip)).toBe(true)
        expect(chip.closest('[data-testid="session-group-summary"]')).toBeNull()
        expect(summary.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()

        fireEvent.click(screen.getByRole('button', { name: /2 members/ }))
        const members = screen.getByTestId('session-group-members')
        expect(members.className).toContain('pl-[2.125rem]')
        const memberMeta = members.querySelector('.session-row-meta')
        expect(memberMeta).toHaveAttribute('data-parent-affordance-rem', '1.75')
    })
})
