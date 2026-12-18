import { cleanup, fireEvent, render } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionList } from './SessionList'

afterEach(() => {
    cleanup()
    localStorage.clear()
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
        model: null,
        effort: null,
        attachedJob: null,
        attachedJobUpdatedAt: 0,
        ...overrides,
    }
}

function renderList(sessions: SessionSummary[]) {
    return render(
        <QueryClientProvider
            client={new QueryClient({
                defaultOptions: {
                    queries: { retry: false },
                    mutations: { retry: false },
                },
            })}
        >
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
                        api={null}
                    />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

// Grouping and sectioning (Pinned / Blocked / Running / per-directory) decide
// WHERE a row renders, never WHETHER it does. A session dropped by any one
// of those passes — a symlink spelling that lands a leader in a section no
// other row shares, a leader that is itself filtered and must fall back to
// a bare container, a member nested three sections away from its own
// directory — must still produce exactly one row. This is a property, not
// a list of the causes found so far: the next divergence (`~` expansion,
// trailing separators, bind mounts, case folding) should fail this test
// the same way the symlink one would have.
//
// Every fold (project sections, the member-list toggle) is collapsed by
// default and CollapsiblePanel unmounts its children on close, so a row
// absent from the DOM is ambiguous between "folded" and "dropped" until
// every fold is opened. This walks every closed toggle to a fixed point —
// opening one row can reveal another (a leader's member-list toggle does
// not exist until the leader itself is in the DOM) — excluding the
// header's own toolbar controls, which are not session folds.
function expandEveryFold(root: HTMLElement) {
    const header = root.querySelector('[data-testid="session-list-header-row"]')
    for (let guard = 0; guard < 50; guard++) {
        const closed = Array.from(root.querySelectorAll(
            '[role="button"][aria-expanded="false"], button[aria-expanded="false"]'
        )).filter((el) => !header?.contains(el))
        if (closed.length === 0) return
        closed.forEach((el) => fireEvent.click(el))
    }
    throw new Error('expandEveryFold did not reach a fixed point — a toggle re-closes itself on click')
}

// Array, not a Set — a session floated into two sections at once (e.g. a
// double-render in both Blocked and its project folder) would collapse to
// one entry in a Set and the property would pass despite the duplicate.
// Sorting then comparing arrays catches both a missing id and a repeated one.
function renderedSessionIds(): string[] {
    return Array.from(document.querySelectorAll('[data-session-row-id]'))
        .map((el) => el.getAttribute('data-session-row-id'))
        .filter((id): id is string => id !== null)
        .sort()
}

describe('SessionList row reachability', () => {
    it('renders exactly one row for every session, across every section and nesting level', () => {
        const sessions: SessionSummary[] = [
            makeSession({
                id: 'pinned',
                globalPinned: true,
                metadata: { path: '/work/pinned-proj', name: 'Pinned work', flavor: 'claude' },
            }),
            makeSession({
                id: 'blocked',
                active: true,
                pendingRequestsCount: 1,
                pendingRequestKinds: ['permission'],
                metadata: { path: '/work/blocked-proj', name: 'Blocked work', flavor: 'claude' },
            }),
            makeSession({
                id: 'running',
                active: true,
                metadata: { path: '/work/running-proj', name: 'Running work', flavor: 'claude' },
            }),
            makeSession({
                id: 'idle-a',
                metadata: { path: '/work/idle-proj-a', name: 'Idle A', flavor: 'claude' },
            }),
            makeSession({
                id: 'idle-b',
                metadata: { path: '/work/idle-proj-b', name: 'Idle B', flavor: 'claude' },
            }),
            makeSession({
                id: 'group-leader',
                metadata: { path: '/work/group-proj', name: 'Group leader', flavor: 'claude' },
            }),
            // Nested under 'group-leader' and never expanded by this test —
            // still has to produce a row, just a collapsed one.
            makeSession({
                id: 'group-member',
                metadata: {
                    path: '/work/group-proj',
                    name: 'Group member',
                    flavor: 'claude',
                    groupLeaderId: 'group-leader',
                },
            }),
        ]

        const { container } = renderList(sessions)
        expandEveryFold(container)

        const rendered = renderedSessionIds()
        const expected = sessions.map((s) => s.id).sort()
        expect(rendered).toEqual(expected)
    })
})
