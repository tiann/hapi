import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionHeader } from './SessionHeader'
import { ToastProvider } from '@/lib/toast-context'
import { I18nProvider } from '@/lib/i18n-context'
import { setComposerDraftScope } from '@/lib/composerDraftScope'
import type { Session } from '@/types/api'
import type { ApiClient } from '@/api/client'

afterEach(() => { cleanup(); localStorage.clear(); setComposerDraftScope('') })

it('hands the reopening account draft scope to the caller when sign-out lands before the hub answers', async () => {
    const scope = 'http://hub.test\u0000alice'
    setComposerDraftScope(scope)
    let answer!: (value: { ok: true; sessionId: string; resumed: boolean }) => void
    const reopenSession = vi.fn(() => new Promise<{ ok: true; sessionId: string; resumed: boolean }>((resolve) => { answer = resolve }))
    const api = { reopenSession, getMachines: vi.fn(async () => ({ machines: [] })),
        getScratchlist: vi.fn(async () => ({ entries: [] })) } as unknown as ApiClient
    const session: Session = { id: 'reopen-scope-test', namespace: 'default', seq: 0, createdAt: 0, updatedAt: 0,
        active: false, activeAt: 0, metadata: { flavor: 'codex', path: '/repo', host: 'test' }, metadataVersion: 0,
        agentState: null, agentStateVersion: 0, thinking: false, thinkingAt: 0, model: null,
        modelReasoningEffort: null, effort: null, serviceTier: null }
    const onSessionReopened = vi.fn()
    render(<QueryClientProvider client={new QueryClient()}><ToastProvider><I18nProvider>
        <SessionHeader session={session} api={api} onBack={vi.fn()} onSessionReopened={onSessionReopened} />
    </I18nProvider></ToastProvider></QueryClientProvider>)

    fireEvent.click(screen.getByTitle('More actions'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reopen' }))
    await waitFor(() => expect(reopenSession).toHaveBeenCalled())

    setComposerDraftScope('')
    await act(async () => answer({ ok: true, sessionId: 'revived', resumed: true }))

    await waitFor(() => expect(onSessionReopened).toHaveBeenCalledWith('revived', scope))
})
