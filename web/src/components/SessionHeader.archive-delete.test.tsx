import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionHeader } from './SessionHeader'
import { ToastProvider, useToast, type Toast } from '@/lib/toast-context'
import { I18nProvider } from '@/lib/i18n-context'
import type { Session } from '@/types/api'
import type { ApiClient } from '@/api/client'
import * as composerDraft from '@/hooks/useComposerDraft'

afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks() })

it('shows reopen in progress in both headers and allows retry after failure', async () => {
    let failReopen!: (error: Error) => void
    const firstReopen = new Promise<never>((_resolve, reject) => { failReopen = reject })
    const reopenSession = vi.fn()
        .mockReturnValueOnce(firstReopen)
        .mockResolvedValueOnce({ ok: true, sessionId: 'reopen-progress', resumed: true })
    const api = { reopenSession, getMachines: vi.fn(async () => ({ machines: [] })),
        getScratchlist: vi.fn(async () => ({ entries: [] })) } as unknown as ApiClient
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const session: Session = { id: 'reopen-progress', namespace: 'default', seq: 0, createdAt: 0, updatedAt: 0,
        active: false, activeAt: 0, metadata: { flavor: 'codex', path: '/repo', host: 'test' }, metadataVersion: 0,
        agentState: null, agentStateVersion: 0, thinking: false, thinkingAt: 0, model: null,
        modelReasoningEffort: null, effort: null, serviceTier: null }
    render(<QueryClientProvider client={client}><ToastProvider><I18nProvider>
        <div data-testid="initiating-header"><SessionHeader session={session} api={api} onBack={vi.fn()} /></div>
        <div data-testid="observing-header"><SessionHeader session={session} api={api} onBack={vi.fn()} /></div>
    </I18nProvider></ToastProvider></QueryClientProvider>)
    const initiator = within(screen.getByTestId('initiating-header'))
    const observer = within(screen.getByTestId('observing-header'))

    fireEvent.click(initiator.getByTitle('More actions'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reopen' }))
    await waitFor(() => expect(initiator.getByText('Reopening…')).toBeVisible())
    expect(observer.getByText('Reopening…')).toBeVisible()

    fireEvent.click(observer.getByTitle('More actions'))
    const pendingAction = screen.getByRole('menuitem', { name: 'Reopening…' })
    expect(pendingAction).toBeDisabled()
    fireEvent.click(pendingAction)
    expect(reopenSession).toHaveBeenCalledOnce()

    await act(async () => failReopen(new Error('Runner unavailable')))
    await waitFor(() => expect(observer.queryByText('Reopening…')).not.toBeInTheDocument())
    expect(await initiator.findByRole('alert')).toHaveTextContent('Wait a moment, then try reopening again.')
    fireEvent.click(initiator.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(reopenSession).toHaveBeenCalledTimes(2))
    expect(await initiator.findByText('Session reopened')).toBeVisible()
})

it('waits for archive confirmation before allowing an explicitly confirmed delete', async () => {
    let finishArchive!: () => void
    const archivePromise = new Promise<void>(resolve => { finishArchive = resolve })
    const archiveSession = vi.fn(() => archivePromise)
    let finishDelete!: () => void
    const deletePromise = new Promise<void>(resolve => { finishDelete = resolve })
    const deleteSession = vi.fn(() => deletePromise)
    const api = { archiveSession, deleteSession, getMachines: vi.fn(async () => ({ machines: [] })),
        getScratchlist: vi.fn(async () => ({ entries: [] })) } as unknown as ApiClient
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const session: Session = { id: 'archive-delete-test', namespace: 'default', seq: 0, createdAt: 0, updatedAt: 0,
        active: true, activeAt: 0, metadata: { flavor: 'codex', path: '/repo', host: 'test' }, metadataVersion: 0,
        agentState: null, agentStateVersion: 0, thinking: false, thinkingAt: 0, model: null,
        modelReasoningEffort: null, effort: null, serviceTier: null }
    const view = (active: boolean) => <QueryClientProvider client={client}><ToastProvider><I18nProvider>
        <SessionHeader session={{ ...session, active }} api={api} onBack={vi.fn()} />
    </I18nProvider></ToastProvider></QueryClientProvider>
    const rendered = render(view(true))
    fireEvent.click(screen.getByTitle('More actions'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }))
    await waitFor(() => expect(archiveSession).toHaveBeenCalledOnce())
    rendered.rerender(view(false))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirming cleanup…' })).toBeVisible())
    fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: 'Close' })[0]!)
    fireEvent.click(screen.getByTitle('More actions'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByRole('button', { name: 'Waiting for archive to finish…' })).toBeDisabled()
    expect(within(dialog).getByText('Archiving is still in progress. Wait for it to finish, then confirm deletion.')).toBeVisible()
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeEnabled()
    expect(within(dialog).queryByRole('button', { name: 'Deleting…' })).not.toBeInTheDocument()
    expect(deleteSession).not.toHaveBeenCalled()
    await act(async () => finishArchive())
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Delete' })).toBeEnabled())
    expect(deleteSession).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(deleteSession).toHaveBeenCalledOnce())
    expect(within(dialog).getByRole('button', { name: 'Deleting…' })).toBeDisabled()
    await act(async () => finishDelete())
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
})

it('reopens the archived session from its notice after the operator switches chats', async () => {
    let finishArchive!: () => void
    const archiveSession = vi.fn(() => new Promise<void>(resolve => { finishArchive = resolve }))
    const reopenSession = vi.fn(async () => ({ ok: true, sessionId: 'replacement', resumed: true }))
    const api = { archiveSession, reopenSession, getMachines: vi.fn(async () => ({ machines: [] })),
        getScratchlist: vi.fn(async () => ({ entries: [] })) } as unknown as ApiClient
    const session: Session = { id: 'original', namespace: 'default', seq: 0, createdAt: 0, updatedAt: 0,
        active: true, activeAt: 0, metadata: { flavor: 'codex', path: '/repo', host: 'test', name: 'Original chat' }, metadataVersion: 0,
        agentState: null, agentStateVersion: 0, thinking: false, thinkingAt: 0, model: null,
        modelReasoningEffort: null, effort: null, serviceTier: null }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const navigate = vi.fn()
    let toasts: Toast[] = []
    function ToastProbe() {
        toasts = useToast().toasts
        return null
    }
    const view = (current: Session) => <QueryClientProvider client={client}><ToastProvider><I18nProvider>
        <SessionHeader key={current.id} session={current} api={api} onBack={vi.fn()} onSessionReopened={navigate} />
        <ToastProbe />
    </I18nProvider></ToastProvider></QueryClientProvider>
    const rendered = render(view(session))
    fireEvent.click(screen.getByTitle('More actions'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }))
    await waitFor(() => expect(archiveSession).toHaveBeenCalledExactlyOnceWith('original'))
    rendered.rerender(view({ ...session, id: 'other' }))
    expect(toasts).toHaveLength(0)
    await act(async () => finishArchive())
    expect(toasts).toMatchObject([{ title: 'Session archived', body: 'Original chat', action: { label: 'Reopen' } }])
    act(() => toasts[0]?.action?.onClick())
    await waitFor(() => expect(reopenSession).toHaveBeenCalledExactlyOnceWith('original'))
    await waitFor(() => expect(toasts).toEqual(expect.arrayContaining([expect.objectContaining({
        title: 'Session reopened', sessionId: 'replacement',
    })])))
    expect(navigate).not.toHaveBeenCalled()
})

it.each([true, false])('keeps replacement recovery consistent with its entry point (from detail: %s)', async fromDetail => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const original: Session = { id: 'original', namespace: 'default', seq: 0, createdAt: 0, updatedAt: 0,
        active: fromDetail ? false : true, activeAt: 0, metadata: { flavor: 'codex', path: '/repo', host: 'test', name: 'Original chat' }, metadataVersion: 0,
        agentState: null, agentStateVersion: 0, thinking: false, thinkingAt: 0, model: null,
        modelReasoningEffort: null, effort: null, serviceTier: null }
    const archiveSession = vi.fn(async () => {})
    const reopenSession = vi.fn(async () => { throw new TypeError('Connection lost') })
    let finishCheck!: (result: { session: Session }) => void
    const getSession = vi.fn(() => new Promise<{ session: Session }>(resolve => { finishCheck = resolve }))
    const api = { archiveSession, reopenSession, getSession, getMachines: vi.fn(async () => ({ machines: [] })),
        getScratchlist: vi.fn(async () => ({ entries: [] })) } as unknown as ApiClient
    const navigate = vi.fn()
    let toasts: Toast[] = []
    function ToastProbe() {
        toasts = useToast().toasts
        return null
    }
    const view = (session: Session) => <QueryClientProvider client={client}><ToastProvider><I18nProvider>
        <div data-testid="initiator"><SessionHeader session={session} api={api} onBack={vi.fn()} onSessionReopened={navigate} /></div>
        <div data-testid="observer"><SessionHeader session={{ ...session, active: false }} api={api} onBack={vi.fn()} /></div>
        <ToastProbe />
    </I18nProvider></ToastProvider></QueryClientProvider>
    const rendered = render(view(original))
    const initiator = within(screen.getByTestId('initiator'))
    const observer = within(screen.getByTestId('observer'))
    fireEvent.click(initiator.getByTitle('More actions'))
    fireEvent.click(screen.getByRole('menuitem', { name: fromDetail ? 'Reopen' : 'Archive' }))
    if (!fromDetail) {
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(toasts).toMatchObject([{ title: 'Session archived' }]))
        rendered.rerender(view({ ...original, active: false }))
        act(() => toasts[0]?.action?.onClick())
    }
    expect(await initiator.findByRole('button', { name: 'Check status' })).toBeVisible()
    fireEvent.click(initiator.getByTitle('More actions'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Check status' }))
    await waitFor(() => expect(getSession).toHaveBeenCalledExactlyOnceWith('original', { fresh: true, signal: expect.any(AbortSignal) }))

    fireEvent.click(observer.getByTitle('More actions'))
    expect(screen.getByRole('menuitem', { name: 'Check status' })).toBeDisabled()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Check status' }))
    expect(reopenSession).toHaveBeenCalledOnce()
    expect(getSession).toHaveBeenCalledOnce()

    await act(async () => finishCheck({ session: { ...original, id: 'replacement', active: true } }))
    await waitFor(() => expect(toasts).toEqual(expect.arrayContaining([expect.objectContaining({
        title: 'Session reopened', sessionId: 'replacement',
    })])))
    if (fromDetail) expect(navigate).toHaveBeenCalledExactlyOnceWith('replacement')
    else expect(navigate).not.toHaveBeenCalled()
})

it.each([false, true])('links to the stopped replacement after moving the draft (archived: %s)', async archived => {
    const session = { id: 'header-offline-source', active: false, metadata: { path: '/repo', host: 'test', name: 'Original' } } as Session
    const transfer = vi.spyOn(composerDraft, 'transferReopenDraft').mockResolvedValue(undefined)
    const reopenSession = vi.fn(async () => { throw new TypeError('Connection lost') })
    const getSession = vi.fn(async () => ({ session: { ...session, id: 'header-offline-target', metadata: {
        path: '/repo', host: 'test', lifecycleState: archived ? 'archived' : undefined,
    } } }))
    const api = { reopenSession, getSession } as unknown as ApiClient
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const navigate = vi.fn()
    let toasts: Toast[] = []
    function ToastProbe() {
        toasts = useToast().toasts
        return null
    }
    render(<QueryClientProvider client={client}><ToastProvider><I18nProvider>
        <SessionHeader session={session} api={api} onBack={vi.fn()} onSessionReopened={navigate} />
        <ToastProbe />
    </I18nProvider></ToastProvider></QueryClientProvider>)
    fireEvent.click(screen.getByTitle('More actions'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reopen' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Check status' }))
    await waitFor(() => expect(toasts).toMatchObject([{
        title: archived ? 'Session is archived' : 'Replacement session is offline',
        sessionId: 'header-offline-target', sessionLinkLabel: 'View session',
    }]))
    expect(transfer).toHaveBeenCalledExactlyOnceWith('header-offline-source', 'header-offline-target', expect.any(Function))
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    expect(navigate).not.toHaveBeenCalled()
    expect(reopenSession).toHaveBeenCalledOnce()
})

it('keeps Check status available after leaving a detail page with an unconfirmed reopen', async () => {
    const session = { id: 'header-unconfirmed', active: false, metadata: { path: '/repo', host: 'test' } } as Session
    const reopenSession = vi.fn(async () => { throw new TypeError('Connection lost') })
    const getSession = vi.fn(async () => ({ session: { ...session, active: true } }))
    const api = { reopenSession, getSession } as unknown as ApiClient
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    let toasts: Toast[] = []
    function ToastProbe() {
        toasts = useToast().toasts
        return null
    }
    const view = (showDetail: boolean) => <QueryClientProvider client={client}><ToastProvider><I18nProvider>
        {showDetail ? <SessionHeader session={session} api={api} onBack={vi.fn()} /> : null}
        <ToastProbe />
    </I18nProvider></ToastProvider></QueryClientProvider>
    const { rerender } = render(view(true))
    fireEvent.click(screen.getByTitle('More actions'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reopen' }))
    expect(await screen.findByRole('button', { name: 'Check status' })).toBeVisible()
    expect(toasts).toEqual([])
    rerender(view(false))
    expect(toasts).toMatchObject([{ title: 'Reopen status unknown', action: { label: 'Check status' },
        reopenFeedback: { key: session.id, unconfirmed: true } }])
    act(() => toasts[0]?.action?.onClick())
    await waitFor(() => expect(toasts).toMatchObject([{ title: 'Session reopened', sessionId: session.id }]))
    expect(getSession).toHaveBeenCalledOnce()
    expect(reopenSession).toHaveBeenCalledOnce()
})

it.each([
    ['ptyResumeAttempt', 'resuming', true, false, 'The runner is still processing the reopen'],
    ['piResumeAttempt', 'terminating', false, true, 'Retrying can stop the previous runner process'],
    ['piResumeAttempt', 'quarantined', true, false, 'The runner could not clean up the previous reopen attempt'],
    ['ptyResumeAttempt', 'quarantined', true, false, 'The runner could not clean up the previous reopen attempt'],
    ['ptyResumeAttempt', 'quarantined', false, true, 'Retrying can stop the previous runner process'],
] as const)('keeps detail recovery available for %s in state %s with active=%s', async (attemptKey, state, active, canRetry, message) => {
    const session = { id: 'header-unready', active: false, metadata: { path: '/repo', host: 'test' } } as Session
    const reopenSession = vi.fn<() => ReturnType<ApiClient['reopenSession']>>()
        .mockRejectedValueOnce(new TypeError('Connection lost'))
        .mockResolvedValueOnce({ ok: true, sessionId: session.id, resumed: true })
    const getSession = vi.fn(async () => ({ session: { ...session, active, metadata: {
        ...session.metadata, [attemptKey]: { state, machineId: 'runner', startedAt: 1 },
    } } }))
    const api = { reopenSession, getSession } as unknown as ApiClient
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<QueryClientProvider client={client}><ToastProvider><I18nProvider>
        <SessionHeader session={session} api={api} onBack={vi.fn()} />
    </I18nProvider></ToastProvider></QueryClientProvider>)
    fireEvent.click(screen.getByTitle('More actions'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reopen' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Check status' }))
    expect(await screen.findByText(message, { exact: false })).toBeVisible()
    expect(screen.queryByText('Session reopened')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Check status' })).toBeEnabled()
    expect(getSession).toHaveBeenCalledOnce()
    expect(reopenSession).toHaveBeenCalledOnce()
    if (canRetry) {
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
        expect(await screen.findByText('Session reopened')).toBeVisible()
        expect(reopenSession).toHaveBeenCalledTimes(2)
    } else {
        expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    }
})

it.each([true, false])('waits for draft transfer and only follows a replacement if still viewing the source (%s)', async staysOnSource => {
    let finishTransfer!: () => void
    const transfer = vi.spyOn(composerDraft, 'transferReopenDraft')
        .mockReturnValue(new Promise<void>(resolve => { finishTransfer = resolve }))
    const reopenSession = vi.fn(async () => ({ ok: true, sessionId: 'replacement', resumed: true }))
    const api = { reopenSession, getMachines: vi.fn(async () => ({ machines: [] })),
        getScratchlist: vi.fn(async () => ({ entries: [] })) } as unknown as ApiClient
    const session: Session = { id: 'original', namespace: 'default', seq: 0, createdAt: 0, updatedAt: 0,
        active: false, activeAt: 0, metadata: { flavor: 'codex', path: '/repo', host: 'test' }, metadataVersion: 0,
        agentState: null, agentStateVersion: 0, thinking: false, thinkingAt: 0, model: null,
        modelReasoningEffort: null, effort: null, serviceTier: null }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const navigate = vi.fn()
    let toasts: Toast[] = []
    function ToastProbe() {
        toasts = useToast().toasts
        return null
    }
    const view = (current: Session) => <QueryClientProvider client={client}><ToastProvider><I18nProvider>
        <SessionHeader key={current.id} session={current} api={api} onBack={vi.fn()} onSessionReopened={navigate} />
        <ToastProbe />
    </I18nProvider></ToastProvider></QueryClientProvider>
    const rendered = render(view(session))
    fireEvent.click(screen.getByTitle('More actions'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reopen' }))
    await waitFor(() => expect(transfer).toHaveBeenCalledExactlyOnceWith('original', 'replacement', expect.any(Function)))
    expect(navigate).not.toHaveBeenCalled()
    if (!staysOnSource) rendered.rerender(view({ ...session, id: 'other' }))
    await act(async () => finishTransfer())
    expect(toasts).toMatchObject([{ title: 'Session reopened', sessionId: 'replacement' }])
    if (staysOnSource) expect(navigate).toHaveBeenCalledExactlyOnceWith('replacement')
    else expect(navigate).not.toHaveBeenCalled()
})
