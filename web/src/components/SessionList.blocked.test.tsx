import { act, cleanup, createEvent, fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { BLOCKED_NOTIFY_STALE_MS } from '@hapi/protocol'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionList } from './SessionList'

afterEach(() => {
    cleanup()
    localStorage.removeItem('hapi-session-preview-limit')
    localStorage.removeItem('hapi-pin-in-progress-sessions')
    localStorage.removeItem('hapi-session-list-status')
    localStorage.removeItem('hapi-session-list-unread-only')
    localStorage.removeItem('hapi-session-list-machine-filter')
    localStorage.removeItem('hapi-session-list-online-machines-only')
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
})

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
    return {
        active: false,
        thinking: false,
        activeAt: 0,
        updatedAt: Date.now(),
        metadata: { path: '/home/ubuntu', name: overrides.id, flavor: 'claude' },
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

function blocked(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
    return makeSession({
        id,
        lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
        ...overrides
    })
}

function pending(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
    return makeSession({
        id,
        active: true,
        pendingRequestsCount: 1,
        pendingRequestKinds: ['permission'],
        pendingRequests: [{ id: `${id}-r1`, kind: 'permission', tool: 'Bash', since: Date.now() }],
        ...overrides
    })
}

function renderList(sessions: SessionSummary[]) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
    })
    const wrap = (children: ReactNode) => (
        <QueryClientProvider client={queryClient}>
            <ToastProvider>
                <I18nProvider>{children}</I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
    return render(wrapList(sessions, wrap))
}

function renderListWithApi(sessions: SessionSummary[], api: unknown) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
    })
    return render(
        <QueryClientProvider client={queryClient}>
            <ToastProvider>
                <I18nProvider>
                    <SessionList
                        sessions={sessions}
                        selectedSessionId={null}
                        onSelect={vi.fn()}
                        onNewSession={vi.fn()}
                        onRefresh={vi.fn()}
                        isLoading={false}
                        api={api as never}
                    />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

let lastWrap: ((children: ReactNode) => ReactNode) | null = null

function wrapList(
    sessions: SessionSummary[],
    wrap?: (children: ReactNode) => ReactNode
): ReactNode {
    if (wrap) lastWrap = wrap
    const apply = wrap ?? lastWrap
    if (!apply) throw new Error('renderList must run first')
    return apply(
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
}

describe('SessionList blocked chrome (#1717)', () => {
    it('floats blocked sessions into their own section with a rail and a chip', () => {
        renderList([blocked('stuck-one'), makeSession({ id: 'fine-one' })])

        const section = screen.getByTestId('blocked-section')
        expect(section.querySelector('[role="button"]')?.getAttribute('title')).toBe('Blocked')
        expect(within(section).getAllByTestId('session-blocked-chip')).toHaveLength(1)

        const row = document.querySelector('[data-session-id="stuck-one"]')
        expect(row?.getAttribute('data-session-blocked')).toBe('active')
        expect(row?.className).toContain('border-[var(--app-badge-warning-text)]')
    })

    it('does not leave a blocked-but-connected session duplicated in the in-progress pin', () => {
        // The pre-#1717 failure mode: a blocked agent whose CLI is still
        // connected sat silently in the quiet pinned in-progress bucket. The
        // pin has to be on (`all` activity) or the duplication path is never
        // exercised.
        localStorage.setItem('hapi-pin-in-progress-sessions', 'all')
        renderList([
            blocked('stuck-one', { active: true }),
            makeSession({ id: 'busy-one', active: true, thinking: true })
        ])

        // The unblocked working session still populates In progress, proving
        // the section renders and the blocked row was excluded from it rather
        // than the whole section being absent.
        expect(screen.getByTitle('In progress')).toBeTruthy()
        expect(screen.getAllByTestId('session-blocked-chip')).toHaveLength(1)
        expect(document.querySelectorAll('[data-session-id="stuck-one"]')).toHaveLength(1)
        expect(document.querySelectorAll('[data-session-id="busy-one"]')).toHaveLength(1)
    })

    it('counts all blocked work in the header pill', () => {
        renderList([blocked('stuck-one'), blocked('stuck-two'), makeSession({ id: 'fine-one' })])

        const pill = screen.getByTestId('blocked-jump-pill')
        expect(within(pill).getByText('2')).toBeTruthy()
    })

    it('narrows to blocked work through the combined filter menu (#1996)', () => {
        renderList([blocked('stuck-one'), blocked('stuck-two'), makeSession({ id: 'fine-one' })])

        // 'fine-one' is an inactive, unpinned session, so its directory group
        // starts collapsed — expand it to see the row before narrowing.
        fireEvent.click(screen.getByTitle('/home/ubuntu'))
        expect(screen.getByText('fine-one')).toBeTruthy()

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        const checkbox = screen.getByRole('menuitemcheckbox', { name: 'Blocked only' })
        expect(checkbox.getAttribute('aria-checked')).toBe('false')
        fireEvent.click(checkbox)

        expect(screen.queryByText('fine-one')).toBeNull()
        expect(screen.getAllByTestId('session-blocked-chip')).toHaveLength(2)
    })

    it('expands a collapsed Blocked section when Blocked only is turned on (#1996)', () => {
        renderList([blocked('stuck-one')])

        const header = screen.getByTitle('Blocked')
        expect(header.getAttribute('aria-expanded')).toBe('true')
        fireEvent.click(header)
        expect(header.getAttribute('aria-expanded')).toBe('false')

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))

        expect(screen.getByTitle('Blocked').getAttribute('aria-expanded')).toBe('true')
    })

    it('collapses Blocked immediately while Blocked only is on, then restores the previous fold (#1996)', () => {
        renderList([blocked('stuck-one'), makeSession({ id: 'fine-one' })])

        const header = () => screen.getByTitle('Blocked')
        expect(header().getAttribute('aria-expanded')).toBe('true')

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')

        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')
    })

    it('restores a Blocked section that was collapsed before Blocked only (#1996)', () => {
        renderList([blocked('stuck-one')])

        const header = () => screen.getByTitle('Blocked')
        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')

        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(header().getAttribute('aria-expanded')).toBe('false')
    })

    it('reopens Blocked when Blocked only is enabled after another filter collapsed it (#1996)', () => {
        renderList([
            blocked('stuck-working', { active: true, backgroundTaskCount: 1 }),
            makeSession({ id: 'busy-one', active: true, thinking: true })
        ])

        const header = () => screen.getByTitle('Blocked')
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Working only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')

        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')
        expect(document.querySelector('[data-session-id="stuck-working"]')).toBeTruthy()
    })

    it('reopens Pinned when Blocked only is enabled after another filter collapsed it (#1996)', () => {
        renderList([
            blocked('stuck-pin', { active: true, backgroundTaskCount: 1, globalPinned: true }),
            makeSession({ id: 'busy-pin', active: true, thinking: true, globalPinned: true })
        ])

        const header = () => screen.getByTitle('Pinned sessions')
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Working only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')

        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')
        expect(document.querySelector('[data-session-id="stuck-pin"]')).toBeTruthy()
    })

    it('reopens Pinned when a search starts after Unread only collapsed it (#1996)', () => {
        const readState = (readRevision: number) => ({ readRevision, manualUnread: false, version: 0 })
        renderList([
            makeSession({
                id: 'pinned-unread',
                globalPinned: true,
                updatedAt: 500,
                contentRevision: 1,
                readState: readState(0),
                metadata: { path: '/home/ubuntu', name: 'Pinned unread session', flavor: 'claude' }
            }),
            makeSession({
                id: 'pinned-seen',
                globalPinned: true,
                updatedAt: 500,
                contentRevision: 1,
                readState: readState(1),
                metadata: { path: '/home/ubuntu', name: 'Pinned seen session', flavor: 'claude' }
            })
        ])

        const header = () => screen.getByTitle('Pinned sessions')
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Unread only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')

        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: 'Pinned unread session' } })
        expect(header().getAttribute('aria-expanded')).toBe('true')
        expect(document.querySelector('[data-session-id="pinned-unread"]')).toBeTruthy()
    })

    it.each([false, true])('handles Pinned when starting and clearing search within a date range (new match=%s)', (newMatch) => {
        vi.useFakeTimers()
        try {
            vi.setSystemTime(new Date(2026, 5, 15))
            renderList([
                makeSession({
                    id: 'pinned-date',
                    globalPinned: true,
                    updatedAt: new Date(2026, 5, 10).getTime(),
                    metadata: { path: '/home/ubuntu', name: 'Pinned date session', flavor: 'claude' }
                }),
                makeSession({
                    id: 'second-pin',
                    globalPinned: true,
                    updatedAt: new Date(2026, 5, newMatch ? 12 : 25).getTime(),
                    metadata: { path: '/home/ubuntu', name: 'Another task', flavor: 'unknown' }
                })
            ])

            const header = () => screen.getByTitle('Pinned sessions')
            fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
            fireEvent.click(screen.getByRole('menuitem', { name: 'Updated date' }))
            const dialog = screen.getByRole('dialog', { name: 'Filter sessions by update date' })
            const dayButtons = within(dialog).getAllByRole('button').filter(b => /^\d+$/.test(b.textContent?.trim() || ''))
            // June 2026: day 1 .. day 20 brackets the session's day-10 update.
            fireEvent.click(dayButtons[0])
            fireEvent.click(dayButtons[19])
            expect(screen.queryByRole('dialog', { name: 'Filter sessions by update date' })).toBeNull()
            expect(header().getAttribute('aria-expanded')).toBe('true')

            fireEvent.click(header())
            expect(header().getAttribute('aria-expanded')).toBe('false')

            // The date range alone already makes isSearchFiltering true, so a
            // text query starting on top of it must not be a no-op fold reset.
            fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
            fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: 'Pinned date session' } })
            expect(header().getAttribute('aria-expanded')).toBe('true')
            expect(document.querySelector('[data-session-id="pinned-date"]')).toBeTruthy()

            fireEvent.click(header())
            fireEvent.transitionEnd(header().nextElementSibling!)
            expect(header()).toHaveAttribute('aria-expanded', 'false')
            fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: '' } })
            expect(header()).toHaveAttribute('aria-expanded', String(newMatch))
            if (newMatch) expect(document.querySelector('[data-session-id="second-pin"]')).toBeTruthy()
        } finally {
            vi.useRealTimers()
        }
    })

    it('reopens Pinned when switching to Exclude mode without editing the query (#1996)', () => {
        renderList([
            makeSession({ id: 'pinned-alpha', globalPinned: true, metadata: { path: '/home/ubuntu', name: 'Alpha', flavor: 'claude' } }),
            makeSession({ id: 'pinned-beta', globalPinned: true, metadata: { path: '/home/ubuntu', name: 'Beta', flavor: 'claude' } })
        ])

        const header = () => screen.getByTitle('Pinned sessions')
        fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: 'Alpha' } })
        expect(document.querySelector('[data-session-id="pinned-alpha"]')).toBeTruthy()
        expect(document.querySelector('[data-session-id="pinned-beta"]')).toBeNull()

        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        // The query text never changes — only match mode does — so the fold
        // reset must not depend solely on the query/date inputs either.
        fireEvent.click(screen.getByRole('button', { name: 'Search scope' }))
        fireEvent.click(screen.getByRole('button', { name: 'Exclude' }))

        expect(header().getAttribute('aria-expanded')).toBe('true')
        expect(document.querySelector('[data-session-id="pinned-beta"]')).toBeTruthy()
    })

    it('reopens Pinned when Blocked only is cleared while Working only stays on (#1996)', () => {
        renderList([
            blocked('stuck-pin', { active: true, backgroundTaskCount: 1, globalPinned: true }),
            makeSession({
                id: 'busy-pin',
                active: true,
                backgroundTaskCount: 1,
                globalPinned: true,
                metadata: { path: '/home/ubuntu', name: 'busy-pin', flavor: 'claude' }
            })
        ])

        const header = () => screen.getByTitle('Pinned sessions')
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Working only' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')
        expect(document.querySelector('[data-session-id="busy-pin"]')).toBeNull()

        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        // Clearing the narrower lens brings the unblocked working pin back.
        // Working only keeps the list filtered, so the temporary fold must
        // not keep that newly included row hidden.
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')
        expect(document.querySelector('[data-session-id="busy-pin"]')).toBeTruthy()
    })

    it('reopens Pinned when search is cleared while Blocked only stays on (#1996)', () => {
        renderList([
            blocked('pin-alpha', { globalPinned: true, metadata: { path: '/home/ubuntu', name: 'Alpha pin', flavor: 'claude' } }),
            blocked('pin-beta', { globalPinned: true, metadata: { path: '/home/ubuntu', name: 'Beta pin', flavor: 'claude' } })
        ])

        const header = () => screen.getByTitle('Pinned sessions')
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        fireEvent.keyDown(screen.getByRole('menu', { name: 'Sort and filter' }), { key: 'Escape' })

        fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: 'Alpha pin' } })
        expect(document.querySelector('[data-session-id="pin-alpha"]')).toBeTruthy()
        expect(document.querySelector('[data-session-id="pin-beta"]')).toBeNull()

        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        // Clearing the last search constraint widens the match set again while
        // Blocked only keeps the list filtered, so the fold from the narrower
        // results must not keep the newly matching pin hidden.
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: '' } })
        expect(header().getAttribute('aria-expanded')).toBe('true')
        expect(document.querySelector('[data-session-id="pin-beta"]')).toBeTruthy()
    })

    it('reopens Pinned when Unread only is cleared while Working only stays on (#1996)', () => {
        const readState = (readRevision: number) => ({ readRevision, manualUnread: false, version: 0 })
        renderList([
            makeSession({
                id: 'unread-pin',
                active: true,
                backgroundTaskCount: 1,
                globalPinned: true,
                updatedAt: 500,
                contentRevision: 1,
                readState: readState(0),
                metadata: { path: '/home/ubuntu', name: 'Unread working pin', flavor: 'claude' }
            }),
            makeSession({
                id: 'seen-pin',
                active: true,
                backgroundTaskCount: 1,
                globalPinned: true,
                updatedAt: 500,
                contentRevision: 1,
                readState: readState(1),
                metadata: { path: '/home/ubuntu', name: 'Seen working pin', flavor: 'claude' }
            })
        ])

        const header = () => screen.getByTitle('Pinned sessions')
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Working only' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Unread only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')
        expect(document.querySelector('[data-session-id="unread-pin"]')).toBeTruthy()
        expect(document.querySelector('[data-session-id="seen-pin"]')).toBeNull()

        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        // Clearing the narrower lens brings the read working pin back.
        // Working only keeps the list filtered, so the temporary fold must
        // not keep that newly included row hidden.
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Unread only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')
        expect(document.querySelector('[data-session-id="seen-pin"]')).toBeTruthy()
    })

    it('collapses Pinned immediately while Blocked only is on, then restores the previous fold (#1996)', () => {
        renderList([
            blocked('stuck-pin', { globalPinned: true }),
            makeSession({ id: 'fine-pin', globalPinned: true }),
            makeSession({ id: 'fine-one' })
        ])

        const header = () => screen.getByTitle('Pinned sessions')
        expect(header().getAttribute('aria-expanded')).toBe('true')

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')

        fireEvent.click(header())
        expect(header().getAttribute('aria-expanded')).toBe('false')

        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        expect(header().getAttribute('aria-expanded')).toBe('true')
    })

    it('counts a session awaiting a permission prompt as blocked', () => {
        // Operator's rule: pending means the agent cannot proceed without them,
        // so it shares the count, the section and the row treatment.
        renderList([pending('awaiting-one'), makeSession({ id: 'fine-one' })])

        const section = screen.getByTestId('blocked-section')
        expect(within(section).getByText('Permission')).toBeTruthy()
        expect(within(screen.getByTestId('blocked-jump-pill')).getByText('1')).toBeTruthy()
        expect(document.querySelector('[data-session-id="awaiting-one"]')?.getAttribute('data-session-blocked'))
            .toBe('active')
    })

    it('counts self-reported and prompt-parked agents in one number', () => {
        renderList([blocked('stuck-one'), pending('awaiting-one'), makeSession({ id: 'fine-one' })])

        expect(within(screen.getByTestId('blocked-jump-pill')).getByText('2')).toBeTruthy()
        expect(screen.getAllByTestId('session-blocked-chip')).toHaveLength(2)
    })

    it('does not strand a pending session in both Blocked and the pending bucket', () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'true')
        renderList([pending('awaiting-one')])

        expect(document.querySelectorAll('[data-session-id="awaiting-one"]')).toHaveLength(1)
    })

    it('drops the blocked flag once the prompt is answered', () => {
        const { rerender } = renderList([pending('awaiting-one')])
        expect(screen.getByTestId('blocked-section')).toBeTruthy()

        // No hub round-trip: pending is live state, so clearing the request
        // clears the chrome on the next render.
        rerender(wrapList([makeSession({ id: 'awaiting-one', active: true })]))

        expect(screen.queryByTestId('blocked-section')).toBeNull()
        expect(screen.queryByTestId('blocked-jump-pill')).toBeNull()
    })

    it('offers Mark unblocked only on blocked rows, and demands a reason', async () => {
        renderList([blocked('stuck-one')])

        const row = document.querySelector('[data-session-id="stuck-one"]') as HTMLElement
        fireEvent.contextMenu(row)

        const item = await screen.findByTestId('session-action-mark-unblocked')
        fireEvent.click(item)

        const dialog = await screen.findByTestId('unblock-reason-dialog')
        expect(dialog).toBeTruthy()

        // Empty reason must be refused — a silent dismissal is the whole thing
        // this dialog exists to prevent.
        fireEvent.click(screen.getByTestId('unblock-confirm'))
        expect(await screen.findByRole('alert')).toBeTruthy()
        expect(screen.getByTestId('unblock-reason-dialog')).toBeTruthy()
    })

    it('keeps an open dismissal draft when the row leaves the Blocked section', async () => {
        // A reply from another client clears the blocker, so the next session
        // update moves the row out of Blocked. The row used to own the dialog,
        // so React unmounted it and discarded the reason the operator was
        // part-way through typing. The dialog lives in SessionList now, which
        // outlives any row movement.
        const { rerender } = renderList([blocked('stuck-one'), makeSession({ id: 'fine-one' })])

        const row = document.querySelector('[data-session-id="stuck-one"]') as HTMLElement
        fireEvent.contextMenu(row)
        fireEvent.click(await screen.findByTestId('session-action-mark-unblocked'))
        fireEvent.change(screen.getByRole('textbox'), {
            target: { value: 'half-typed rationale' }
        })

        // The blocker clears underneath the operator.
        rerender(wrapList([makeSession({ id: 'stuck-one' }), makeSession({ id: 'fine-one' })]))

        expect(screen.queryByTestId('blocked-section')).toBeNull()
        expect(screen.getByTestId('unblock-reason-dialog')).toBeTruthy()
        expect((screen.getByRole('textbox') as HTMLTextAreaElement).value)
            .toBe('half-typed rationale')
    })

    it('returns focus to the row when the dismissal dialog closes', async () => {
        // The selector looked for a button INSIDE the element carrying
        // `data-session-id` — but that element is the row button itself, so it
        // matched nothing and focus fell to the document body.
        renderList([blocked('stuck-one'), makeSession({ id: 'fine-one' })])

        const row = document.querySelector('[data-session-id="stuck-one"]') as HTMLElement
        fireEvent.contextMenu(row)
        fireEvent.click(await screen.findByTestId('session-action-mark-unblocked'))
        expect(screen.getByTestId('unblock-reason-dialog')).toBeTruthy()

        fireEvent.keyDown(screen.getByTestId('unblock-reason-dialog'), { key: 'Escape' })

        expect(screen.queryByTestId('unblock-reason-dialog')).toBeNull()
        expect(document.activeElement).toBe(row)
    })

    it('still has somewhere to put focus when the last blocker is dismissed', async () => {
        // The jump pill was the fallback, but dismissing the LAST blocker
        // unmounts it — so with the row gone too, focus had nowhere to go but
        // the document body. The header row is always mounted.
        const { rerender } = renderList([blocked('stuck-one')])

        const row = document.querySelector('[data-session-id="stuck-one"]') as HTMLElement
        fireEvent.contextMenu(row)
        fireEvent.click(await screen.findByTestId('session-action-mark-unblocked'))

        // The blocker clears and the row drops out of the list entirely.
        rerender(wrapList([]))
        fireEvent.keyDown(screen.getByTestId('unblock-reason-dialog'), { key: 'Escape' })

        expect(screen.queryByTestId('blocked-jump-pill')).toBeNull()
        expect(document.activeElement).not.toBe(document.body)
        expect(document.activeElement).toBe(screen.getByTestId('session-list-header-row'))
    })

    it('goes muted when the blocker crosses the stale deadline with no prop change', async () => {
        // Age is computed at render, and a memoized row on an open list has no
        // update scheduled when its blocker passes 24h — so an abandoned row
        // kept its loud styling until something unrelated re-rendered it. The
        // row schedules its own render at the deadline now. Session props are
        // deliberately untouched throughout: only the clock moves.
        vi.useFakeTimers()
        try {
            const at = Date.now()
            renderList([blocked('stuck-one', { lastNotify: { status: 'blocked', at, note: 'needs a key' } })])

            const row = () => document.querySelector('[data-session-id="stuck-one"]')
            expect(row()?.getAttribute('data-session-blocked')).toBe('active')

            await act(async () => {
                vi.advanceTimersByTime(BLOCKED_NOTIFY_STALE_MS + 1_000)
            })

            expect(row()?.getAttribute('data-session-blocked')).toBe('stale')
        } finally {
            vi.useRealTimers()
        }
    })

    it('does not let a late dismissal success close the dialog opened after it', async () => {
        // Submit on a slow connection, dismiss with Escape, open Mark
        // unblocked on another row. The first request's handler still held the
        // shared close callback after its host unmounted, so when it finally
        // resolved it cleared the NEW target and discarded a second
        // half-written reason.
        // A controllable api, so the first dismissal can actually be held in
        // flight. With `api: null` the mutation rejects immediately and the
        // scenario never occurs — a first attempt at this test passed with the
        // bug present for exactly that reason.
        let releaseFirst: (() => void) | undefined
        let calls = 0
        const api = {
            acknowledgeSessionBlocked: () => {
                calls += 1
                return calls === 1
                    ? new Promise<void>((resolve) => { releaseFirst = resolve })
                    : Promise.resolve()
            }
        }
        renderListWithApi([blocked('stuck-one'), blocked('stuck-two')], api)

        const openFor = async (id: string) => {
            const row = document.querySelector(`[data-session-id="${id}"]`) as HTMLElement
            fireEvent.contextMenu(row)
            fireEvent.click(await screen.findByTestId('session-action-mark-unblocked'))
        }

        await openFor('stuck-one')
        // The shortcut handler lives on the TEXTAREA, not the dialog box — an
        // earlier attempt fired on the dialog, so no submit happened at all
        // and the test passed with the bug present.
        const firstBox = screen.getByRole('textbox')
        fireEvent.change(firstBox, { target: { value: 'first reason' } })
        await act(async () => {
            fireEvent.keyDown(firstBox, { key: 'Enter', ctrlKey: true })
            await new Promise((resolve) => setTimeout(resolve, 0))
        })
        // The request is genuinely in flight; without this the rest of the
        // test proves nothing.
        expect(calls).toBe(1)

        // Operator gives up waiting and dismisses, then starts another.
        fireEvent.keyDown(screen.getByTestId('unblock-reason-dialog'), { key: 'Escape' })
        expect(screen.queryByTestId('unblock-reason-dialog')).toBeNull()

        await openFor('stuck-two')
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'second reason' } })

        // The first request lands now. It must not touch this dialog.
        await act(async () => {
            releaseFirst?.()
            await new Promise((resolve) => setTimeout(resolve, 0))
        })

        expect(screen.getByTestId('unblock-reason-dialog')).toBeTruthy()
        expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('second reason')
    })

    it('does not offer Mark unblocked on an unblocked row', async () => {
        renderList([makeSession({ id: 'fine-one' })])

        // Inactive, unpinned session: its directory group starts collapsed.
        fireEvent.click(screen.getByTitle('/home/ubuntu'))

        const row = document.querySelector('[data-session-id="fine-one"]') as HTMLElement
        fireEvent.contextMenu(row)

        expect(screen.queryByTestId('session-action-mark-unblocked')).toBeNull()
    })

    it('hides a row whose blocker the operator already acknowledged', () => {
        renderList([
            makeSession({
                id: 'acked-one',
                lastNotify: { status: 'blocked', at: Date.now() - 1000, note: 'old' },
                blockedAck: { at: Date.now(), reason: 'handled outside HAPI' }
            })
        ])

        expect(screen.queryByTestId('blocked-section')).toBeNull()
        expect(screen.queryByTestId('blocked-jump-pill')).toBeNull()
    })

    it('counts a disconnected blocked agent even with "active sessions only" on', () => {
        // The count is meant to be fleet-wide. A blocked agent whose CLI
        // dropped is precisely the one worth surfacing, and it is not active.
        localStorage.setItem('hapi-show-active-sessions-only', 'true')
        try {
            renderList([blocked('stuck-offline'), makeSession({ id: 'live-one', active: true })])
            expect(within(screen.getByTestId('blocked-jump-pill')).getByText('1')).toBeTruthy()
        } finally {
            localStorage.removeItem('hapi-show-active-sessions-only')
        }
    })

    it('renders no controls and no section when nothing is blocked', () => {
        renderList([makeSession({ id: 'fine-one' }), makeSession({ id: 'fine-two' })])

        expect(screen.queryByTestId('blocked-jump-pill')).toBeNull()
        expect(screen.queryByTestId('blocked-toolbar-controls')).toBeNull()
        expect(screen.queryByTestId('blocked-section')).toBeNull()
    })

    it('drops blocked chrome once the agent starts a new turn', () => {
        renderList([blocked('stuck-one', { active: true, thinking: true })])

        expect(screen.queryByTestId('blocked-section')).toBeNull()
        expect(screen.queryByTestId('blocked-jump-pill')).toBeNull()
    })

    it('keeps the blocked counter and lens reachable while the search is expanded', () => {
        // The actions row unmounts while the search field is expanded, and it
        // carries the blocked controls. An operator typing a query that hides
        // the blocked rows therefore lost both the off-screen cue and the jump
        // control until they left the field — and an arrival pulse could expire
        // unseen in the meantime. The lens toggle matters just as much: with
        // the lens on and the control gone, there was no way to turn it off.
        renderList([blocked('stuck-one'), makeSession({ id: 'fine-one' })])

        expect(screen.getByTestId('blocked-toolbar-controls')).toBeTruthy()
        expect(screen.queryByTestId('blocked-search-controls')).toBeNull()

        fireEvent.click(within(screen.getByTestId('session-list-search')).getAllByRole('button')[0]!)

        // The toolbar row is gone, as designed — but the controls are not.
        expect(screen.queryByTestId('blocked-toolbar-controls')).toBeNull()
        const compact = screen.getByTestId('blocked-search-controls')
        expect(within(compact).getByTestId('blocked-jump-pill')).toBeTruthy()
        expect(within(compact).getByTestId('blocked-lens-toggle')).toBeTruthy()
    })

    it('collapses the expanded search once focus leaves the blocked controls too', () => {
        // The controls are siblings of the search container, so once that
        // container stopped collapsing on focus moving INTO them, nothing
        // noticed focus leaving them again: tabbing search -> controls -> list
        // left the bar expanded and the normal toolbar hidden with focus
        // already gone from both.
        Element.prototype.scrollIntoView = vi.fn()
        renderList([blocked('stuck-one'), makeSession({ id: 'fine-one' })])

        fireEvent.click(within(screen.getByTestId('session-list-search')).getAllByRole('button')[0]!)
        const compact = screen.getByTestId('blocked-search-controls')
        const pill = within(compact).getByTestId('blocked-jump-pill')

        // Focus crosses into the controls: still expanded, as it must be for
        // the click to land at all.
        fireEvent.blur(screen.getByTestId('session-list-search'), { relatedTarget: pill })
        expect(screen.getByTestId('blocked-search-controls')).toBeTruthy()

        // Then on past them, into the list.
        const row = document.querySelector('[data-session-id="stuck-one"]')!
        fireEvent.blur(compact, { relatedTarget: row })

        expect(screen.queryByTestId('blocked-search-controls')).toBeNull()
        expect(screen.getByTestId('blocked-toolbar-controls')).toBeTruthy()
    })

    it('orders the Blocked section by the configured list order', () => {
        // The section sorted by `updatedAt`, which is neither the operator's
        // configured order nor the search ranking. The default comparator
        // orders by last USER message, so agent output must not reorder the
        // section — and a row touched recently by the agent must not jump
        // above one the operator spoke to more recently.
        const now = Date.now()
        renderList([
            blocked('agent-chatty', {
                updatedAt: now,
                createdAt: now - 100_000,
                lastUserMessageAt: now - 90_000
            }),
            blocked('operator-recent', {
                updatedAt: now - 50_000,
                createdAt: now - 100_000,
                lastUserMessageAt: now - 10_000
            })
        ])

        const order = Array.from(
            screen.getByTestId('blocked-section').querySelectorAll('[data-session-id]')
        ).map((row) => row.getAttribute('data-session-id'))

        expect(order).toEqual(['operator-recent', 'agent-chatty'])
    })

    it('does not collapse the expanded search when focus moves to the blocked controls', () => {
        // The controls sit beside the search container, not inside it, so
        // moving focus onto them read as focus leaving: the bar collapsed and
        // unmounted the button BEFORE the click dispatched, swallowing it.
        // Tabbing across from the field lost the control the same way.
        Element.prototype.scrollIntoView = vi.fn()
        renderList([blocked('stuck-one'), makeSession({ id: 'fine-one' })])

        fireEvent.click(within(screen.getByTestId('session-list-search')).getAllByRole('button')[0]!)
        const compact = screen.getByTestId('blocked-search-controls')
        const pill = within(compact).getByTestId('blocked-jump-pill')

        // The blur that happens as focus crosses from the field to the pill.
        fireEvent.blur(screen.getByTestId('session-list-search'), { relatedTarget: pill })

        // Still mounted, so the click that follows the blur actually lands.
        // A real mouse click, not the keyboard-detail-0 convention this file
        // uses elsewhere (#1717 cold-review round 26) — otherwise the jump's
        // own keyboard-activation focus move reproduces the exact "focus
        // left for an unrecognized destination" collapse this test guards
        // against, for an unrelated reason.
        expect(screen.getByTestId('blocked-search-controls')).toBeTruthy()
        fireEvent.click(pill, { detail: 1 })
        expect(screen.getByTestId('blocked-search-controls')).toBeTruthy()
    })

    it('still collapses the expanded search when focus leaves it entirely', () => {
        // Positive control: the escape hatch must be scoped to those controls,
        // not a blanket "never collapse".
        renderList([blocked('stuck-one'), makeSession({ id: 'fine-one' })])

        fireEvent.click(within(screen.getByTestId('session-list-search')).getAllByRole('button')[0]!)
        expect(screen.getByTestId('blocked-search-controls')).toBeTruthy()

        fireEvent.blur(screen.getByTestId('session-list-search'), { relatedTarget: document.body })

        expect(screen.queryByTestId('blocked-search-controls')).toBeNull()
    })

    it('does not let the selected session escape the machine filter', () => {
        // The machine filter had no selected-session exception before the
        // blocked jump, and must not gain one: with a machine-A session open,
        // switching the list to machine B left A's row on screen. Only an
        // in-flight jump may cross machines, and only while it holds its
        // exemption — so the exception keys off `revealBlockedSessionId`, not
        // `filterExemptId`, which falls back to the selected session.
        localStorage.setItem('hapi-session-list-machine-filter', 'machine-b')
        const onA = makeSession({
            id: 'on-machine-a',
            active: true,
            metadata: { path: '/a', name: 'on-machine-a', flavor: 'claude', machineId: 'machine-a' }
        })
        const onB = makeSession({
            id: 'on-machine-b',
            active: true,
            metadata: { path: '/b', name: 'on-machine-b', flavor: 'claude', machineId: 'machine-b' }
        })
        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
        })
        const wrap = (children: ReactNode) => (
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <I18nProvider>{children}</I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        render(wrap(
            <SessionList
                sessions={[onA, onB]}
                selectedSessionId="on-machine-a"
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                api={null}
            />
        ))

        // The machine-B row proves the filter is active and the list rendered.
        expect(document.querySelector('[data-session-id="on-machine-b"]')).not.toBeNull()
        expect(document.querySelector('[data-session-id="on-machine-a"]')).toBeNull()
    })

    it('counts offline blockers and reveals only the jump target without changing the online filter', () => {
        Element.prototype.scrollIntoView = vi.fn()
        const key = 'hapi-session-list-online-machines-only'
        localStorage.setItem(key, 'true')
        const metadata = { machineId: 'offline', path: '/work/project', name: 'Project' }
        renderList([blocked('stuck', { metadata }), makeSession({ id: 'other', metadata })])

        expect(document.querySelector('[data-session-id="stuck"]')).toBeNull()
        const pill = screen.getByTestId('blocked-jump-pill')
        expect(within(pill).getByText('1')).toBeTruthy()
        fireEvent.click(pill)
        expect(document.querySelector('[data-session-id="stuck"]')).not.toBeNull()
        expect(document.querySelector('[data-session-id="other"]')).toBeNull()
        expect(localStorage.getItem(key)).toBe('true')
    })

    it.each(['alpha', 'stuck'])('jumps right after an edit that hides the blocked session, coming from the query %s', async (previous) => {
        const scrollIntoView = vi.fn()
        Element.prototype.scrollIntoView = scrollIntoView
        vi.useFakeTimers()
        try {
            renderList([blocked('stuck'), makeSession({ id: 'alpha' }), makeSession({ id: 'beta' })])
            const searchButton = screen.getByRole('button', { name: /^Search sessions/ })
            const label = searchButton.getAttribute('aria-label')!
            fireEvent.click(searchButton)
            const input = screen.getByRole('searchbox')
            fireEvent.change(input, { target: { value: previous } })
            scrollIntoView.mockClear()

            // fireEvent would also finish pending transitions.
            input.dispatchEvent(createEvent.input(input, { target: { value: 'beta' } }))
            const pill = screen.getByTestId('blocked-jump-pill')
            pill.dispatchEvent(createEvent.click(pill))
            await Promise.resolve()
            expect(document.querySelector('[data-session-id="stuck"]')).not.toBeNull()
            expect(scrollIntoView).toHaveBeenCalled()
            // The jump clears and collapses the search. Its label would contain a query.
            expect(screen.getByRole('button', { name: label })).toBeInTheDocument()

            vi.advanceTimersByTime(500)
            act(() => {})
            expect(screen.getByRole('button', { name: label })).toBeInTheDocument()
        } finally {
            vi.useRealTimers()
        }
    })

    it('jumps to the off-screen blocker that an edit right before the jump brings back', async () => {
        const scrollIntoView = vi.fn()
        Element.prototype.scrollIntoView = scrollIntoView
        const rects = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            const top = this.getAttribute('data-session-id') === 'older' ? 200 : 0
            const height = this.classList.contains('session-list-scrollbar-left') ? 100 : 40
            return new DOMRect(0, top, 300, height)
        })
        try {
            renderList([
                blocked('newer', { updatedAt: Date.now() }),
                blocked('older', { updatedAt: Date.now() - 60_000 })
            ])
            fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
            const input = screen.getByRole('searchbox')
            fireEvent.change(input, { target: { value: 'newer' } })

            // fireEvent would also finish pending transitions.
            input.dispatchEvent(createEvent.input(input, { target: { value: '' } }))
            const pill = screen.getByTestId('blocked-jump-pill')
            pill.dispatchEvent(createEvent.click(pill))
            await Promise.resolve()
            expect(scrollIntoView.mock.contexts.map(row => (row as Element).getAttribute('data-session-id'))).toEqual(['older'])
        } finally {
            rects.mockRestore()
        }
    })

    it.each([
        ['Blocked', '', 'click'],
        ['Blocked', 'al', 'Enter'],
        ['Pinned sessions', '', 'Enter'],
        ['Pinned sessions', 'al', 'click'],
        ['/home/ubuntu', '', 'click'],
    ])('keeps "%s" folded that is folded right after an edit, coming from the query "%s" (%s)', async (title, previous, action) => {
        renderList([
            blocked('alpha 1'),
            makeSession({ id: 'alpha 2', globalPinned: true }),
            makeSession({ id: 'alpha 3', active: true })
        ])
        fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
        const input = screen.getByRole('searchbox')
        fireEvent.change(input, { target: { value: previous } })

        // fireEvent would also finish pending transitions.
        input.dispatchEvent(createEvent.input(input, { target: { value: 'alpha' } }))
        const header = screen.getByTitle(title)
        header.dispatchEvent(action === 'click' ? createEvent.click(header) : createEvent.keyDown(header, { key: action }))
        await act(async () => {})
        expect(screen.getByTitle(title)).toHaveAttribute('aria-expanded', 'false')
    })

    it('reveals a jump target that the operator\'s saved status filter hides', () => {
        // The pill refuses to rewrite persisted preferences, so an exemption is
        // the only thing that can bring this row on screen. "Archived" hides
        // every active session, and an agent parked on a permission prompt is
        // active by definition — so the row the pill is counting is one the
        // list will not render until the jump exempts it.
        // jsdom has no layout, so it ships no `scrollIntoView` at all.
        Element.prototype.scrollIntoView = vi.fn()
        localStorage.setItem('hapi-session-list-status', 'archived')
        renderList([pending('stuck-one'), makeSession({ id: 'old-one' })])

        expect(document.querySelector('[data-session-id="stuck-one"]')).toBeNull()

        fireEvent.click(screen.getByTestId('blocked-jump-pill'))

        // Regression: the exemption was released on the very next render,
        // before the scroll effect could use it, so the row was filtered
        // straight back out and clicking the pill did nothing at all.
        expect(document.querySelector('[data-session-id="stuck-one"]')).not.toBeNull()
    })

    it('moves focus to the revealed row on keyboard activation of the jump pill (cold-review round 26)', () => {
        // Activating the pill with Enter/Space scrolled to the blocker while
        // focus stayed on the pill — the next Tab followed toolbar order and
        // could scroll away from the row just jumped to, leaving a keyboard
        // user to traverse every intervening control to act on it.
        Element.prototype.scrollIntoView = vi.fn()
        renderList([blocked('stuck-one')])

        fireEvent.click(screen.getByTestId('blocked-jump-pill'), { detail: 0 })

        const row = document.querySelector('[data-session-id="stuck-one"]')
        expect(row).not.toBeNull()
        expect(document.activeElement).toBe(row)
    })

    it('leaves focus on the pill after a mouse-click activation (cold-review round 26)', () => {
        // A mouse click already leaves focus exactly where the operator put
        // it; only keyboard activation needs the destination row to become
        // the new focus.
        Element.prototype.scrollIntoView = vi.fn()
        renderList([blocked('stuck-one')])

        const pill = screen.getByTestId('blocked-jump-pill')
        pill.focus()
        fireEvent.click(pill, { detail: 1 })

        expect(document.activeElement).toBe(pill)
    })

    it('keeps a keyboard-jump target\'s filter exemption while focus remains on it after the flash expires (cold-review round 27)', async () => {
        // The flash timeout releases the filter exemption after 2s
        // regardless of where focus is. A keyboard jump moves focus onto
        // the revealed row (round 26) — if the operator is still ON that
        // row (reading it, about to act) when the timeout fires, releasing
        // the exemption unmounts the row out from under the keystroke and
        // keyboard navigation loses its place.
        Element.prototype.scrollIntoView = vi.fn()
        localStorage.setItem('hapi-session-list-status', 'archived')
        vi.useFakeTimers()
        try {
            renderList([pending('stuck-one'), makeSession({ id: 'old-one' })])
            const row = () => document.querySelector<HTMLElement>('[data-session-id="stuck-one"]')
            expect(row()).toBeNull()

            fireEvent.click(screen.getByTestId('blocked-jump-pill'), { detail: 0 })
            expect(row()).not.toBeNull()
            expect(document.activeElement).toBe(row())

            await act(async () => {
                vi.advanceTimersByTime(3000)
            })

            // Still focused on the row: the exemption must survive.
            expect(row()).not.toBeNull()
            expect(document.activeElement).toBe(row())

            await act(async () => {
                fireEvent.focusOut(row()!, { relatedTarget: document.body })
            })

            // Focus has left: NOW the exemption releases and the filter
            // hides the row again.
            expect(document.querySelector('[data-session-id="stuck-one"]')).toBeNull()
        } finally {
            vi.useRealTimers()
        }
    })

    it('keeps a jump-revealed row visible while its action menu is open past the flash timeout (#1717 cold-review round 36)', async () => {
        // The row's action menu renders as a SIBLING of the row button,
        // not a descendant (it needs `position: fixed` to escape the
        // row's own overflow clipping). Opening it on a filter-hidden
        // jump target moves focus to a menu item outside the row —
        // outside the element the round-27 focus check actually looked
        // at — so the flash timeout released the exemption underneath
        // the open menu and unmounted the row (and the menu with it)
        // while the operator was choosing an action.
        Element.prototype.scrollIntoView = vi.fn()
        localStorage.setItem('hapi-session-list-status', 'archived')
        vi.useFakeTimers()
        try {
            renderList([pending('stuck-one'), makeSession({ id: 'old-one' })])
            const row = () => document.querySelector<HTMLElement>('[data-session-id="stuck-one"]')
            expect(row()).toBeNull()

            fireEvent.click(screen.getByTestId('blocked-jump-pill'), { detail: 0 })
            expect(row()).not.toBeNull()

            // Opens the action menu via the row's context-menu gesture,
            // which `useLongPress` treats the same as a long press — no
            // timer involved, so this does not interact with the fake
            // clock used for the flash timeout below.
            await act(async () => {
                fireEvent.contextMenu(row()!)
            })
            const menu = () => document.querySelector<HTMLElement>('[role="menu"]')
            expect(menu()).not.toBeNull()

            // The menu auto-focuses its first item via `requestAnimationFrame`,
            // which fake timers do not drive here — move focus into it
            // directly, matching what the operator ends up doing (tabbing
            // or clicking onto an item) regardless of that detail.
            const firstItem = menu()?.querySelector<HTMLElement>('[role="menuitem"]')
            expect(firstItem).not.toBeNull()
            firstItem!.focus()
            expect(menu()?.contains(document.activeElement)).toBe(true)

            await act(async () => {
                vi.advanceTimersByTime(3000)
            })

            // The flash timeout fired while focus was in the menu, not the
            // row — both must still be mounted.
            expect(row()).not.toBeNull()
            expect(menu()).not.toBeNull()

            await act(async () => {
                fireEvent.focusOut(document.activeElement as HTMLElement, { relatedTarget: document.body })
            })

            // Focus has genuinely left both the row and its menu: NOW the
            // exemption releases.
            expect(document.querySelector('[data-session-id="stuck-one"]')).toBeNull()
        } finally {
            vi.useRealTimers()
        }
    })
})
