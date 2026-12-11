import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiClient, ApiError } from '@/api/client'
import type { Session, SessionSummary } from '@/types/api'
import { getDraft, saveDraft } from '@/lib/composer-drafts'
import { clearDraftAttachments, getDraftAttachments, saveDraftAttachments } from '@/lib/composer-attachment-drafts'
import * as attachmentDrafts from '@/lib/composer-attachment-drafts'
import { clearComposerDraftSnapshot, forgetComposerDraftHandoff } from '@/lib/composer-draft-transfer'
import { queryKeys } from '@/lib/query-keys'
import { observeSessionDetail } from '@/lib/sessionDetailRead'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider, useToast, type Toast } from '@/lib/toast-context'
import * as sessionActions from '@/hooks/mutations/useSessionActions'
import { getLiveComposerDraft, useComposerDraft } from '@/hooks/useComposerDraft'
import * as composerDraft from '@/hooks/useComposerDraft'
import { SessionList } from './SessionList'
import { SessionHeader } from './SessionHeader'

afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.useRealTimers()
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

function renderList(sessions: SessionSummary[], api: Partial<ApiClient>, selectedSessionId: string | null = null, header?: Session) {
    toasts = []
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    const onSelect = vi.fn()
    const view = (rows: SessionSummary[] | null, selected: string | null, showDetail = true) => (
        <QueryClientProvider client={client}>
            <ToastProvider>
                <I18nProvider>
                    <ToastProbe />
                    {header && showDetail ? <div data-testid="detail"><SessionHeader session={header} api={api as ApiClient} onBack={vi.fn()} /></div> : null}
                    {rows ? <SessionList sessions={rows} selectedSessionId={selected} onSelect={onSelect}
                        onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} renderHeader={false}
                        api={api as ApiClient} /> : <h1>Settings</h1>}
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
    const { container, rerender } = render(view(sessions, selectedSessionId))
    return { client, container, onSelect, update: (rows: SessionSummary[] | null, selected = selectedSessionId, showDetail = true) => rerender(view(rows, selected, showDetail)) }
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
    it('shows reopening on the row when requested from the archive toast', async () => {
        let finishReopen!: (result: { ok: true; sessionId: string; resumed: boolean }) => void
        const reopen = new Promise<{ ok: true; sessionId: string; resumed: boolean }>(resolve => { finishReopen = resolve })
        const reopenSession = vi.fn(() => reopen)
        renderList([makeSession({ id: 'idle' })], { archiveSession: vi.fn(async () => {}), reopenSession })

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(toasts[0]?.action?.label).toBe('Reopen'))
        act(() => {
            toasts[0]?.action?.onClick()
            toasts[0]?.action?.onClick()
        })
        const row = screen.getByText('Title idle').closest<HTMLElement>('[data-session-row-id]')!
        expect(await within(row).findByText('Reopening…')).toBeVisible()
        expect(reopenSession).toHaveBeenCalledOnce()
        await act(async () => finishReopen({ ok: true, sessionId: 'idle', resumed: true }))
        await waitFor(() => expect(within(row).queryByText('Reopening…')).not.toBeInTheDocument())
    })

    it('archives an idle session in one click and offers Reopen in the toast', async () => {
        const archiveSession = vi.fn(async () => {})
        const reopenSession = vi.fn(async () => ({ ok: true as const, sessionId: 'idle', resumed: true }))
        renderList([makeSession({ id: 'idle' })], { archiveSession, reopenSession } as Partial<ApiClient>)

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(archiveSession).toHaveBeenCalledWith('idle'))
        expect(screen.queryByRole('dialog')).toBeNull()
        await waitFor(() => expect(toasts.map(toast => toast.title)).toEqual(['Session archived']))
        expect(toasts[0]).toMatchObject({ explicitActions: true })
        expect(toasts[0]?.action?.label).toBe('Reopen')

        await act(async () => toasts[0]?.action?.onClick())
        await waitFor(() => expect(reopenSession).toHaveBeenCalledWith('idle'))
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
        await waitFor(() => expect(toasts.map(toast => [toast.title, toast.body])).toEqual([
            ['Archive could not be confirmed', 'Title idle · runner offline']
        ]))
        expect(toasts[0]).toMatchObject({ sessionId: 'idle', sessionLinkLabel: 'View session' })
    })

    it('offers no hover archive for sessions that are already disconnected', () => {
        renderList([makeSession({ id: 'closed', active: false })], {})
        expect(screen.queryByRole('button', { name: 'Archive' })).toBeNull()
    })
})

describe('reopen from the session list', () => {
    const other = makeSession({ id: 'current-chat', lastUserMessageAt: 2 })
    const archived = makeSession({ id: 'to-reopen', active: false, lastUserMessageAt: 3,
        metadata: { path: '/work/app', name: 'Archived chat', lifecycleState: 'archived' } })
    afterEach(() => forgetComposerDraftHandoff(archived.id))

    function startReopen() {
        fireEvent.contextMenu(screen.getByRole('button', { name: /Archived chat/ }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Reopen' }))
    }

    function mockResultVisibility(row: HTMLElement, viewport: HTMLElement) {
        const measure = Element.prototype.getBoundingClientRect
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            if (this.hasAttribute('data-reopen-result') && row.contains(this)) return row.getBoundingClientRect()
            return measure.call(this)
        })
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 200))
    }

    it('opens the row menu with Shift+F10 and returns focus to the trigger on Escape', async () => {
        renderList([other, archived], {}, other.id)
        const row = screen.getByText('Archived chat').closest<HTMLElement>('[data-session-row-id]')!
        const main = within(row).getByRole('button', { name: /Archived chat/ })
        main.focus()
        fireEvent.keyDown(main, { key: 'F10', shiftKey: true })
        const reopen = await screen.findByRole('menuitem', { name: 'Reopen' })
        expect(reopen).toBeVisible()
        reopen.focus()
        fireEvent.keyDown(reopen, { key: 'Escape' })
        expect(main).toHaveFocus()
        const more = within(row).getByRole('button', { name: /More actions/ })
        fireEvent.click(more)
        expect(await screen.findByRole('menuitem', { name: 'Reopen' })).toBeVisible()
    })

    it('shows a toast when the row is partially visible and its success feedback is clipped', async () => {
        const reopenSession = vi.fn(async () => ({ ok: true as const, sessionId: archived.id, resumed: true }))
        const { container } = renderList([other, archived], { reopenSession }, other.id)
        const row = screen.getByText('Archived chat').closest<HTMLElement>('[data-session-row-id]')!
        const viewport = container.querySelector<HTMLElement>('.session-list-scrollbar-left')!
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            if (this === viewport) return new DOMRect(0, 0, 320, 200)
            if (this === row) return new DOMRect(0, 188, 320, 50)
            if (this.getAttribute('role') === 'status') return new DOMRect(0, 215, 240, 16)
            return new DOMRect()
        })
        startReopen()
        await waitFor(() => expect(toasts).toMatchObject([{ title: 'Session reopened', sessionId: archived.id }]))
    })

    it('reports same-id success on the visible row and keeps the current conversation', async () => {
        let confirm!: (result: { ok: true; sessionId: string; resumed: boolean }) => void
        const waiting = new Promise<{ ok: true; sessionId: string; resumed: boolean }>(resolve => { confirm = resolve })
        const { container, onSelect, update } = renderList([other, archived], { reopenSession: () => waiting }, other.id)
        const row = screen.getByText('Archived chat').closest<HTMLElement>('[data-session-row-id]')!
        const viewport = container.querySelector<HTMLElement>('.session-list-scrollbar-left')!
        mockResultVisibility(row, viewport)
        vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 70, 320, 50))
        viewport.scrollTop = 123

        startReopen()
        expect(await within(row).findByText('Reopening…')).toBeVisible()
        expect(onSelect).not.toHaveBeenCalled()

        await act(async () => confirm({ ok: true, sessionId: archived.id, resumed: true }))
        expect(await within(row).findByText('Session reopened')).toBeVisible()
        expect(within(row).queryByRole('button', { name: 'Archive' })).not.toBeInTheDocument()
        update([other, { ...archived, active: true }])
        expect(within(row).getByRole('button', { name: 'Archive' })).toBeVisible()
        expect(screen.getByRole('button', { name: /Title current-chat/ })).toHaveAttribute('aria-current', 'page')
        expect(viewport.scrollTop).toBe(123)
        expect(onSelect).not.toHaveBeenCalled()
        expect(toasts).toEqual([])
    })

    it('keeps an inline Check status action after leaving the list for Settings', async () => {
        const reopenSession = vi.fn(async () => { throw new TypeError('Failed to fetch') })
        const targetId = 'recovered-from-settings'
        const getSession = vi.fn(async () => ({ session: { id: targetId, active: true } } as Awaited<ReturnType<ApiClient['getSession']>>))
        const { container, update, onSelect } = renderList([other, archived], { reopenSession, getSession }, other.id)
        const row = screen.getByText('Archived chat').closest<HTMLElement>('[data-session-row-id]')!
        mockResultVisibility(row, container.querySelector<HTMLElement>('.session-list-scrollbar-left')!)
        vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 70, 320, 50))
        clearDraftAttachments(archived.id)
        clearDraftAttachments(targetId)
        startReopen()
        expect(await within(row).findByRole('button', { name: 'Check status' })).toBeVisible()
        expect(toasts).toEqual([])
        update(null)
        expect(screen.getByRole('heading', { name: 'Settings' })).toBeVisible()
        expect(toasts).toMatchObject([{ action: { label: 'Check status' } }])
        update([other, makeSession({ id: targetId })])
        act(() => toasts[0]?.action?.onClick())
        await waitFor(() => expect(toasts).toMatchObject([{ title: 'Session reopened', sessionId: targetId }]))
        expect(getSession).toHaveBeenCalledExactlyOnceWith(archived.id, { fresh: true, signal: expect.any(AbortSignal) })
        expect(onSelect).not.toHaveBeenCalled()
    })

    it.each(['header', 'sidebar'])('routes the %s menu to a status read for an unconfirmed sidebar reopen', async entry => {
        const reopenSession = vi.fn(async () => { throw new TypeError('Failed to fetch') })
        const getSession = vi.fn(async () => ({ session: { id: archived.id, active: true } } as Awaited<ReturnType<ApiClient['getSession']>>))
        const headerSession = { ...archived, namespace: 'default', seq: 0, createdAt: 0, agentState: null,
            thinkingAt: 0, modelReasoningEffort: null, serviceTier: null } as Session
        const { container } = renderList([other, archived], { reopenSession, getSession }, archived.id, headerSession)
        const row = container.querySelector<HTMLElement>(`[data-session-row-id="${archived.id}"]`)!
        startReopen()
        await waitFor(() => expect(toasts).toMatchObject([{ action: { label: 'Check status' } }]))
        const detail = within(screen.getByTestId('detail'))
        if (entry === 'header') fireEvent.click(detail.getByTitle('More actions'))
        else fireEvent.contextMenu(within(row).getByRole('button', { name: /Archived chat/ }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Check status' }))
        await waitFor(() => expect(getSession).toHaveBeenCalledExactlyOnceWith(archived.id, { fresh: true, signal: expect.any(AbortSignal) }))
        expect(reopenSession).toHaveBeenCalledOnce()
        if (entry === 'header') expect(await detail.findByText('Session reopened')).toBeVisible()
        else await waitFor(() => expect(toasts).toMatchObject([{ title: 'Session reopened' }]))
        expect(within(row).queryByRole('button', { name: 'Check status' })).not.toBeInTheDocument()
        if (entry === 'header') expect(toasts).toEqual([])
    })

    it.each(['clipped', 'inline'])('clears the %s sidebar feedback when the detail header takes over recovery', async surface => {
        const reopenSession = vi.fn<() => ReturnType<ApiClient['reopenSession']>>()
            .mockRejectedValueOnce(new TypeError('Connection lost'))
            .mockRejectedValueOnce(new ApiError('Runner offline', 503, 'no_machine_online', '{"error":"Runner offline"}'))
        const headerSession: Session = {
            ...archived,
            namespace: 'default', seq: 0, createdAt: 0, agentState: null, thinkingAt: 0,
            modelReasoningEffort: null, serviceTier: null,
            metadata: { path: '/work/app', host: 'runner', name: 'Archived chat' },
        }
        const getSession = vi.fn(async () => ({ session: headerSession }))
        const { container, update } = renderList([other, archived], { reopenSession, getSession }, archived.id, headerSession)
        const row = container.querySelector<HTMLElement>(`[data-session-row-id="${archived.id}"]`)!
        if (surface === 'inline') {
            mockResultVisibility(row, container.querySelector<HTMLElement>('.session-list-scrollbar-left')!)
            vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 70, 320, 50))
        }
        startReopen()
        if (surface === 'inline') {
            expect(await within(row).findByRole('button', { name: 'Check status' })).toBeVisible()
            expect(toasts).toEqual([])
        } else {
            await waitFor(() => expect(toasts[0]?.action?.label).toBe('Check status'))
        }
        const oldCheck = toasts[0]?.action?.onClick
        const detail = within(screen.getByTestId('detail'))
        fireEvent.click(detail.getByTitle('More actions'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Check status' }))
        const retry = await detail.findByRole('button', { name: 'Retry' })
        expect(toasts).toEqual([])
        fireEvent.click(retry)
        expect(await detail.findByRole('alert')).toHaveTextContent('Bring the HAPI runner online, then try again.')
        expect(within(row).queryByRole('button', { name: 'Check status' })).not.toBeInTheDocument()
        update(null)
        expect(toasts).toEqual([])
        act(() => oldCheck?.())
        expect(getSession).toHaveBeenCalledOnce()
        expect(reopenSession).toHaveBeenCalledTimes(2)
    })

    it('clears detail recovery when the sidebar takes it over', async () => {
        const reopenSession = vi.fn<() => ReturnType<ApiClient['reopenSession']>>()
            .mockRejectedValueOnce(new TypeError('Connection lost'))
            .mockRejectedValueOnce(new ApiError('Runner offline', 503, 'no_machine_online', '{"error":"Runner offline"}'))
        const session: Session = {
            ...archived,
            namespace: 'default', seq: 0, createdAt: 0, agentState: null, thinkingAt: 0,
            modelReasoningEffort: null, serviceTier: null,
            metadata: { path: '/work/app', host: 'runner', name: 'Archived chat' },
        }
        const getSession = vi.fn(async () => ({ session }))
        const { container, update } = renderList([other, archived], { reopenSession, getSession }, archived.id, session)
        const detail = within(screen.getByTestId('detail'))
        fireEvent.click(detail.getByTitle('More actions'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Reopen' }))
        expect(await detail.findByRole('button', { name: 'Check status' })).toBeVisible()

        const row = container.querySelector<HTMLElement>(`[data-session-row-id="${archived.id}"]`)!
        fireEvent.contextMenu(within(row).getByRole('button', { name: /Archived chat/ }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Check status' }))
        fireEvent.click(await within(row).findByRole('button', { name: 'Retry' }))
        expect(await within(row).findByRole('alert')).toHaveTextContent('Bring the HAPI runner online, then try again.')
        expect(detail.queryByRole('button', { name: 'Check status' })).not.toBeInTheDocument()
        update([other, archived], other.id, false)
        expect(toasts.some(toast => toast.action?.label === 'Check status')).toBe(false)
    })

    it('clears the previous sidebar error when the detail retries', async () => {
        const reopenSession = vi.fn<() => ReturnType<ApiClient['reopenSession']>>()
            .mockRejectedValueOnce(new ApiError('Runner offline', 503, 'no_machine_online'))
            .mockRejectedValueOnce(new ApiError('Missing resume info', 422))
        const header = { ...archived, namespace: 'default', seq: 0, createdAt: 0, agentState: null,
            thinkingAt: 0, modelReasoningEffort: null, serviceTier: null } as Session
        const { container } = renderList([other, archived], { reopenSession }, archived.id, header)
        const row = container.querySelector<HTMLElement>(`[data-session-row-id="${archived.id}"]`)!
        mockResultVisibility(row, container.querySelector<HTMLElement>('.session-list-scrollbar-left')!)
        vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 70, 320, 50))
        startReopen()
        expect(await within(row).findByRole('alert')).toHaveTextContent('Bring the HAPI runner online, then try again.')

        const detail = within(screen.getByTestId('detail'))
        fireEvent.click(detail.getByTitle('More actions'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Reopen' }))
        expect(await detail.findByRole('alert')).toHaveTextContent('This session is missing information needed to resume.')
        expect(within(row).queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
        expect(toasts).toEqual([])
    })

    it.each([
        ['original', true], ['replacement', true], ['replacement', false],
    ])('reconciles archive events for the %s (newer: %s) before announcing reopen', async (target, newer) => {
        const targetId = target === 'original' ? archived.id : 'archived-status-replacement'
        const online: Session = {
            ...makeSession({ id: targetId, active: true, activeAt: 10, metadataVersion: 1 }),
            namespace: 'default', seq: 0, createdAt: 0, agentState: null, thinkingAt: 0,
            modelReasoningEffort: null, serviceTier: null,
            metadata: { path: '/work/app', host: 'runner', lifecycleState: 'running' },
        }
        let resolveStatus!: (result: { session: Session }) => void
        const getSession = vi.fn(() => new Promise<{ session: Session }>(resolve => { resolveStatus = resolve }))
        const reopenSession = vi.fn(async () => { throw new TypeError('Connection lost') })
        const { client, onSelect } = renderList([other, archived], { reopenSession, getSession }, other.id)
        clearDraftAttachments(archived.id)
        clearDraftAttachments(targetId)
        startReopen()
        await waitFor(() => expect(toasts[0]?.action?.label).toBe('Check status'))
        act(() => toasts[0]?.action?.onClick())
        await waitFor(() => expect(getSession).toHaveBeenCalledOnce())

        // useSSE delivers these observations even with no cached detail for the replacement.
        observeSessionDetail(client, targetId, {
            active: false, activeAt: newer ? 20 : 5,
            metadata: { version: newer ? 2 : 0, value: { path: '/work/app', host: 'runner', lifecycleState: 'archived' } },
        })
        await act(async () => resolveStatus({ session: online }))
        if (!newer) {
            await waitFor(() => expect(toasts[0]).toMatchObject({ title: 'Session reopened', sessionId: targetId }))
        } else if (target === 'original') {
            await waitFor(() => expect(toasts[0]?.body).toContain('The original session is still archived.'))
        } else {
            await waitFor(() => expect(toasts[0]).toMatchObject({ title: 'Session is archived', sessionId: targetId, sessionLinkLabel: 'View session' }))
        }
        expect(onSelect).not.toHaveBeenCalled()
        expect(reopenSession).toHaveBeenCalledOnce()
    })

    it('keeps the source draft when the resolved replacement is deleted before the status response', async () => {
        const targetId = 'deleted-status-replacement'
        const survivingId = 'surviving-status-replacement'
        const offline: Session = {
            ...archived, id: targetId, namespace: 'default', seq: 0, createdAt: 0, agentState: null,
            thinkingAt: 0, serviceTier: null, modelReasoningEffort: null, metadata: { path: '/work/app', host: 'runner' },
        }
        let finishRead!: (result: { session: Session }) => void
        const getSession = vi.fn<ApiClient['getSession']>()
            .mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve }))
            .mockRejectedValueOnce(new ApiError('Session not found', 404))
            .mockResolvedValueOnce({ session: { ...offline, id: survivingId, active: true } })
        const reopenSession = vi.fn(async () => { throw new TypeError('Connection lost') })
        const { client } = renderList([other, archived], { reopenSession, getSession }, other.id)
        forgetComposerDraftHandoff(archived.id)
        saveDraft(archived.id, 'Unsent source draft')
        saveDraftAttachments(archived.id, [{ id: 'source-draft-file', file: new File(['draft'], 'draft.txt') }])
        clearDraftAttachments(targetId)
        clearDraftAttachments(survivingId)
        startReopen()
        await waitFor(() => expect(toasts[0]?.action?.label).toBe('Check status'))
        act(() => toasts[0]?.action?.onClick())
        await waitFor(() => expect(getSession).toHaveBeenCalledOnce())
        observeSessionDetail(client, targetId, null)
        await act(async () => finishRead({ session: offline }))
        await waitFor(() => expect(client.isMutating()).toBe(0))

        expect(getDraft(archived.id)).toBe('Unsent source draft')
        expect((await getDraftAttachments(archived.id)).map(file => file.name)).toEqual(['draft.txt'])
        expect(toasts[0]).toMatchObject({ sessionId: '', action: { label: 'Check status' } })
        expect(getSession).toHaveBeenCalledTimes(2)

        act(() => toasts[0]?.action?.onClick())
        await waitFor(() => expect(toasts[0]).toMatchObject({ title: 'Session reopened', sessionId: survivingId }))
        expect(getDraft(survivingId)).toBe('Unsent source draft')
        expect((await getDraftAttachments(survivingId)).map(file => file.name)).toEqual(['draft.txt'])
        expect(reopenSession).toHaveBeenCalledOnce()
        forgetComposerDraftHandoff(archived.id)
        saveDraft(survivingId, '')
        clearDraftAttachments(survivingId)
    })

    it.each(['missing', 'merged again'] as const)('revalidates a replacement dropped by a list refresh during status recovery (%s)', async outcome => {
        const targetId = 'status-replacement-dropped-from-list'
        const survivorId = 'status-replacement-after-list-refresh'
        const target: Session = { ...makeSession({ id: targetId }), namespace: 'default', seq: 0,
            createdAt: 0, agentState: null, thinkingAt: 0, serviceTier: null, modelReasoningEffort: null,
            metadata: { path: '/work/app', host: 'runner' } }
        const getSession = vi.fn<ApiClient['getSession']>().mockResolvedValueOnce({ session: target })
        if (outcome === 'missing') getSession.mockRejectedValueOnce(new ApiError('Session not found', 404))
        else getSession.mockResolvedValueOnce({ session: { ...target, id: survivorId } })
        const reopenSession = vi.fn(async () => { throw new TypeError('Connection lost') })
        const { client, onSelect } = renderList([other, archived], { reopenSession, getSession }, other.id)
        const moveAttachments = attachmentDrafts.moveDraftAttachments
        let finishMove!: () => void
        const pendingMove = new Promise<void>(resolve => { finishMove = resolve })
        const move = vi.spyOn(attachmentDrafts, 'moveDraftAttachments').mockImplementationOnce(async (...args) => {
            const moved = await moveAttachments(...args)
            await pendingMove
            return moved
        })
        client.setQueryData(queryKeys.sessions, { sessions: [other, target] })
        clearComposerDraftSnapshot(archived.id)
        forgetComposerDraftHandoff(archived.id)
        saveDraft(archived.id, 'Draft during status recovery')
        saveDraftAttachments(archived.id, [{ id: 'status-recovery-file', file: new File(['draft'], 'status.txt') }])
        clearDraftAttachments(targetId)
        clearDraftAttachments(survivorId)
        try {
            startReopen()
            await waitFor(() => expect(toasts[0]?.action?.label).toBe('Check status'))
            act(() => toasts[0]?.action?.onClick())
            await waitFor(async () => expect((await getDraftAttachments(targetId)).map(file => file.name)).toEqual(['status.txt']))
            client.setQueryData(queryKeys.sessions, { sessions: [other] })
            await act(async () => finishMove())
            await waitFor(() => expect(toasts[0]).toMatchObject(outcome === 'missing'
                ? { title: 'Reopen status unknown', sessionId: '', action: { label: 'Check status' } }
                : { title: 'Session reopened', sessionId: survivorId }))

            expect(move).toHaveBeenCalledTimes(outcome === 'missing' ? 1 : 2)
            expect(getSession.mock.calls).toEqual(Array.from({ length: 2 }, () =>
                [archived.id, { fresh: true, signal: expect.any(AbortSignal) }]))
            const draftId = outcome === 'missing' ? archived.id : survivorId
            expect(getDraft(draftId)).toBe('Draft during status recovery')
            expect((await getDraftAttachments(draftId)).map(file => file.name)).toEqual(['status.txt'])
            expect(getDraft(targetId)).toBe('')
            expect(await getDraftAttachments(targetId)).toEqual([])
            expect(onSelect).not.toHaveBeenCalled()
            expect(reopenSession).toHaveBeenCalledOnce()
        } finally {
            finishMove()
            forgetComposerDraftHandoff(archived.id)
            for (const id of [archived.id, targetId, survivorId]) {
                clearComposerDraftSnapshot(id)
                saveDraft(id, '')
                clearDraftAttachments(id)
            }
        }
    })

    it.each(['resuming', 'quarantined'] as const)('keeps a draft on the source while a replacement is %s', async state => {
        const targetId = 'unconfirmed-replacement'
        const finalId = 'final-ready-replacement'
        const target: Session = { ...makeSession({ id: targetId }), namespace: 'default', seq: 0,
            createdAt: 0, agentState: null, thinkingAt: 0, serviceTier: null, modelReasoningEffort: null,
            metadata: { path: '/work/app', host: 'runner', ptyResumeAttempt: { state, machineId: 'runner', startedAt: 1 } } }
        const reopenSession = vi.fn(async () => { throw new TypeError('Connection lost') })
        const getSession = vi.fn<ApiClient['getSession']>()
            .mockResolvedValueOnce({ session: target })
            .mockResolvedValueOnce({ session: { ...target, id: finalId, metadata: { path: '/work/app', host: 'runner' } } })
        renderList([other, archived], { reopenSession, getSession }, other.id)
        forgetComposerDraftHandoff(archived.id)
        saveDraft(archived.id, 'Keep until ready')
        saveDraftAttachments(archived.id, [{ id: 'ready-file', file: new File(['ready'], 'ready.txt') }])
        clearDraftAttachments(targetId)
        clearDraftAttachments(finalId)
        startReopen()
        await waitFor(() => expect(toasts[0]?.action?.label).toBe('Check status'))
        act(() => toasts[0]?.action?.onClick())
        await waitFor(() => expect(toasts[0]?.body).toContain(state === 'resuming' ? 'still processing' : 'could not clean up'))
        expect(getDraft(archived.id)).toBe('Keep until ready')
        expect(getDraft(targetId)).toBe('')
        expect(await getDraftAttachments(targetId)).toEqual([])

        act(() => toasts[0]?.action?.onClick())
        await waitFor(() => expect(toasts[0]).toMatchObject({ title: 'Session reopened', sessionId: finalId }))
        expect(getDraft(finalId)).toBe('Keep until ready')
        expect((await getDraftAttachments(finalId)).map(file => file.name)).toEqual(['ready.txt'])
        expect(reopenSession).toHaveBeenCalledOnce()
        forgetComposerDraftHandoff(archived.id)
        saveDraft(finalId, '')
        clearDraftAttachments(finalId)
    })

    it('keeps the source draft when a readiness event arrives during a status-check handoff', async () => {
        const targetId = 'replacement-readiness-changed'
        const target: Session = { ...makeSession({ id: targetId }), namespace: 'default', seq: 0,
            createdAt: 0, agentState: null, thinkingAt: 0, serviceTier: null, modelReasoningEffort: null,
            metadata: { path: '/work/app', host: 'runner' } }
        const getSession = vi.fn<ApiClient['getSession']>().mockResolvedValue({ session: target })
        const reopenSession = vi.fn(async () => { throw new TypeError('Connection lost') })
        const { client } = renderList([other, archived], { reopenSession, getSession }, other.id)
        const transfer = composerDraft.transferReopenDraft
        vi.spyOn(composerDraft, 'transferReopenDraft').mockImplementationOnce(async (...args) => {
            observeSessionDetail(client, targetId, { metadata: { version: 1, value: {
                ...target.metadata!, ptyResumeAttempt: { state: 'resuming', machineId: 'runner', startedAt: 1 },
            } } })
            await transfer(...args)
        })
        forgetComposerDraftHandoff(archived.id)
        saveDraft(archived.id, 'Still waiting')
        saveDraftAttachments(archived.id, [{ id: 'waiting-file', file: new File(['waiting'], 'waiting.txt') }])
        clearDraftAttachments(targetId)
        try {
            startReopen()
            await waitFor(() => expect(toasts[0]?.action?.label).toBe('Check status'))
            act(() => toasts[0]?.action?.onClick())
            await waitFor(() => expect(composerDraft.transferReopenDraft).toHaveBeenCalledOnce())
            await waitFor(() => expect(client.isMutating()).toBe(0))
            expect(toasts[0]).toMatchObject({ title: 'Reopen status unknown', action: { label: 'Check status' } })
            expect(getDraft(archived.id)).toBe('Still waiting')
            expect((await getDraftAttachments(archived.id)).map(file => file.name)).toEqual(['waiting.txt'])
            expect(getDraft(targetId)).toBe('')
            expect(await getDraftAttachments(targetId)).toEqual([])
        } finally {
            forgetComposerDraftHandoff(archived.id)
            saveDraft(archived.id, '')
            clearDraftAttachments(archived.id)
        }
    })

    it.each(['POST response', 'draft transfer', 'end of the attachment move', 'redirect to a survivor'])('recovers from replacement deletion during the %s', async phase => {
        const targetId = 'removed-reopen-target'
        const survivorId = 'reopen-target-survivor'
        let finishReopen!: (result: Awaited<ReturnType<ApiClient['reopenSession']>>) => void
        const reopenSession = vi.fn<ApiClient['reopenSession']>(() => new Promise(resolve => { finishReopen = resolve }))
        const getSession = vi.fn<ApiClient['getSession']>().mockRejectedValue(new ApiError('Session not found', 404))
        if (phase === 'redirect to a survivor') {
            const survivor: Session = { ...makeSession({ id: survivorId }), namespace: 'default', seq: 0,
                createdAt: 0, agentState: null, thinkingAt: 0, serviceTier: null, modelReasoningEffort: null,
                metadata: { path: '/work/app', host: 'runner' } }
            getSession.mockResolvedValueOnce({ session: survivor })
        }
        const { client } = renderList([other, archived], { reopenSession, getSession }, other.id)
        forgetComposerDraftHandoff(archived.id)
        saveDraft(archived.id, 'Draft before replacement deletion')
        saveDraftAttachments(archived.id, [{ id: 'removed-target-file', file: new File(['draft'], 'draft.txt') }])
        clearDraftAttachments(targetId)
        clearDraftAttachments(survivorId)
        const transfer = composerDraft.transferReopenDraft
        let finishTransfer = () => {}
        if (phase === 'draft transfer') {
            vi.spyOn(composerDraft, 'transferReopenDraft').mockImplementation(async (...args) => {
                await new Promise<void>(resolve => { finishTransfer = resolve })
                await transfer(...args)
            })
        }
        if (phase === 'end of the attachment move') {
            const moveAttachments = attachmentDrafts.moveDraftAttachments
            vi.spyOn(attachmentDrafts, 'moveDraftAttachments').mockImplementation(async (...args) => {
                const moved = await moveAttachments(...args)
                await new Promise<void>(resolve => { finishTransfer = resolve })
                return moved
            })
        }

        startReopen()
        await waitFor(() => expect(reopenSession).toHaveBeenCalledOnce())
        const respond = () => finishReopen({ ok: true, resumed: true, sessionId: targetId })
        const duringTransfer = phase === 'draft transfer' || phase === 'end of the attachment move'
        if (duringTransfer) {
            await act(async () => respond())
            if (phase === 'draft transfer') await waitFor(() => expect(composerDraft.transferReopenDraft).toHaveBeenCalledOnce())
            else await waitFor(async () => expect((await getDraftAttachments(targetId)).map(file => file.name)).toEqual(['draft.txt']))
        }
        observeSessionDetail(client, targetId, { active: false, activeAt: 20 })
        observeSessionDetail(client, targetId, null)
        if (duringTransfer) await act(async () => finishTransfer())
        else {
            await act(async () => respond())
            expect(getSession).toHaveBeenCalledExactlyOnceWith(archived.id, { fresh: true, signal: expect.any(AbortSignal) })
        }

        const draftId = phase === 'redirect to a survivor' ? survivorId : archived.id
        await waitFor(() => expect(toasts[0]).toMatchObject(phase === 'redirect to a survivor'
            ? { sessionId: survivorId, action: { label: 'Enter session' } }
            : { sessionId: '', action: { label: 'Check status' } }))
        expect(getDraft(draftId)).toBe('Draft before replacement deletion')
        expect((await getDraftAttachments(draftId)).map(file => file.name)).toEqual(['draft.txt'])
        expect(getDraft(targetId)).toBe('')
        forgetComposerDraftHandoff(archived.id)
        saveDraft(draftId, '')
        clearDraftAttachments(draftId)
    })

    it('settles reopen before retention cleanup can delay the result', async () => {
        const targetId = 'replacement-while-pruning'
        const reopenSession = vi.fn(async () => ({ ok: true as const, sessionId: targetId, resumed: true }))
        const { client } = renderList([other, archived], { reopenSession }, other.id)
        let finishCleanup!: () => void
        const cleanupPending = new Promise<void>(resolve => { finishCleanup = resolve })
        const finalize = vi.spyOn(attachmentDrafts, 'finalizeDraftAttachmentMove').mockReturnValue(cleanupPending)
        clearComposerDraftSnapshot(archived.id)
        forgetComposerDraftHandoff(archived.id)
        saveDraft(archived.id, 'Unsent draft before retention cleanup')
        saveDraftAttachments(archived.id, [{ id: 'cleanup-file', file: new File(['draft'], 'draft.txt') }])
        clearDraftAttachments(targetId)
        try {
            startReopen()
            await waitFor(() => expect(finalize).toHaveBeenCalledOnce())
            const finishedBeforeCleanup = client.isMutating() === 0
            observeSessionDetail(client, targetId, null)
            await act(async () => finishCleanup())
            await waitFor(() => expect(toasts[0]).toMatchObject({ title: 'Session reopened', sessionId: targetId }))
            expect(finishedBeforeCleanup).toBe(true)
            expect(getDraft(targetId)).toBe('Unsent draft before retention cleanup')
            expect((await getDraftAttachments(targetId)).map(file => file.name)).toEqual(['draft.txt'])
        } finally {
            await act(async () => finishCleanup())
            forgetComposerDraftHandoff(archived.id)
            for (const id of [archived.id, targetId]) {
                clearComposerDraftSnapshot(id)
                saveDraft(id, '')
                clearDraftAttachments(id)
            }
        }
    })

    it('retains the source draft when a disconnected replacement is deleted during verification', async () => {
        const targetId = 'deleted-during-reopen-verification'
        let finishReopen!: (result: Awaited<ReturnType<ApiClient['reopenSession']>>) => void
        let finishRead!: (result: { session: Session }) => void
        const reopenSession = vi.fn<ApiClient['reopenSession']>(() => new Promise(resolve => { finishReopen = resolve }))
        const getSession = vi.fn<ApiClient['getSession']>(() => new Promise(resolve => { finishRead = resolve }))
        const { client } = renderList([other, archived], { reopenSession, getSession }, other.id)
        forgetComposerDraftHandoff(archived.id)
        saveDraft(archived.id, 'Draft during verification')
        saveDraftAttachments(archived.id, [{ id: 'verification-file', file: new File(['draft'], 'draft.txt') }])
        clearDraftAttachments(targetId)
        startReopen()
        await waitFor(() => expect(reopenSession).toHaveBeenCalledOnce())
        observeSessionDetail(client, targetId, { active: false, activeAt: 20 })
        await act(async () => finishReopen({ ok: true, sessionId: targetId, resumed: true }))
        await waitFor(() => expect(getSession).toHaveBeenCalledExactlyOnceWith(targetId, { fresh: true, signal: expect.any(AbortSignal) }))
        observeSessionDetail(client, targetId, null)
        await act(async () => finishRead({ session: {
            ...archived, id: targetId, namespace: 'default', seq: 0, createdAt: 0, agentState: null,
            thinkingAt: 0, serviceTier: null, modelReasoningEffort: null, metadata: { path: '/work/app', host: 'runner' },
        } }))
        await waitFor(() => expect(toasts[0]).toMatchObject({ sessionId: '', action: { label: 'Check status' } }))
        expect(getDraft(archived.id)).toBe('Draft during verification')
        expect((await getDraftAttachments(archived.id)).map(file => file.name)).toEqual(['draft.txt'])
        expect(getDraft(targetId)).toBe('')
        saveDraft(archived.id, '')
        clearDraftAttachments(archived.id)
    })

    it('keeps checking the original offline session until the Hub resolves a replacement', async () => {
        const targetId = 'late-cursor-replacement'
        const reopenSession = vi.fn(async () => { throw new TypeError('Failed to fetch') })
        const getSession = vi.fn<() => ReturnType<ApiClient['getSession']>>()
            .mockResolvedValueOnce({ session: { id: archived.id, active: false } } as Awaited<ReturnType<ApiClient['getSession']>>)
            .mockResolvedValueOnce({ session: { id: targetId, active: true } } as Awaited<ReturnType<ApiClient['getSession']>>)
        clearDraftAttachments(archived.id)
        clearDraftAttachments(targetId)
        const { onSelect } = renderList([other, archived], { reopenSession, getSession }, other.id)
        startReopen()
        await waitFor(() => expect(toasts[0]?.action?.label).toBe('Check status'))
        act(() => toasts[0]?.action?.onClick())
        await waitFor(() => expect(toasts[0]).toMatchObject({
            title: 'Reopen status unknown', body: expect.stringContaining('The original session is offline'), action: { label: 'Check status' },
        }))
        expect(toasts[0]?.secondaryAction?.label).toBe('Retry')
        act(() => toasts[0]?.action?.onClick())
        await waitFor(() => expect(toasts[0]).toMatchObject({ title: 'Session reopened', sessionId: targetId }))
        expect(getSession).toHaveBeenCalledTimes(2)
        expect(reopenSession).toHaveBeenCalledOnce()
        expect(onSelect).not.toHaveBeenCalled()
    })

    it('keeps status unconfirmed when only a stale session detail is available', async () => {
        const fetch = vi.fn(async (url: string, init?: RequestInit) => {
            if (url === '/api/features') return Response.json({ githubPrAwareness: { enabled: false } })
            if (init?.method === 'POST' || init?.cache === 'no-store') throw new TypeError('Hub unreachable')
            return Response.json({ session: { ...archived, active: true } })
        })
        vi.stubGlobal('fetch', fetch)
        try {
            renderList([other, archived], new ApiClient('token'), other.id)
            startReopen()
            await waitFor(() => expect(toasts[0]?.action?.label).toBe('Check status'))
            act(() => toasts[0]?.action?.onClick())
            await waitFor(() => expect(toasts[0]?.body).toContain('Wait a moment, then check the status again.'))
            const reads = fetch.mock.calls.filter(([url, init]) => url.startsWith(`/api/sessions/${archived.id}`) && init?.method !== 'POST')
            expect(reads).toHaveLength(1)
            expect(reads[0]?.[1]?.cache).toBe('no-store')
            expect(new URL(reads[0]![0], 'https://hub.test').searchParams.get('reopenStatus')).toBeTruthy()
            expect(toasts[0]?.title).toBe('Reopen status unknown')
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('retries an unmarked offline session only when the operator chooses Retry', async () => {
        const disconnected = {
            ...archived,
            namespace: 'default',
            seq: 0,
            createdAt: 0,
            agentState: null,
            thinkingAt: 0,
            modelReasoningEffort: null,
            serviceTier: null,
            metadata: { name: 'Archived chat', path: '/work/app', host: 'runner' },
        } satisfies Session
        const reopenSession = vi.fn<() => ReturnType<ApiClient['reopenSession']>>()
            .mockRejectedValueOnce(new TypeError('Hub unreachable'))
            .mockResolvedValueOnce({ ok: true, sessionId: disconnected.id, resumed: true })
        const getSession = vi.fn(async () => ({ session: disconnected }))
        renderList([other, disconnected], { reopenSession, getSession }, other.id)
        startReopen()
        await waitFor(() => expect(toasts[0]?.action?.label).toBe('Check status'))
        act(() => toasts[0]?.action?.onClick())
        await waitFor(() => expect(toasts[0]?.secondaryAction?.label).toBe('Retry'))
        expect(reopenSession).toHaveBeenCalledOnce()
        act(() => toasts[0]?.secondaryAction?.onClick())
        await waitFor(() => expect(toasts[0]?.title).toBe('Session reopened'))
        expect(reopenSession).toHaveBeenCalledTimes(2)
        expect(getSession).toHaveBeenCalledOnce()
    })

    it('clears the reopen guard and toast after a project archive succeeds', async () => {
        const reopenSession = vi.fn(async () => { throw new TypeError('Failed to fetch') })
        const archiveSession = vi.fn(async () => {})
        const { update, container } = renderList([other, archived], { reopenSession, archiveSession }, other.id)
        startReopen()
        await waitFor(() => expect(toasts[0]?.action?.label).toBe('Check status'))
        update([other, { ...archived, active: true }])
        fireEvent.contextMenu(screen.getByTitle('/work/app'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Archive all' }))
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(archiveSession).toHaveBeenCalledWith(archived.id))
        await waitFor(() => expect(toasts).toEqual([]))
        update([other, archived])
        const row = container.querySelector<HTMLElement>(`[data-session-row-id="${archived.id}"]`)!
        fireEvent.contextMenu(within(row).getByRole('button', { name: /Archived chat/ }))
        expect(screen.getByRole('menuitem', { name: 'Reopen' })).toBeEnabled()
    })

    it.each(['reopen', 'status check'])('ignores a late %s failure after a project archive succeeds', async operation => {
        let rejectResponse!: (error: Error) => void
        const response = new Promise<never>((_resolve, reject) => { rejectResponse = reject })
        const reopenSession = vi.fn(() => operation === 'reopen' ? response : Promise.reject(new TypeError('Connection lost')))
        const getSession = vi.fn(() => response)
        const archiveSession = vi.fn(async () => {})
        const { client, update } = renderList([other, archived], { reopenSession, getSession, archiveSession }, other.id)
        startReopen()
        await waitFor(() => expect(reopenSession).toHaveBeenCalledOnce())
        if (operation === 'status check') {
            await waitFor(() => expect(toasts[0]?.action?.label).toBe('Check status'))
            act(() => toasts[0]?.action?.onClick())
            await waitFor(() => expect(getSession).toHaveBeenCalledOnce())
        }
        update([other, { ...archived, active: true }])
        fireEvent.contextMenu(screen.getByTitle('/work/app'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Archive all' }))
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(archiveSession).toHaveBeenCalledWith(archived.id))
        await waitFor(() => expect(client.isMutating()).toBe(1))
        update([other, archived])
        await act(async () => rejectResponse(new TypeError('Connection lost')))
        await waitFor(() => expect(client.isMutating()).toBe(0))
        expect(toasts).toEqual([])
        fireEvent.contextMenu(screen.getByRole('button', { name: /Archived chat/ }))
        expect(screen.getByRole('menuitem', { name: 'Reopen' })).toBeEnabled()
    })

    it('offers an explicit retry for offline PTY quarantine while keeping the menu on Check status', async () => {
        const reopenSession = vi.fn<() => ReturnType<ApiClient['reopenSession']>>()
            .mockRejectedValueOnce(new ApiError('HTTP 500', 500, 'resume_failed',
                '{"error":"PTY resume timed out and the child is still active"}'))
            .mockResolvedValueOnce({ ok: true, sessionId: archived.id, resumed: true })
        const getSession = vi.fn(async () => ({ session: { id: archived.id, active: false, metadata: {
            ptyResumeAttempt: { state: 'quarantined', machineId: 'runner', startedAt: 1 },
        } } } as Awaited<ReturnType<ApiClient['getSession']>>))
        const { onSelect } = renderList([other, archived], { reopenSession, getSession }, other.id)
        startReopen()
        await waitFor(() => expect(toasts[0]?.action?.label).toBe('Check status'))
        expect(toasts[0]?.secondaryAction).toBeUndefined()
        fireEvent.contextMenu(screen.getByRole('button', { name: /Archived chat/ }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Check status' }))
        await waitFor(() => expect(toasts[0]?.secondaryAction?.label).toBe('Retry'))
        expect(toasts[0]?.action?.label).toBe('Check status')
        expect(reopenSession).toHaveBeenCalledOnce()
        act(() => toasts[0]?.secondaryAction?.onClick())
        await waitFor(() => expect(toasts[0]?.title).toBe('Session reopened'))
        expect(getSession).toHaveBeenCalledOnce()
        expect(reopenSession).toHaveBeenCalledTimes(2)
        expect(onSelect).not.toHaveBeenCalled()
    })

    it('offers Retry after checks find a confirmed archive without a startup attempt', async () => {
        const reopenSession = vi.fn<() => ReturnType<ApiClient['reopenSession']>>()
            .mockRejectedValueOnce(new TypeError('Failed to fetch'))
            .mockResolvedValueOnce({ ok: true, sessionId: archived.id, resumed: true })
        const getSession = vi.fn<() => ReturnType<ApiClient['getSession']>>()
            .mockResolvedValueOnce({ session: { id: archived.id, active: false } } as Awaited<ReturnType<ApiClient['getSession']>>)
            .mockResolvedValueOnce({ session: { id: archived.id, active: false, metadata: {
                ...archived.metadata, codexResumePending: { machineId: 'runner', nativeSessionId: 'native-id' },
            } } } as Awaited<ReturnType<ApiClient['getSession']>>)
            .mockResolvedValueOnce({ session: { id: archived.id, active: false, metadata: archived.metadata } } as Awaited<ReturnType<ApiClient['getSession']>>)
        renderList([other, archived], { reopenSession, getSession }, other.id)
        startReopen()
        await waitFor(() => expect(toasts[0]?.action?.label).toBe('Check status'))
        act(() => toasts[0]?.action?.onClick())
        await waitFor(() => expect(toasts[0]?.body).toContain('The original session is offline'))
        act(() => toasts[0]?.action?.onClick())
        await waitFor(() => expect(toasts[0]?.body).toContain('Retrying can stop the previous runner process'))
        expect(toasts[0]?.secondaryAction?.label).toBe('Retry')
        expect(toasts[0]?.action?.label).toBe('Check status')
        act(() => toasts[0]?.action?.onClick())
        await waitFor(() => expect(toasts[0]?.action?.label).toBe('Retry'))
        expect(reopenSession).toHaveBeenCalledOnce()
        act(() => toasts[0]?.action?.onClick())
        await waitFor(() => expect(toasts[0]?.title).toBe('Session reopened'))
        expect(getSession).toHaveBeenCalledTimes(3)
        expect(reopenSession).toHaveBeenCalledTimes(2)
    })

    it.each(['response', 'draft transfer'])('does not announce a reopen after the replacement archives while awaiting the %s', async phase => {
        const target = makeSession({ id: 'archived-during-transfer' })
        let finishTransfer!: () => void
        let finishResponse!: (result: Awaited<ReturnType<ApiClient['reopenSession']>>) => void
        const response = new Promise<Awaited<ReturnType<ApiClient['reopenSession']>>>(resolve => { finishResponse = resolve })
        const transfer = vi.spyOn(composerDraft, 'transferReopenDraft')
            .mockReturnValue(new Promise<void>(resolve => { finishTransfer = resolve }))
        const reopenSession = vi.fn(() => response)
        const archiveSession = vi.fn(async () => {})
        const { client, container, onSelect } = renderList([other, archived, target], { reopenSession, archiveSession }, other.id)
        startReopen()
        const respond = () => finishResponse({ ok: true, sessionId: target.id, resumed: true })
        await waitFor(() => expect(reopenSession).toHaveBeenCalledOnce())
        if (phase === 'draft transfer') {
            await act(async () => respond())
            await waitFor(() => expect(transfer).toHaveBeenCalledOnce())
        }
        const targetRow = container.querySelector<HTMLElement>(`[data-session-row-id="${target.id}"]`)!
        fireEvent.click(within(targetRow).getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(toasts).toMatchObject([{ title: 'Session archived' }]))
        if (phase === 'response') await act(async () => respond())
        await waitFor(() => expect(transfer).toHaveBeenCalledExactlyOnceWith(archived.id, target.id, expect.any(Function)))
        await act(async () => finishTransfer())
        await waitFor(() => expect(client.isMutating()).toBe(0))
        expect(toasts).toMatchObject([{ title: 'Session archived' }])
        expect(toasts).toHaveLength(1)
        expect(screen.queryByText('Session reopened')).not.toBeInTheDocument()
        expect(onSelect).not.toHaveBeenCalled()
    })

    it.each([
        ['response', true], ['draft transfer', true], ['response', false],
    ])('reconciles a remote archive during the %s before announcing reopen (still archived: %s)', async (phase, stillArchived) => {
        const targetId = 'remotely-archived-replacement'
        let finishResponse!: (result: Awaited<ReturnType<ApiClient['reopenSession']>>) => void
        const reopenSession = vi.fn(() => new Promise<Awaited<ReturnType<ApiClient['reopenSession']>>>(resolve => { finishResponse = resolve }))
        let finishTransfer!: () => void
        const transfer = vi.spyOn(composerDraft, 'transferReopenDraft')
            .mockReturnValue(new Promise<void>(resolve => { finishTransfer = resolve }))
        const archivedTarget = { id: targetId, active: false, activeAt: 20, metadataVersion: 2,
            metadata: { path: '/work/app', host: 'runner', lifecycleState: 'archived' } } as Session
        const target = stillArchived ? archivedTarget : { ...archivedTarget,
            active: true, activeAt: 21, metadataVersion: 3, metadata: { path: '/work/app', host: 'runner', lifecycleState: 'running' as const } }
        const getSession = vi.fn(async () => ({ session: target }))
        const { client, onSelect } = renderList([other, archived], { reopenSession, getSession }, other.id)
        startReopen()
        await waitFor(() => expect(reopenSession).toHaveBeenCalledOnce())
        const respond = () => finishResponse({ ok: true, sessionId: targetId, resumed: true })
        if (phase === 'draft transfer') {
            await act(async () => respond())
            await waitFor(() => expect(transfer).toHaveBeenCalledOnce())
        }
        observeSessionDetail(client, targetId, { active: false, activeAt: 20, metadata: { version: 2, value: archivedTarget.metadata } })
        if (phase === 'response') await act(async () => respond())
        await waitFor(() => expect(transfer).toHaveBeenCalledExactlyOnceWith(archived.id, targetId, expect.any(Function)))
        await act(async () => finishTransfer())
        await waitFor(() => expect(client.isMutating()).toBe(0))
        if (stillArchived) {
            expect(screen.queryByText('Session reopened')).not.toBeInTheDocument()
            await waitFor(() => expect(toasts[0]).toMatchObject({
                title: 'Session is archived', sessionId: targetId, sessionLinkLabel: 'View session',
            }))
        } else {
            await waitFor(() => expect(toasts[0]).toMatchObject({ title: 'Session reopened', sessionId: targetId }))
        }
        expect(onSelect).not.toHaveBeenCalled()
        expect(getSession).toHaveBeenCalledExactlyOnceWith(targetId, { fresh: true, signal: expect.any(AbortSignal) })
    })

    it.each(['new archive', 'same archived row', 'deleted row', 'missing replacement in unchanged list'] as const)('uses the latest session list after a delayed reopen (%s)', async change => {
        const original = { ...archived, metadataVersion: 1, activeAt: 10,
            metadata: { path: '/work/app', host: 'runner', name: 'Archived chat', lifecycleState: 'archived' } }
        const targetId = change === 'missing replacement in unchanged list' ? 'missing-after-reopen' : archived.id
        const missing = change === 'deleted row' || change === 'missing replacement in unchanged list'
        const refreshed = change === 'new archive' ? { ...original, metadataVersion: 3, activeAt: 20 } : { ...original }
        let finishResponse!: (result: Awaited<ReturnType<ApiClient['reopenSession']>>) => void
        const reopenSession = vi.fn(() => new Promise<Awaited<ReturnType<ApiClient['reopenSession']>>>(resolve => { finishResponse = resolve }))
        const details: Session = { ...refreshed, namespace: 'default', seq: 0, createdAt: 0,
            agentState: null, thinkingAt: 0, modelReasoningEffort: null, serviceTier: null }
        const getSession = vi.fn(async () => {
            if (missing) throw new ApiError('Session not found', 404)
            return { session: details }
        })
        const { client, onSelect, update } = renderList([other, original], { reopenSession, getSession }, other.id)
        client.setQueryData(queryKeys.sessions, { sessions: [other, original] })
        startReopen()
        await waitFor(() => expect(reopenSession).toHaveBeenCalledOnce())
        // A REST refresh updates the list cache without a lifecycle mutation or SSE event.
        const sessions = change === 'deleted row' ? [other] : [other, refreshed]
        const listBeforeRefresh = client.getQueryData(queryKeys.sessions)
        client.setQueryData(queryKeys.sessions, { sessions })
        if (targetId !== archived.id) expect(client.getQueryData(queryKeys.sessions)).toBe(listBeforeRefresh)
        update(sessions)
        await act(async () => finishResponse({ ok: true, sessionId: targetId, resumed: true }))

        if (missing) {
            await waitFor(() => expect(toasts[0]).toMatchObject({ title: 'Reopen status unknown', action: { label: 'Check status' } }))
        } else {
            await waitFor(() => expect(toasts[0]).toMatchObject({
                title: change === 'new archive' ? 'Session is archived' : 'Session reopened', sessionId: archived.id,
            }))
        }
        if (change !== 'same archived row') {
            expect(getSession).toHaveBeenCalledExactlyOnceWith(targetId, { fresh: true, signal: expect.any(AbortSignal) })
        } else {
            expect(getSession).not.toHaveBeenCalled()
        }
        expect(client.getQueryData(queryKeys.sessions)).toEqual({ sessions })
        expect(onSelect).not.toHaveBeenCalled()
    })

    it.each(['sidebar', 'header'])('clears unresolved reopen feedback only after the %s confirms archive', async entry => {
        const live = { ...archived, active: true }
        const session = { ...live, namespace: 'default', seq: 0, createdAt: 0, agentState: null,
            thinkingAt: 0, modelReasoningEffort: null, serviceTier: null } as Session
        const reopenSession = vi.fn(async () => { throw new TypeError('Failed to fetch') })
        let confirmArchive!: () => void
        const archiveSession = vi.fn(() => new Promise<void>(resolve => { confirmArchive = resolve }))
        const { update, container } = renderList([other, archived], { reopenSession, archiveSession }, other.id, session)
        startReopen()
        await waitFor(() => expect(toasts).toMatchObject([{ action: { label: 'Check status' } }]))
        update([other, live])
        const row = container.querySelector<HTMLElement>(`[data-session-row-id="${archived.id}"]`)!
        if (entry === 'header') {
            fireEvent.click(within(screen.getByTestId('detail')).getByTitle('More actions'))
            fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }))
            fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }))
        } else {
            fireEvent.click(within(row).getByRole('button', { name: 'Archive' }))
        }
        await waitFor(() => expect(archiveSession).toHaveBeenCalledOnce())
        expect(toasts).toMatchObject([{ action: { label: 'Check status' } }])
        const oldCheck = toasts[0]?.action?.onClick
        await act(async () => confirmArchive())
        await waitFor(() => expect(toasts).toMatchObject([{ title: 'Session archived' }]))
        expect(toasts).toHaveLength(1)
        expect(within(row).queryByRole('button', { name: 'Check status' })).not.toBeInTheDocument()
        act(() => oldCheck?.())
        expect(toasts).toMatchObject([{ title: 'Session archived' }])
    })

    it('offers the new id explicitly and transfers its draft even if the source row disappeared', async () => {
        let confirm!: (result: { ok: true; sessionId: string; resumed: boolean }) => void
        const waiting = new Promise<{ ok: true; sessionId: string; resumed: boolean }>(resolve => { confirm = resolve })
        const target = makeSession({ id: 'reopened-chat' })
        const { onSelect, update } = renderList([other, archived], { reopenSession: () => waiting }, other.id)
        saveDraft(archived.id, 'Draft from the archived chat')
        try {
            startReopen()
            await screen.findByText('Reopening…')
            update([other, target])
            await act(async () => confirm({ ok: true, sessionId: target.id, resumed: true }))

            expect(onSelect).not.toHaveBeenCalled()
            await waitFor(() => expect(toasts).toMatchObject([{
                title: 'Session reopened', body: 'Archived chat', sessionId: target.id,
                action: { label: 'Enter session' },
            }]))
            expect(getDraft(target.id)).toBe('Draft from the archived chat')
            expect(onSelect).not.toHaveBeenCalled()
            act(() => toasts[0]?.action?.onClick())
            expect(onSelect).toHaveBeenCalledExactlyOnceWith(target.id)
        } finally {
            saveDraft(archived.id, '')
            saveDraft(target.id, '')
        }
    })

    it('clears notifications linking to the replacement when its archive is confirmed', async () => {
        const target = makeSession({ id: 'reopened-chat-to-archive' })
        const reopenSession = vi.fn(async () => ({ ok: true as const, sessionId: target.id, resumed: true }))
        const archiveSession = vi.fn(async () => {})
        const { container } = renderList([other, archived, target], { reopenSession, archiveSession }, other.id)
        startReopen()
        await waitFor(() => expect(toasts).toMatchObject([{
            id: `reopen:${archived.id}`, sessionId: target.id, title: 'Session reopened',
        }]))
        const targetRow = container.querySelector<HTMLElement>(`[data-session-row-id="${target.id}"]`)!
        fireEvent.click(within(targetRow).getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(toasts.map(toast => toast.title)).toEqual(['Session archived']))
        expect(archiveSession).toHaveBeenCalledExactlyOnceWith(target.id)
        expect(within(targetRow).queryByText('Session reopened')).not.toBeInTheDocument()
    })

    it('reports a visible failure next to the row and retries there', async () => {
        const reopenSession = vi.fn(async () => ({ ok: true as const, sessionId: archived.id, resumed: true }))
            .mockRejectedValueOnce(new ApiError('Runner offline', 503, 'no_machine_online', '{"error":"Runner offline"}'))
        const { container, onSelect } = renderList([other, archived], { reopenSession }, other.id)
        const row = screen.getByText('Archived chat').closest<HTMLElement>('[data-session-row-id]')!
        const viewport = container.querySelector<HTMLElement>('.session-list-scrollbar-left')!
        mockResultVisibility(row, viewport)
        vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 70, 320, 50))

        startReopen()
        expect(await within(row).findByRole('alert')).toHaveTextContent('Bring the HAPI runner online, then try again.')
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
        fireEvent.click(within(row).getByRole('button', { name: 'Retry' }))
        await waitFor(() => expect(reopenSession).toHaveBeenCalledTimes(2))
        expect(await within(row).findByText('Session reopened')).toBeVisible()
        expect(onSelect).not.toHaveBeenCalled()
    })

    it.each(['confirmed response', 'lost response', 'handoff to detail'])('keeps the viewport when active-first sorting moves the reopened row after %s', async outcome => {
        const reopenSession = vi.fn(async () => {
            if (outcome !== 'confirmed response') throw new TypeError('Connection lost')
            return { ok: true as const, sessionId: archived.id, resumed: true }
        })
        const later = makeSession({ id: 'later-chat', active: false, activeAt: -100_000 })
        const header: Session = {
            ...archived,
            namespace: 'default', seq: 0, createdAt: 0, agentState: null, thinkingAt: 0,
            modelReasoningEffort: null, serviceTier: null,
            metadata: { path: '/work/app', host: 'runner', name: 'Archived chat' },
        }
        const getSession = vi.fn(async () => ({ session: header }))
        const { container, onSelect, update } = renderList([other, archived, later], { reopenSession, getSession }, other.id,
            outcome === 'handoff to detail' ? header : undefined)
        const row = container.querySelector<HTMLElement>(`[data-session-row-id="${archived.id}"]`)!
        const viewport = container.querySelector<HTMLElement>('.session-list-scrollbar-left')!
        const currentRow = screen.getByRole('button', { name: /Title current-chat/ })
        const reopenedIsFirst = () => Boolean((container.querySelector(`[data-session-row-id="${archived.id}"]`)
            ?.compareDocumentPosition(currentRow) ?? 0) & Node.DOCUMENT_POSITION_FOLLOWING)
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            if (this === viewport) return new DOMRect(0, 0, 320, 200)
            const id = this.closest<HTMLElement>('[data-session-row-id]')?.dataset.sessionRowId
            if (id === archived.id) return new DOMRect(0, reopenedIsFirst() ? -70 : 60, 320, 50)
            if (id === other.id) return new DOMRect(0, reopenedIsFirst() ? 60 : 10, 320, 50)
            if (id === later.id) return new DOMRect(0, 125, 320, 50)
            return new DOMRect()
        })
        viewport.scrollTop = 120
        expect(reopenedIsFirst()).toBe(false)

        startReopen()
        expect(await within(row).findByText(outcome === 'confirmed response' ? 'Session reopened' : 'Reopen status unknown')).toBeVisible()
        if (outcome === 'handoff to detail') {
            const detail = within(screen.getByTestId('detail'))
            fireEvent.click(detail.getByTitle('More actions'))
            fireEvent.click(screen.getByRole('menuitem', { name: 'Check status' }))
            expect(await detail.findByRole('button', { name: 'Retry' })).toBeVisible()
            expect(within(row).queryByRole('button', { name: 'Check status' })).not.toBeInTheDocument()
        }
        update([other, { ...archived, active: true }, later])
        expect(viewport.scrollTop).toBe(170)
        expect(onSelect).not.toHaveBeenCalled()
        if (outcome === 'confirmed response') {
            await waitFor(() => expect(toasts).toMatchObject([{ title: 'Session reopened', sessionId: archived.id }]))
            act(() => toasts[0]?.action?.onClick())
            expect(onSelect).toHaveBeenCalledExactlyOnceWith(archived.id)
        } else if (outcome === 'lost response') {
            await waitFor(() => expect(toasts).toMatchObject([{ action: { label: 'Check status' } }]))
            expect(reopenSession).toHaveBeenCalledOnce()
        }
    })

    it('anchors to a surviving collapsed project header when an active project moves above it', async () => {
        let finishReopen!: (result: Awaited<ReturnType<ApiClient['reopenSession']>>) => void
        const response = new Promise<Awaited<ReturnType<ApiClient['reopenSession']>>>(resolve => { finishReopen = resolve })
        const reopenSession = vi.fn(() => response)
        const first = makeSession({ id: 'first-project', active: false, lastUserMessageAt: 30, hasConversationContent: true,
            metadata: { path: '/work/first' } })
        const second = makeSession({ id: 'second-project', active: false, lastUserMessageAt: 2, hasConversationContent: true,
            metadata: { path: '/work/second' } })
        const { container, update, onSelect } = renderList([first, second, archived], { reopenSession })
        const targetHeader = screen.getByTitle('/work/app')
        const firstHeader = screen.getByTitle('/work/first')
        const secondHeader = screen.getByTitle('/work/second')
        const viewport = container.querySelector<HTMLElement>('.session-list-scrollbar-left')!
        const targetGroup = targetHeader.closest('[data-session-scroll-anchor]')!
        const firstGroup = firstHeader.closest('[data-session-scroll-anchor]')!
        const secondGroup = secondHeader.closest('[data-session-scroll-anchor]')!
        const targetIsFirst = () => !!(targetGroup.compareDocumentPosition(firstGroup) & Node.DOCUMENT_POSITION_FOLLOWING)
        fireEvent.click(targetHeader)
        startReopen()
        await waitFor(() => expect(reopenSession).toHaveBeenCalledOnce())
        fireEvent.click(targetHeader)
        expect([firstHeader, secondHeader, targetHeader].every(header => header.getAttribute('aria-expanded') === 'false')).toBe(true)
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            if (this === viewport) return new DOMRect(0, 0, 320, 120)
            if (this === firstGroup) return new DOMRect(0, targetIsFirst() ? 50 : 20, 320, 30)
            if (this === secondGroup) return new DOMRect(0, 80, 320, 30)
            if (this === targetGroup) return new DOMRect(0, targetIsFirst() ? 20 : 50, 320, 30)
            return new DOMRect()
        })
        viewport.scrollTop = 120
        expect(targetIsFirst()).toBe(false)

        update([first, second, { ...archived, active: true }])
        expect(targetIsFirst()).toBe(true)
        expect(viewport.scrollTop).toBe(150)
        await act(async () => finishReopen({ ok: true, sessionId: archived.id, resumed: true }))
        expect(onSelect).not.toHaveBeenCalled()
    })

    it('checks the session instead of repeating a reopen with an unknown result', async () => {
        const reopenSession = vi.fn(async () => { throw new TypeError('Failed to fetch') })
        let confirm!: (session: Awaited<ReturnType<ApiClient['getSession']>>) => void
        const waiting = new Promise<Awaited<ReturnType<ApiClient['getSession']>>>(resolve => { confirm = resolve })
        const getSession = vi.fn(() => waiting)
        const { container, onSelect } = renderList([other, archived], { reopenSession, getSession }, other.id)
        const row = screen.getByText('Archived chat').closest<HTMLElement>('[data-session-row-id]')!
        const viewport = container.querySelector<HTMLElement>('.session-list-scrollbar-left')!
        mockResultVisibility(row, viewport)
        vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 70, 320, 50))

        startReopen()
        expect(await within(row).findByRole('alert')).toHaveTextContent('Reopen status unknown')
        const check = within(row).getByRole('button', { name: 'Check status' })
        check.focus()
        fireEvent.click(check)
        expect(check).toHaveAccessibleName('Checking status…')
        expect(check).toHaveAttribute('aria-disabled', 'true')
        expect(check).toHaveFocus()
        expect(within(row).getByRole('status')).toHaveTextContent('Checking status…')
        expect(within(row).queryByText('Check whether the session is online before trying again.')).not.toBeInTheDocument()
        fireEvent.click(check)
        await act(async () => confirm({ session: { id: archived.id, active: true } } as Awaited<ReturnType<ApiClient['getSession']>>))
        expect(await within(row).findByText('Session reopened')).toBeVisible()
        expect(getSession).toHaveBeenCalledExactlyOnceWith(archived.id, { fresh: true, signal: expect.any(AbortSignal) })
        expect(reopenSession).toHaveBeenCalledOnce()
        expect(onSelect).not.toHaveBeenCalled()
    })

    it.each([
        [200, ''], [200, '{"ok":'], [200, '{"ok":true}'], [503, '<html>Service unavailable</html>'],
        [503, JSON.stringify({ error: 'Service unavailable' })],
        [520, '<html>Web server returned an unknown error</html>'],
        [520, JSON.stringify({ error: 'Web server returned an unknown error' })], [524, 'Gateway timeout'],
        [500, JSON.stringify({ code: 'resume_failed', error: 'Codex resume startup is still unconfirmed' })],
        [500, JSON.stringify({ code: 'resume_failed', error: 'operation has timed out' })],
        [500, JSON.stringify({ code: 'resume_failed', error: 'Session failed to become active' })],
        [500, JSON.stringify({ code: 'resume_failed', error: 'Session webhook timeout for PID 1234 after 30000ms. Adjust HAPI_RUNNER_WEBHOOK_TIMEOUT_MS on the runner host and restart the runner to change this wait' })],
        [500, JSON.stringify({ code: 'resume_failed', error: 'Unexpected spawn result: undefined' })],
        [500, JSON.stringify({ code: 'resume_failed', error: 'Codex startup is still unconfirmed for PID 1234; the process remains tracked. Wait for the existing session instead of creating another, or stop it explicitly.' })],
    ])('checks the session after HTTP %i with body %j', async (status, body) => {
        const fetch = vi.fn(async (url: string, init?: RequestInit) => {
            if (url === '/api/features') return Response.json({ githubPrAwareness: { enabled: false } })
            if (init?.method === 'POST') return new Response(body, { status })
            return Response.json({ session: { ...archived, active: true } })
        })
        vi.stubGlobal('fetch', fetch)
        try {
            const { onSelect } = renderList([other, archived], new ApiClient('token'), other.id)
            startReopen()
            await waitFor(() => expect(toasts).toMatchObject([{
                title: 'Reopen status unknown', action: { label: 'Check status' },
            }]))
            act(() => toasts[0]?.action?.onClick())
            await waitFor(() => expect(toasts).toMatchObject([{ title: 'Session reopened', sessionId: archived.id }]))
            expect(fetch.mock.calls.filter(([url]) => url.startsWith('/api/sessions/'))
                .map(([url, init]) => [url.split('?')[0], init?.method ?? 'GET'])).toEqual([
                [`/api/sessions/${archived.id}/reopen`, 'POST'],
                [`/api/sessions/${archived.id}`, 'GET'],
            ])
            expect(onSelect).not.toHaveBeenCalled()
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('checks the session if the server sends error headers and the reopen response stream breaks', async () => {
        let disconnect!: () => void
        const fetch = vi.fn(async (url: string, init?: RequestInit) => {
            if (url === '/api/features') return Response.json({ githubPrAwareness: { enabled: false } })
            if (init?.method === 'POST') {
                const stream = new ReadableStream({ pull(controller) {
                    controller.enqueue(new TextEncoder().encode('{"code":"resume_failed",'))
                    return new Promise<void>(resolve => {
                        disconnect = () => { controller.error(new TypeError('Connection lost')); resolve() }
                    })
                } })
                return new Response(stream, { status: 500, headers: { 'content-type': 'application/json' } })
            }
            return Response.json({ session: { ...archived, active: true } })
        })
        vi.stubGlobal('fetch', fetch)
        try {
            renderList([other, archived], new ApiClient('token'), other.id)
            startReopen()
            await waitFor(() => expect(disconnect).toBeDefined())
            await act(async () => disconnect())
            await waitFor(() => expect(toasts).toMatchObject([{ title: 'Reopen status unknown', action: { label: 'Check status' } }]))
            act(() => toasts[0]?.action?.onClick())
            await waitFor(() => expect(toasts).toMatchObject([{ title: 'Session reopened', sessionId: archived.id }]))
            expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it.each(['headers', 'success body', 'error body'])('offers Check status when waiting for the reopen %s times out', async stall => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        let signal: AbortSignal | null | undefined
        const fetch = vi.fn(async (url: string, init?: RequestInit) => {
            if (url === '/api/features') return Response.json({ githubPrAwareness: { enabled: false } })
            if (init?.method === 'POST') {
                signal = init.signal
                if (stall === 'headers') return new Promise<Response>(() => {})
                return new Response(new ReadableStream({ start() {} }), { status: stall === 'success body' ? 200 : 500 })
            }
            return Response.json({ session: { ...archived, active: true } })
        })
        vi.stubGlobal('fetch', fetch)
        try {
            renderList([other, archived], new ApiClient('token'), other.id)
            startReopen()
            await vi.waitFor(() => expect(fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true))
            await act(async () => vi.advanceTimersByTimeAsync(120_000))
            expect(toasts).toEqual([])
            await act(async () => vi.advanceTimersByTimeAsync(60_000))
            await vi.waitFor(() => expect(toasts).toMatchObject([{
                title: 'Reopen status unknown', action: { label: 'Check status' },
            }]))
            expect(signal?.aborted).toBe(true)
            act(() => toasts[0]?.action?.onClick())
            await vi.waitFor(() => expect(toasts).toMatchObject([{ title: 'Session reopened', sessionId: archived.id }]))
            expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('replaces the checking toast when the check finds a replacement session', async () => {
        const reopenSession = vi.fn(async () => { throw new TypeError('Failed to fetch') })
        let confirm!: (session: Awaited<ReturnType<ApiClient['getSession']>>) => void
        const getSession = vi.fn(() => new Promise<Awaited<ReturnType<ApiClient['getSession']>>>(resolve => { confirm = resolve }))
        const { onSelect } = renderList([other, archived], { reopenSession, getSession }, other.id)

        startReopen()
        await waitFor(() => expect(toasts).toMatchObject([{ title: 'Reopen status unknown' }]))
        const toastId = toasts[0]!.id
        act(() => toasts[0]?.action?.onClick())
        expect(toasts).toMatchObject([{ id: toastId, title: 'Checking status…', body: 'Archived chat' }])
        await waitFor(() => expect(getSession).toHaveBeenCalledOnce())
        await act(async () => confirm({ session: { id: 'replacement', active: true } } as Awaited<ReturnType<ApiClient['getSession']>>))

        await waitFor(() => expect(toasts).toMatchObject([{ id: toastId, title: 'Session reopened', sessionId: 'replacement' }]))
        expect(onSelect).not.toHaveBeenCalled()
    })

    it('recovers the offline replacement draft after the source row disappears and the normal toast timeout passes', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const targetId = 'offline-survivor'
        const reopenSession = vi.fn(async () => { throw new TypeError('Failed to fetch') })
        const getSession = vi.fn(async () => ({ session: { id: targetId, active: false } } as Awaited<ReturnType<ApiClient['getSession']>>))
        const { onSelect, update } = renderList([other, archived], { reopenSession, getSession }, other.id)
        saveDraft(archived.id, 'Source draft')
        saveDraftAttachments(archived.id, [{ id: 'source-file', file: new File(['source'], 'source.txt') }])
        clearDraftAttachments(targetId)
        try {
            startReopen()
            await vi.waitFor(() => expect(toasts[0]?.action?.label).toBe('Check status'))
            const toastId = toasts[0]?.id
            update([other, makeSession({ id: targetId, active: false })])
            await act(async () => vi.advanceTimersByTimeAsync(7000))
            expect(toasts).toMatchObject([{ id: toastId, action: { label: 'Check status' } }])
            act(() => toasts[0]?.action?.onClick())
            await vi.waitFor(() => expect(toasts).toMatchObject([{
                title: 'Replacement session is offline', sessionId: targetId, sessionLinkLabel: 'View session',
            }]))
            expect(toasts[0]?.action).toBeUndefined()
            expect(getDraft(targetId)).toBe('Source draft')
            expect((await getDraftAttachments(targetId)).map(file => file.name)).toEqual(['source.txt'])
            expect(getDraft(archived.id)).toBe('')
            expect(onSelect).not.toHaveBeenCalled()
            expect(reopenSession).toHaveBeenCalledOnce()
            await act(async () => vi.advanceTimersByTimeAsync(7000))
            expect(toasts).toEqual([])
        } finally {
            vi.useRealTimers()
            saveDraft(archived.id, '')
            saveDraft(targetId, '')
            clearDraftAttachments(archived.id)
            clearDraftAttachments(targetId)
        }
    })

    it('publishes stored files to an open offline replacement and uploads only after activation', async () => {
        const targetId = 'open-offline-survivor'
        clearDraftAttachments(targetId)
        const reopenSession = vi.fn(async () => { throw new TypeError('Connection lost') })
        const getSession = vi.fn(async () => ({ session: { id: targetId, active: false } } as Awaited<ReturnType<ApiClient['getSession']>>))
        renderList([other, archived], { reopenSession, getSession }, targetId)
        const addAttachment = vi.fn(async (_file: File) => {})
        const composer = renderHook(({ active }) => useComposerDraft(targetId, '', [], active, vi.fn(), addAttachment),
            { initialProps: { active: false } })
        saveDraftAttachments(archived.id, [{ id: 'offline-file', file: new File(['source'], 'source.txt') }])
        try {
            await waitFor(() => expect(composer.result.current.complete).toBe(true))
            expect(composer.result.current.hasStoredAttachments).toBe(false)
            startReopen()
            await waitFor(() => expect(toasts[0]?.action?.label).toBe('Check status'))
            act(() => toasts[0]?.action?.onClick())
            await waitFor(() => expect(toasts[0]?.title).toBe('Replacement session is offline'))
            await waitFor(() => expect(composer.result.current.hasStoredAttachments).toBe(true))
            expect(addAttachment).not.toHaveBeenCalled()

            composer.rerender({ active: true })
            await waitFor(() => expect(addAttachment).toHaveBeenCalledOnce())
            expect(addAttachment.mock.calls[0]?.[0].name).toBe('source.txt')
        } finally {
            composer.unmount()
            clearDraftAttachments(archived.id)
            clearDraftAttachments(targetId)
        }
    })

    it.each([
        ['Pi', { piResumeAttempt: { state: 'resuming', machineId: 'runner', startedAt: 1 } }],
        ['Codex', { codexResumePending: { machineId: 'runner', nativeSessionId: 'native-id' } }],
    ] as const)('keeps status checkable when an active %s agent is still resuming', async (_agent, metadata) => {
        const reopenSession = vi.fn(async () => { throw new TypeError('Failed to fetch') })
        const getSession = vi.fn<() => ReturnType<ApiClient['getSession']>>()
            .mockResolvedValueOnce({ session: { id: archived.id, active: true, metadata } } as Awaited<ReturnType<ApiClient['getSession']>>)
            .mockResolvedValueOnce({ session: { id: archived.id, active: true } } as Awaited<ReturnType<ApiClient['getSession']>>)
        const { onSelect, update } = renderList([other, archived], { reopenSession, getSession }, other.id)

        startReopen()
        await waitFor(() => expect(toasts[0]?.action?.label).toBe('Check status'))
        update([other, { ...archived, active: true }])
        act(() => toasts[0]?.action?.onClick())
        await waitFor(() => expect(toasts[0]).toMatchObject({
            title: 'Reopen status unknown', body: expect.stringContaining('The runner is still processing the reopen'),
            action: { label: 'Check status' },
        }))
        act(() => toasts[0]?.action?.onClick())
        await waitFor(() => expect(toasts[0]?.title).toBe('Session reopened'))
        expect(getSession).toHaveBeenCalledTimes(2)
        expect(reopenSession).toHaveBeenCalledOnce()
        expect(onSelect).not.toHaveBeenCalled()
    })

    it.each(['', 'Source draft'])('keeps the replacement draft when recovering an uncertain reopen (source: %s)', async sourceDraft => {
        const targetId = 'draft-survivor'
        const reopenSession = vi.fn(async () => { throw new TypeError('Failed to fetch') })
        let confirm!: (result: Awaited<ReturnType<ApiClient['getSession']>>) => void
        const getSession = vi.fn(() => new Promise<Awaited<ReturnType<ApiClient['getSession']>>>(resolve => { confirm = resolve }))
        renderList([other, archived], { reopenSession, getSession }, other.id)
        try {
            saveDraft(archived.id, sourceDraft)
            saveDraftAttachments(archived.id, [{ id: 'source-file', file: new File(['source'], 'source.txt') }])
            startReopen()
            await waitFor(() => expect(toasts[0]?.title).toBe('Reopen status unknown'))
            saveDraft(targetId, 'Replacement draft')
            saveDraftAttachments(targetId, [{ id: 'target-file', file: new File(['target'], 'target.txt') }])
            act(() => toasts[0]?.action?.onClick())
            await waitFor(() => expect(getSession).toHaveBeenCalledOnce())
            await act(async () => confirm({ session: { id: targetId, active: true } } as Awaited<ReturnType<ApiClient['getSession']>>))

            await waitFor(() => expect(toasts[0]?.sessionId).toBe(targetId))
            expect(getDraft(targetId)).toBe(sourceDraft ? `Replacement draft\n\n${sourceDraft}` : 'Replacement draft')
            expect((await getDraftAttachments(targetId)).map(file => file.name)).toEqual(['target.txt', 'source.txt'])
            expect(getDraft(archived.id)).toBe('')
        } finally {
            saveDraft(archived.id, '')
            saveDraft(targetId, '')
            clearDraftAttachments(archived.id)
            clearDraftAttachments(targetId)
        }
    })

    it('merges the latest edits into an open replacement and reports success while an upload is pending', async () => {
        const targetId = 'open-survivor'
        const reopenSession = vi.fn(async () => { throw new TypeError('Failed to fetch') })
        let confirm!: (result: Awaited<ReturnType<ApiClient['getSession']>>) => void
        const getSession = vi.fn(() => new Promise<Awaited<ReturnType<ApiClient['getSession']>>>(resolve => { confirm = resolve }))
        renderList([other, archived], { reopenSession, getSession }, other.id)
        const ownedFile = { id: 'open-target-file', file: new File(['target'], 'target.txt') }
        const setText = vi.fn()
        let finishUpload!: () => void
        const upload = new Promise<void>(resolve => { finishUpload = resolve })
        const addAttachment = vi.fn((_file: File) => upload)
        const composer = renderHook(({ text }) => useComposerDraft(targetId, text, [ownedFile], true, setText, addAttachment),
            { initialProps: { text: 'First target draft' } })
        try {
            await waitFor(() => expect(composer.result.current.complete).toBe(true))
            saveDraft(archived.id, 'Source draft')
            saveDraftAttachments(archived.id, [{ id: 'open-source-file', file: new File(['source'], 'source.txt') }])
            saveDraftAttachments(targetId, [ownedFile])
            startReopen()
            await waitFor(() => expect(toasts[0]?.title).toBe('Reopen status unknown'))
            act(() => toasts[0]?.action?.onClick())
            await waitFor(() => expect(getSession).toHaveBeenCalledOnce())
            composer.rerender({ text: 'Edited during status check' })
            await act(async () => confirm({ session: { id: targetId, active: true } } as Awaited<ReturnType<ApiClient['getSession']>>))

            await waitFor(() => expect(toasts[0]?.sessionId).toBe(targetId))
            expect(setText).toHaveBeenCalledExactlyOnceWith('Edited during status check\n\nSource draft')
            expect(getLiveComposerDraft(targetId)?.getText()).toBe('Edited during status check\n\nSource draft')
            expect(addAttachment).toHaveBeenCalledOnce()
            expect(addAttachment.mock.calls[0]?.[0]).toMatchObject({ name: 'source.txt' })
        } finally {
            await act(async () => finishUpload())
            composer.unmount()
            saveDraft(archived.id, '')
            saveDraft(targetId, '')
            clearDraftAttachments(archived.id)
            clearDraftAttachments(targetId)
        }
    })

    it('can check again after a failed read without repeating the reopen request', async () => {
        const reopenSession = vi.fn(async () => { throw new TypeError('Failed to fetch') })
        const getSession = vi.fn(async () => { throw new ApiError('Service unavailable', 503) })
        renderList([other, archived], { reopenSession, getSession }, other.id)
        startReopen()
        const check = await screen.findByRole('button', { name: 'Check status' })
        fireEvent.click(check)
        await waitFor(() => expect(getSession).toHaveBeenCalledOnce())
        const checkAgain = await screen.findByRole('button', { name: 'Check status' })
        await waitFor(() => expect(checkAgain).not.toHaveAttribute('aria-disabled', 'true'))
        expect(screen.getByRole('alert')).toHaveTextContent('Wait a moment, then check the status again.')
        fireEvent.click(checkAgain)
        await waitFor(() => expect(getSession).toHaveBeenCalledTimes(2))
        expect(reopenSession).toHaveBeenCalledOnce()
    })

    it('localizes missing resume information and does not offer a retry', async () => {
        localStorage.setItem('hapi-lang', 'zh-CN')
        try {
            const reopenSession = vi.fn(async () => {
                throw new ApiError('HTTP 422', 422, undefined, '{"error":"Cursor session ID missing","missing":["cursorSessionId"]}')
            })
            renderList([other, archived], { reopenSession }, other.id)
            const row = screen.getByText('Archived chat').closest<HTMLElement>('[data-session-row-id]')!
            fireEvent.contextMenu(within(row).getByRole('button', { name: /Archived chat/ }))
            fireEvent.click(screen.getByRole('menuitem', { name: '重新打开' }))
            const result = await within(row).findByRole('alert')
            expect(result).toHaveTextContent('此会话缺少恢复所需的信息。你仍可以查看聊天记录，或新建会话继续工作。')
            expect(result).not.toHaveTextContent('cursorSessionId')
            expect(within(row).queryByRole('button', { name: '重试' })).not.toBeInTheDocument()
        } finally {
            localStorage.removeItem('hapi-lang')
        }
    })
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
