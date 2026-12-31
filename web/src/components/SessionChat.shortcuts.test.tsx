import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { setChatShortcuts } from '@/hooks/useChatShortcuts'
import { DEFAULT_CHAT_SHORTCUTS } from '@/lib/chatShortcuts'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import type { DecryptedMessage, Session } from '@/types/api'
import { SessionChat } from './SessionChat'

const cachedTailFirstFrameProps = { cachedTailFirstFrame: false }

vi.mock('@tanstack/react-router', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    useNavigate: () => async () => {},
}))

if (typeof Element.prototype.scrollTo !== 'function') {
    Element.prototype.scrollTo = function scrollTo() {}
}

afterEach(() => {
    cleanup()
    setChatShortcuts(DEFAULT_CHAT_SHORTCUTS)
    vi.unstubAllGlobals()
})

it('cycles DSH reasoning effort from the value applied to the session', async () => {
    vi.stubGlobal('ResizeObserver', class {
        observe() {}
        unobserve() {}
        disconnect() {}
    })
    setChatShortcuts({ ...DEFAULT_CHAT_SHORTCUTS, effort: 'alt+e' })
    const setModelReasoningEffort = vi.fn<(id: string, effort: string | null) => Promise<void>>().mockResolvedValue(undefined)
    const api = {
        setModelReasoningEffort,
        getSessionDshModels: vi.fn(async () => ({ success: true, availableModels: [], currentModelId: null })),
        fetchTranscriptionProviders: vi.fn(async () => []),
    } as unknown as ApiClient
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    function DshChat() {
        const [effort, setEffort] = useState<string | null>('off')
        const session = {
            id: 'dsh-session', active: true, thinking: false, modelReasoningEffort: effort,
            metadata: { flavor: 'dsh', path: '/work', host: 'test' },
        } as Session
        return <SessionChat
            {...cachedTailFirstFrameProps}
            api={api}
            session={session}
            messages={[]}
            messagesWarning={null}
            hasMoreMessages={false}
            isSyncingTail={false}
            isCatchingUpFromCache={false}
            isLoadingMoreMessages={false}
            isSending={false}
            viewMode="tail"
            messagesVersion={0}
            historyVersion={0}
            tailRevision={0}
            onBack={() => {}}
            onRefresh={() => {
                const applied = setModelReasoningEffort.mock.lastCall
                if (applied) setEffort(applied[1])
            }}
            onLoadMore={async () => ({ kind: 'stopped', reason: 'unavailable' } as const)}
            onCancelLoadMore={() => {}}
            onSend={async () => false}
            onViewModeChange={() => {}}
            onJumpToTail={() => {}}
        />
    }

    render(
        <QueryClientProvider client={client}>
            <I18nProvider><ToastProvider><DshChat /></ToastProvider></I18nProvider>
        </QueryClientProvider>,
    )
    for (const [index, effort] of ['low', 'high', 'max', null, 'off'].entries()) {
        await act(async () => {
            fireEvent.keyDown(document.body, { key: 'e', altKey: true })
        })
        expect(setModelReasoningEffort).toHaveBeenNthCalledWith(index + 1, 'dsh-session', effort)
    }
})

vi.mock('@/components/AgentTerminal/AgentTerminalView', () => ({
    AgentTerminalView: ({ visible }: { visible: boolean }) => visible ? <div data-testid="agent-terminal" /> : null,
}))

it.each([false, true])('focuses a refreshed question and preserves its draft when switching, blocking=%s', async (isBlocking) => {
    vi.stubGlobal('ResizeObserver', class {
        observe() {}
        unobserve() {}
        disconnect() {}
    })
    const api = {
        getSessionDshModels: vi.fn(async () => ({ success: true, availableModels: [], currentModelId: null })),
        fetchTranscriptionProviders: vi.fn(async () => []),
    } as unknown as ApiClient
    const session = {
        id: 'terminal-session', active: true, thinking: false,
        metadata: { flavor: 'dsh', path: '/work', host: 'test', startingMode: 'pty' },
        agentState: { requests: {
            question: {
                tool: 'request_user_input', createdAt: 1,
                arguments: { isBlocking, questions: [{ id: 'answer', question: 'What next?', options: [] }] },
            },
            second: {
                tool: 'request_user_input', createdAt: 2,
                arguments: { isBlocking, questions: [{ id: 'answer', question: 'When?', options: [] }] },
            },
        } },
    } as unknown as Session
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const messages: DecryptedMessage[] = [{
        id: 'newer-message', seq: 1, localId: null, createdAt: 200,
        content: { role: 'user', content: { type: 'text', text: 'Newer message' } },
    }]

    const consumed = vi.fn()
    const loadMessageContext = vi.fn(async () => false)
    const chat = (requestId?: string, current = session, checkingSession = false) => (
        <QueryClientProvider client={client}>
            <I18nProvider><ToastProvider><SessionChat
                {...cachedTailFirstFrameProps}
                api={api} session={current} checkingSession={checkingSession}
                messages={messages} messagesWarning={null} hasMoreMessages={false}
                isSyncingTail={false} isCatchingUpFromCache={false}
                isLoadingMoreMessages={false} isSending={false} viewMode="tail"
                messagesVersion={0} historyVersion={0} tailRevision={0}
                onBack={() => {}} onRefresh={() => {}}
                onLoadMore={async () => ({ kind: 'stopped', reason: 'unavailable' } as const)}
                onCancelLoadMore={() => {}} onSend={async () => false}
                onViewModeChange={() => {}} onJumpToTail={() => {}}
                onLoadMessageContext={loadMessageContext}
                initialPendingRequestId={requestId} focusInitialQuestion={Boolean(requestId)}
                onInitialPendingRequestConsumed={consumed}
            /></ToastProvider></I18nProvider>
        </QueryClientProvider>
    )
    const view = render(chat())
    const toggle = screen.getByRole('button', { name: 'Terminal', pressed: false })
    const outline = screen.getByRole('button', { name: 'Conversation outline', pressed: false })
    fireEvent.click(outline)
    expect(outline).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('agent-terminal')).toBeVisible()

    view.rerender(chat('question', { ...session, agentState: null }, true))
    expect(consumed).not.toHaveBeenCalled()
    view.rerender(chat('question'))

    const answer = (id: string) => view.container.querySelector<HTMLTextAreaElement>(
        `[${isBlocking ? 'data-question-request-id' : 'data-pending-request-id'}="${id}"] textarea`
    )
    await waitFor(() => expect(answer('question')).toHaveFocus())
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    expect(outline).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByTestId('agent-terminal')).toBeNull()

    fireEvent.change(answer('question')!, { target: { value: 'Keep this draft' } })
    view.rerender(chat('second'))
    await waitFor(() => expect(answer('second')).toHaveFocus())
    view.rerender(chat('question'))
    await waitFor(() => expect(answer('question')).toHaveFocus())
    expect(answer('question')).toHaveValue('Keep this draft')
})
