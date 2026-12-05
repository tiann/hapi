import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ApiError, ApiTimeoutError } from '@/api/client'
import type { ApiClient } from '@/api/client'
import { en } from '@/lib/locales'
import { SessionChat } from './SessionChat'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { ToastContainer } from './ToastContainer'
import type { Session } from '@/types/api'

vi.mock('@tanstack/react-router', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    useNavigate: () => async () => {}
}))

type ComposerProps = { onModelChange?: (model: unknown) => Promise<void> }

const state = vi.hoisted(() => ({ captured: null as ComposerProps | null }))

// The composer is where a model is picked; only its change handler is of interest here.
vi.mock('@/components/AssistantChat/HappyComposer', () => ({
    HappyComposer: (props: ComposerProps) => {
        state.captured = props
        return null
    }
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

const ok = (extra: Record<string, unknown> = {}) => ({ success: true, ...extra })

const api = {
    getSessionClaudeModels: vi.fn(async () => ok({ availableModels: ['model-a', 'model-b'] })),
    setModel: vi.fn(),
    setModelReasoningEffort: vi.fn(),
    fetchTranscriptionProviders: vi.fn(async () => []),
} as unknown as ApiClient

const session = {
    id: 'ses-change-failed',
    active: true,
    thinking: false,
    activeTurnStartedAt: null,
    metadata: { flavor: 'claude' },
    agentState: { controlledByUser: false, requests: {}, completedRequests: {} },
} as unknown as Session

function renderChat() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } })
    const onRefresh = vi.fn(async () => {})
    render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <ToastProvider>
                    <SessionChat
                        api={api}
                        session={session}
                        messages={[]}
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
                        onRefresh={onRefresh}
                        onLoadMore={async () => 'terminal-stop' as never}
                        onCancelLoadMore={() => {}}
                        onSend={async () => false}
                        onViewModeChange={() => {}}
                        onJumpToTail={() => {}}
                    />
                    <ToastContainer />
                </ToastProvider>
            </I18nProvider>
        </QueryClientProvider>
    )
    return { onRefresh }
}

afterEach(() => {
    cleanup()
    state.captured = null
    vi.mocked(api.setModel).mockReset()
})

describe('SessionChat when the hub did not confirm a change of model', () => {
    it('says so in a toast, in the page\'s words, asks for the session again, and offers to try again', async () => {
        vi.mocked(api.setModel).mockRejectedValueOnce(new ApiTimeoutError('POST', 30_000))
        const { onRefresh } = renderChat()
        await waitFor(() => expect(state.captured?.onModelChange).toBeTypeOf('function'))

        await act(async () => {
            await state.captured!.onModelChange!('model-b')
        })

        expect(await screen.findByText(en['session.configChange.unconfirmed'])).toBeInTheDocument()
        expect(screen.getByText(en['request.noAnswer']?.replace('{seconds}', '30') ?? '')).toBeInTheDocument()
        expect(screen.queryByText(/No answer from the hub/)).not.toBeInTheDocument()
        // A change whose answer was lost may have been made: the picker is to show the session as it stands.
        expect(onRefresh).toHaveBeenCalled()

        vi.mocked(api.setModel).mockResolvedValueOnce(undefined)
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
        })
        await waitFor(() => expect(api.setModel).toHaveBeenCalledTimes(2))
        // Asked again for the same model.
        expect(vi.mocked(api.setModel).mock.calls[1]?.slice(0, 2)).toEqual(vi.mocked(api.setModel).mock.calls[0]?.slice(0, 2))
        expect(vi.mocked(api.setModel).mock.calls[1]?.[1]).toBe('model-b')
    })

    it('keeps the hub\'s own sentence when it refused the change', async () => {
        vi.mocked(api.setModel).mockRejectedValueOnce(new Error('Session is inactive'))
        renderChat()
        await waitFor(() => expect(state.captured?.onModelChange).toBeTypeOf('function'))

        await act(async () => {
            await state.captured!.onModelChange!('model-b')
        })

        expect(await screen.findByText(en['session.configChange.unconfirmed'])).toBeInTheDocument()
        expect(screen.getByText('Session is inactive')).toBeInTheDocument()
    })

    it('says the page\'s sentence with the status when the hub gave nothing to read', async () => {
        // An error page a proxy put in the way is not shown; a bare "operation failed" would say too little.
        const html = '<html><body>Proxy error page</body></html>'
        vi.mocked(api.setModel).mockRejectedValueOnce(new ApiError(`HTTP 502 Bad Gateway: ${html}`, 502, undefined, html))
        renderChat()
        await waitFor(() => expect(state.captured?.onModelChange).toBeTypeOf('function'))

        await act(async () => {
            await state.captured!.onModelChange!('model-b')
        })

        expect(await screen.findByText(en['session.configChange.unconfirmed'])).toBeInTheDocument()
        expect(screen.getByText(`${en['dialog.error.default']} (HTTP 502)`)).toBeInTheDocument()
        expect(screen.queryByText(/Proxy error page/)).not.toBeInTheDocument()
    })
})
