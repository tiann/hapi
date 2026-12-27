import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { ApiClient } from '@/api/client'
import type { Session } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { AppContextProvider } from '@/lib/app-context'
import { SessionChat } from './SessionChat'

// Captures the HappyThread props so the test can assert which flavors are
// offered the portable Branch affordance (SessionChat gates onBranchConversation).
const state = vi.hoisted(() => ({ captured: null as Record<string, unknown> | null }))

vi.mock('@tanstack/react-router', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    useNavigate: () => async () => {}
}))

vi.mock('@/components/AssistantChat/HappyThread', () => ({
    HappyThread: (props: Record<string, unknown>) => {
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
    getSessionCodexModels: vi.fn(async () => ok({ models: [] })),
    getMachineCodexModels: vi.fn(async () => ok({ models: [] })),
    getSessionCursorModels: vi.fn(async () => ok({ availableModels: [], currentModelId: null })),
    getMachineAgyModels: vi.fn(async () => ok({ availableModels: [], currentModelId: null })),
    getMachineClaudeModels: vi.fn(async () => ok({ availableModels: [] })),
    getSessionOpencodeModels: vi.fn(async () => ok({ availableModels: [], currentModelId: null })),
    getSessionOpencodeReasoningEffortOptions: vi.fn(async () => ok({ options: [], currentValue: null })),
    getSessionGrokModels: vi.fn(async () => ok({ availableModels: [], currentModelId: null })),
    getSessionGrokReasoningEffortOptions: vi.fn(async () => ok({ options: [], currentValue: null })),
    getSessionCopilotModels: vi.fn(async () => ok({ availableModels: [], currentModelId: null })),
    getSessionCopilotReasoningEffortOptions: vi.fn(async () => ok({ options: [], currentValue: null })),
    getSessionKimiModels: vi.fn(async () => ok({ availableModels: [], currentModelId: null })),
    getSessionKimiReasoningEffortOptions: vi.fn(async () => ok({ options: [], currentValue: null })),
    getSessionDshModels: vi.fn(async () => ok({ availableModels: [], currentModelId: null })),
    getMachineDshModels: vi.fn(async () => ok({ availableModels: [], currentModelId: null })),
    callPiEndpoint: vi.fn(async () => ok({ availableModels: [], currentModelId: null })),
    getMachineAgentQuotas: vi.fn(async () => ok({ accounts: [] })),
    fetchTranscriptionProviders: vi.fn(async () => [])
} as unknown as ApiClient

function makeSession(flavor: string): Session {
    return {
        id: 'ses-branch-gating',
        active: true,
        thinking: false,
        activeTurnStartedAt: null,
        metadata: { flavor, machineId: 'machine' },
        agentState: { controlledByUser: false, requests: {}, completedRequests: {} }
    } as unknown as Session
}

function shell(session: Session): ReactNode {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } })
    return (
        <QueryClientProvider client={queryClient}>
            <AppContextProvider value={{ api, token: 'test', baseUrl: '' }}>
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
                        onRefresh={() => {}}
                        onLoadMore={async () => 'terminal-stop' as never}
                        onCancelLoadMore={() => {}}
                        onSend={async () => false}
                        onViewModeChange={() => {}}
                        onJumpToTail={() => {}}
                    />
                    </ToastProvider>
                </I18nProvider>
            </AppContextProvider>
        </QueryClientProvider>
    )
}

afterEach(() => {
    cleanup()
    state.captured = null
})

function branchOffered(): boolean {
    return typeof state.captured?.onBranchConversation === 'function'
}

// Portable branches are offered per source flavor (SessionChat's
// onBranchConversation gate mirrors the hub's allowlist).
describe('SessionChat portable branch gating', () => {
    it.each([
        ['claude', true],
        ['codex', true],
        ['pi', true],
        ['opencode', false],
        ['gemini', false]
    ])('offers the Branch action for flavor %s: %s', async (flavor, want) => {
        render(shell(makeSession(flavor)))
        expect(branchOffered()).toBe(want)
    })
})
