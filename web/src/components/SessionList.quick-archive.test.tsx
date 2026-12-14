import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider, useToast, type Toast } from '@/lib/toast-context'
import * as attachmentDrafts from '@/lib/composer-attachment-drafts'
import { queryKeys } from '@/lib/query-keys'
import { getDraft, saveDraft } from '@/lib/composer-drafts'
import { notifyReopenRemoval, notifyReopenRedirect } from '@/hooks/useReopenSessionFeedback'
import * as sessionActions from '@/hooks/mutations/useSessionActions'
import { SessionList } from './SessionList'

afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
})

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
    return {
        active: true, thinking: false, activeAt: 0, updatedAt: Date.now(), metadata: { path: '/work/app', name: `Title ${overrides.id}` },
        metadataVersion: 0, agentStateVersion: 0, todosUpdatedAt: 0, todoProgress: null,
        pendingRequestsCount: 0, pendingRequestKinds: [], pendingRequests: [], backgroundTaskCount: 0,
        futureScheduledMessageCount: 0, nextScheduledAt: null, model: null, effort: null,
        attachedJob: null, attachedJobUpdatedAt: 0,
        ...overrides
    }
}

let toasts: Toast[] = []
function ToastProbe() {
    toasts = useToast().toasts
    return null
}

function renderList(sessions: SessionSummary[], api: Partial<ApiClient>) {
    toasts = []
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    render(
        <QueryClientProvider client={client}>
            <ToastProvider>
                <I18nProvider>
                    <ToastProbe />
                    <SessionList sessions={sessions} selectedSessionId={null} onSelect={vi.fn()}
                        onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} renderHeader={false}
                        api={api as ApiClient} />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
    return client
}

function renderUpdatableRow(session: SessionSummary) {
    const client = new QueryClient()
    const callbacks = { onSelect: vi.fn(), onNewSession: vi.fn(), onRefresh: vi.fn() }
    let updateRow!: (row: SessionSummary) => void
    function List() {
        const [row, setRow] = useState(session)
        updateRow = setRow
        return <SessionList sessions={[row]} selectedSessionId={null} {...callbacks}
            isLoading={false} renderHeader={false} api={null} />
    }
    render(
        <QueryClientProvider client={client}>
            <ToastProvider>
                <I18nProvider>
                    <List />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
    return (row: SessionSummary) => act(() => updateRow(row))
}

describe('session row render isolation', () => {
    it('keeps a row memoized when only the attached job watermark changes', () => {
        const actions = vi.spyOn(sessionActions, 'useSessionActions')
        const session = makeSession({ id: 'idle', attachedJobUpdatedAt: 10 })
        const updateRow = renderUpdatableRow(session)
        expect(actions).toHaveBeenCalled()
        actions.mockClear()

        updateRow({ ...session, attachedJobUpdatedAt: 20 })
        expect(actions).not.toHaveBeenCalled()
        updateRow({ ...session, attachedJobUpdatedAt: 5 })
        expect(actions).not.toHaveBeenCalled()
    })

    it('repaints the title, unread indicator, and pin control on row updates', () => {
        const session = makeSession({ id: 'idle', contentRevision: 0 })
        const updateRow = renderUpdatableRow(session)
        const row = screen.getByText('Title idle').closest<HTMLElement>('[data-session-row-id]')!
        const inRow = within(row)
        expect(inRow.queryByTestId('session-unread')).toBeNull()
        expect(inRow.queryByRole('button', { name: 'Unpin' })).toBeNull()

        const renamed = { ...session, metadata: { path: '/work/app', name: 'Renamed session' } }
        updateRow(renamed)
        expect(inRow.getByText('Renamed session')).toBeInTheDocument()
        expect(inRow.queryByText('Title idle')).toBeNull()

        const unread = { ...renamed, contentRevision: 1 }
        updateRow(unread)
        expect(inRow.getByTestId('session-unread')).toBeInTheDocument()

        updateRow({ ...unread, pinned: true })
        expect(inRow.getByRole('button', { name: 'Unpin' })).toBeInTheDocument()
    })

    it('repaints the attached job when its value changes at the same watermark', () => {
        const session = makeSession({ id: 'idle' })
        const updateRow = renderUpdatableRow(session)
        const now = Date.now()
        updateRow({
            ...session,
            attachedJob: {
                key: 'import',
                label: 'Import progress',
                status: 'running',
                remaining: 1,
                total: 2,
                unit: 'items',
                heartbeatAt: now,
                startedAt: now,
                updatedAt: now,
            },
        })
        expect(screen.getByText('Import progress')).toBeInTheDocument()
    })

    it('leaves another row memoized when archive shows its toast', async () => {
        const actions = vi.spyOn(sessionActions, 'useSessionActions')
        const archiveSession = vi.fn(async () => {})
        renderList([makeSession({ id: 'target' }), makeSession({ id: 'other' })], { archiveSession })
        actions.mockClear()

        const targetRow = screen.getByText('Title target').closest<HTMLElement>('[data-session-row-id]')!
        fireEvent.click(within(targetRow).getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(toasts.map(toast => toast.title)).toEqual(['Session archived']))
        expect(actions.mock.calls.some(([, id]) => id === 'other')).toBe(false)
    })
})

describe('session row hover archive', () => {
    it('archives an idle session in one click and offers Reopen in the toast', async () => {
        const archiveSession = vi.fn(async () => {})
        const reopenSession = vi.fn(async () => ({ ok: true as const, sessionId: 'idle', resumed: true }))
        renderList([makeSession({ id: 'idle' })], { archiveSession, reopenSession } as Partial<ApiClient>)

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(archiveSession).toHaveBeenCalledWith('idle'))
        expect(screen.queryByRole('dialog')).toBeNull()
        await waitFor(() => expect(toasts.map(toast => toast.title)).toEqual(['Session archived']))
        expect(toasts[0]?.action?.label).toBe('Reopen')

        await act(async () => toasts[0]?.action?.onClick())
        await waitFor(() => expect(reopenSession).toHaveBeenCalledWith('idle', { signal: expect.any(AbortSignal) }))
    })

    it.each([
        ['replying', { thinking: true }],
        ['waiting on approval', { pendingRequestsCount: 1 }],
        ['running background work', { backgroundTaskCount: 2 }]
    ])('asks for confirmation before archiving a session that is %s', (_label, overrides) => {
        const archiveSession = vi.fn(async () => {})
        renderList([makeSession({ id: 'busy', ...overrides })], { archiveSession } as Partial<ApiClient>)

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        expect(screen.getByText('Archive Session')).toBeInTheDocument()
        expect(archiveSession).not.toHaveBeenCalled()
    })

    it('reports a failed archive in a toast', async () => {
        const archiveSession = vi.fn(async () => { throw new Error('runner offline') })
        renderList([makeSession({ id: 'idle' })], { archiveSession } as Partial<ApiClient>)

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(toasts).toMatchObject([
            { title: 'Archive could not be confirmed', body: 'Title idle · runner offline', sessionId: 'idle', sessionLinkLabel: 'View session' },
        ]))
    })

    it('offers no hover archive for sessions that are already disconnected', () => {
        renderList([makeSession({ id: 'closed', active: false })], {})
        expect(screen.queryByRole('button', { name: 'Archive' })).toBeNull()
    })
})

it.each([
    [new ApiError('HTTP 422', 422, undefined, '{"error":"Missing resume information"}'),
        'Could not reopen session', 'Missing resume information'],
    [new ApiError('HTTP 503', 503, 'no_machine_online', '{"error":"No machine online","code":"no_machine_online"}'),
        'Could not reopen session', 'No machine online'],
    [new ApiError('HTTP 503', 503, undefined, '{"error":"Service unavailable"}'),
        'Reopen status unknown', 'Check whether the session is online before trying again.'],
    [new ApiError('HTTP 500', 500, 'resume_failed', '{"error":"Pi resume requires an upgraded runner"}'),
        'Reopen status unknown', 'Pi resume requires an upgraded runner · Check whether the session is online before trying again.'],
    [new TypeError('Failed to fetch'), 'Reopen status unknown', 'Check whether the session is online before trying again.'],
])('reports a sidebar reopen error without offering a session link (%s)', async (error, title, body) => {
    const reopenSession = vi.fn(async () => { throw error })
    const getSession = vi.fn(async () => { throw new TypeError('Offline') })
    renderList([makeSession({ id: 'closed', active: false, pinned: true })], { reopenSession, getSession })
    fireEvent.contextMenu(screen.getByRole('button', { name: /Title closed/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reopen' }))
    await waitFor(() => expect(toasts).toMatchObject([
        { title, body: `Title closed · ${body}`, sessionId: '' },
    ]))
    expect(reopenSession).toHaveBeenCalledExactlyOnceWith('closed', { signal: expect.any(AbortSignal) })
    expect(getSession).toHaveBeenCalledTimes(title === 'Reopen status unknown' ? 1 : 0)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

it('keeps delete confirmation after clearing the meter removes its row from Active', async () => {
    localStorage.setItem('hapi-session-list-status', 'active')
    try {
        const job = { key: 'batch', label: 'Batch', runId: 'original', status: 'running' as const,
            startedAt: 1, updatedAt: 1, heartbeatAt: 1 }
        const initial = makeSession({ id: 'stale', active: false, attachedJob: job })
        const remove = vi.fn(async () => {}).mockRejectedValueOnce(new ApiError('conflict', 409,
            'attached_job_running', JSON.stringify({ job, canClearStale: true })))
        function List() {
            const [row, setRow] = useState(initial)
            const api = { deleteSession: remove, clearStaleSessionJob: async () => setRow({ ...row, attachedJob: null }) } as unknown as ApiClient
            return <SessionList sessions={[row]} selectedSessionId={null} onSelect={vi.fn()} onNewSession={vi.fn()}
                onRefresh={vi.fn()} isLoading={false} api={api} />
        }
        render(<QueryClientProvider client={new QueryClient()}><ToastProvider><I18nProvider><List /></I18nProvider></ToastProvider></QueryClientProvider>)
        fireEvent.click(screen.getByTitle('/work/app'))
        fireEvent.contextMenu(screen.getByRole('button', { name: /Title stale/ }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
        fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
        fireEvent.click(await screen.findByRole('button', { name: 'Remove stale job record' }))
        const confirm = await screen.findByRole('button', { name: 'Delete' })
        expect(screen.queryByRole('button', { name: /Title stale/ })).toBeNull()
        expect(remove).toHaveBeenCalledTimes(1)
        fireEvent.click(confirm)
        await waitFor(() => expect(remove).toHaveBeenCalledTimes(2))
    } finally { localStorage.removeItem('hapi-session-list-status') }
})

describe('session row hover archive progress', () => {
    it('keeps the spinner until the archive settles, even after the row turns inactive', async () => {
        let finishArchive: () => void = () => {}
        const archiveSession = vi.fn(() => new Promise<void>((resolve) => { finishArchive = resolve }))
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const list = (session: SessionSummary) => (
            <QueryClientProvider client={client}>
                <ToastProvider>
                    <I18nProvider>
                        <ToastProbe />
                        <SessionList sessions={[session]} selectedSessionId={null} onSelect={vi.fn()}
                            onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} renderHeader={false}
                            api={{ archiveSession } as Partial<ApiClient> as ApiClient} />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        toasts = []
        const { rerender } = render(list(makeSession({ id: 'idle' })))

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(archiveSession).toHaveBeenCalled())
        // The hub reports the session inactive before cleanup is confirmed.
        rerender(list(makeSession({ id: 'idle', active: false })))
        expect(screen.getByRole('button', { name: 'Archive' })).toBeDisabled()

        await act(async () => finishArchive())
        await waitFor(() => expect(screen.queryByRole('button', { name: 'Archive' })).toBeNull())
        expect(toasts.map(toast => toast.title)).toEqual(['Session archived'])
    })

    it('keeps the spinner when the archived row moves out of the Active section', async () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'true')
        try {
            let finishArchive: () => void = () => {}
            const archiveSession = vi.fn(() => new Promise<void>((resolve) => { finishArchive = resolve }))
            const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
            const list = (session: SessionSummary) => (
                <QueryClientProvider client={client}>
                    <ToastProvider>
                        <I18nProvider>
                            <ToastProbe />
                            <SessionList sessions={[session]} selectedSessionId="idle" onSelect={vi.fn()}
                                onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} renderHeader={false}
                                api={{ archiveSession } as Partial<ApiClient> as ApiClient} />
                        </I18nProvider>
                    </ToastProvider>
                </QueryClientProvider>
            )
            toasts = []
            const { rerender } = render(list(makeSession({ id: 'idle' })))

            fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
            await waitFor(() => expect(archiveSession).toHaveBeenCalled())
            // Inactive moves the row from the pinned Active section into its
            // project group (kept open because the session is selected), which
            // mounts a fresh row component.
            rerender(list(makeSession({ id: 'idle', active: false })))
            expect(screen.getByRole('button', { name: 'Archive' })).toBeDisabled()

            await act(async () => finishArchive())
            await waitFor(() => expect(screen.queryByRole('button', { name: 'Archive' })).toBeNull())
            expect(toasts.map(toast => toast.title)).toEqual(['Session archived'])
        } finally {
            localStorage.removeItem('hapi-pin-in-progress-sessions')
        }
    })
})

it.each(['removal', 'redirect'])('follows a second merge during draft transfer on %s', async event => {
    const source = `source-${event}`
    const middle = `middle-${event}`
    const final = `final-${event}`
    saveDraft(source, 'unsent')
    attachmentDrafts.saveDraftAttachments(middle, [])
    attachmentDrafts.saveDraftAttachments(final, [])
    attachmentDrafts.saveDraftAttachments(source, [{ id: 'file', file: new File(['x'], 'draft.txt') }])
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    const move = attachmentDrafts.moveDraftAttachments
    const moving = vi.spyOn(attachmentDrafts, 'moveDraftAttachments').mockImplementationOnce(async (...args) => {
        await hold
        return move(...args)
    })
    const getSession = vi.fn().mockResolvedValueOnce({ session: makeSession({ id: middle }) })
        .mockResolvedValue({ session: makeSession({ id: final }) })
    const client = renderList([makeSession({ id: source, active: false, pinned: true })], {
        reopenSession: async () => { throw new TypeError('Lost response') }, getSession,
    })
    fireEvent.contextMenu(screen.getByRole('button', { name: /Title source-/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reopen' }))
    await waitFor(() => expect(moving).toHaveBeenCalled())
    if (event === 'removal') notifyReopenRemoval(client, middle)
    else notifyReopenRedirect(client, middle, final)
    release()
    await waitFor(() => expect(toasts).toMatchObject([{ title: 'Session reopened', sessionId: final }]))
    expect(getSession).toHaveBeenLastCalledWith(source, expect.anything())
    expect(getDraft(final)).toBe('unsent')
    expect((await attachmentDrafts.getDraftAttachments(final)).map(file => file.name)).toEqual(['draft.txt'])
})

it.each(['redirect', 'removal'])('rejects a stale replacement after a %s during the recovery read', async event => {
    const source = `late-source-${event}`
    const middle = `late-middle-${event}`
    const final = `late-final-${event}`
    saveDraft(source, 'unsent')
    for (const id of [middle, final]) attachmentDrafts.saveDraftAttachments(id, [])
    attachmentDrafts.saveDraftAttachments(source, [{ id: 'file', file: new File(['x'], 'draft.txt') }])
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    const getSession = vi.fn().mockImplementationOnce(async () => {
        await hold
        return { session: makeSession({ id: middle }) }
    }).mockResolvedValue({ session: makeSession({ id: final }) })
    const client = renderList([makeSession({ id: source, active: false, pinned: true })], {
        reopenSession: async () => { throw new TypeError('Lost response') }, getSession,
    })
    fireEvent.contextMenu(screen.getByRole('button', { name: /Title late-source/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reopen' }))
    await waitFor(() => expect(getSession).toHaveBeenCalledTimes(1))
    if (event === 'removal') notifyReopenRemoval(client, middle)
    else notifyReopenRedirect(client, source, final)
    expect(getSession).toHaveBeenCalledTimes(1)
    release()
    await waitFor(() => expect(toasts).toMatchObject([{ title: 'Session reopened', sessionId: final }]))
    expect(client.getQueryData(queryKeys.session(final))).toMatchObject({ session: { id: final } })
    expect(client.getQueryData(queryKeys.session(middle))).toBeUndefined()
    expect((await attachmentDrafts.getDraftAttachments(final)).map(file => file.name)).toEqual(['draft.txt'])
    expect(getDraft(middle)).toBe('')
    expect(getDraft(final)).toBe('unsent')
    expect(getSession).toHaveBeenCalledTimes(2)
})
