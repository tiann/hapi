import type { ComponentType, PropsWithChildren } from 'react'
import { useMemo, useRef } from 'react'
import { act, render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import {
    AssistantRuntimeProvider,
    ThreadPrimitive,
    unstable_useThreadMessageIds,
    useAuiState,
} from '@assistant-ui/react'
import { I18nProvider } from '@/lib/i18n-context'
import { useHappyRuntime } from '@/lib/assistant-runtime'
import { HappyChatProvider, useHappyChatContext } from '@/components/AssistantChat/context'
import { useStableChatCallbacks } from '@/components/AssistantChat/HappyThread'
import { HappyUserMessage } from '@/components/AssistantChat/messages/UserMessage'
import { HappyAssistantMessage } from '@/components/AssistantChat/messages/AssistantMessage'
import { HappySystemMessage } from '@/components/AssistantChat/messages/SystemMessage'
import type { VisibleChatBlock } from '@/chat/toolGroups'
import type { Session } from '@/types/api'

vi.mock('@/hooks/useCopyToClipboard', () => ({
    useCopyToClipboard: () => ({ copied: false, copy: vi.fn() }),
}))

vi.mock('@radix-ui/react-popover', () => ({
    Root: ({ children }: PropsWithChildren) => <>{children}</>,
    Trigger: ({ children }: PropsWithChildren) => <>{children}</>,
    Portal: ({ children }: PropsWithChildren) => <div>{children}</div>,
    Content: ({ children }: PropsWithChildren) => <div>{children}</div>,
}))

const TURN_COUNT = 6
const BASE_AT = 1_700_000_000_000

const session = {
    id: 'rerender-session',
    active: true,
    thinking: false,
    activeTurnStartedAt: null,
    agentState: null,
    metadata: null,
} as unknown as Session

const metadata = {} as never
const api = {} as never

const noop = () => {}
const noopAsync = async () => ({ kind: 'stopped', reason: 'exhausted' }) as never

type RenderCounts = Record<string, number>

// Subscribe to both things that legitimately change a row: its converted
// message and the chat context. Everything else is parent re-render noise.
function makeProbe(Component: ComponentType, counts: RenderCounts) {
    return function RenderProbe() {
        useHappyChatContext()
        const message = useAuiState((state) => state.message)
        counts[message.id] = (counts[message.id] ?? 0) + 1
        return <Component />
    }
}

function buildBlocks(lastText: string): VisibleChatBlock[] {
    const blocks: VisibleChatBlock[] = []
    for (let turn = 1; turn <= TURN_COUNT; turn++) {
        const at = BASE_AT + turn * 10_000
        blocks.push({
            kind: 'user-text',
            id: `u-${turn}`,
            localId: `u-local-${turn}`,
            createdAt: at,
            invokedAt: at,
            text: `User prompt ${turn}`,
        })
        blocks.push({
            kind: 'agent-text',
            id: `a-${turn}`,
            localId: null,
            createdAt: at + 1_000,
            invokedAt: at + 1_000,
            text: turn === TURN_COUNT ? lastText : `Assistant reply ${turn}`,
        })
    }
    return blocks
}

function ThreadRows({ counts }: { counts: RenderCounts }) {
    const messageIds = unstable_useThreadMessageIds()
    const components = useMemo(() => ({
        UserMessage: makeProbe(HappyUserMessage, counts),
        AssistantMessage: makeProbe(HappyAssistantMessage, counts),
        SystemMessage: HappySystemMessage,
    }), [counts])
    return (
        <>
            {messageIds.map((messageId) => (
                <ThreadPrimitive.Unstable_MessageById
                    key={messageId}
                    messageId={messageId}
                    components={components}
                />
            ))}
        </>
    )
}

function Harness({ blocks, counts }: { blocks: VisibleChatBlock[]; counts: RenderCounts }) {
    // SessionChat passes new handler instances on every live update.
    const liveCallbacks = {
        onRetryMessage: vi.fn(),
        onForkConversation: vi.fn().mockResolvedValue(undefined),
        onRewindConversation: vi.fn().mockResolvedValue(undefined),
        onShareTurn: vi.fn(),
    }
    const stableCallbacks = useStableChatCallbacks(liveCallbacks)
    const runtime = useHappyRuntime({
        session,
        blocks,
        messagesVersion: 1,
        historyVersion: 1,
        viewMode: 'tail',
        isSending: false,
        onSendMessage: noop,
        onAbort: noopAsync,
    })
    // SessionChat rebuilds this map from reconciled.blocks on every live update;
    // mirror that so the provider has to keep a stable value on its own.
    const forkPoints = useRef<ReadonlyMap<string, string>>(new Map())
    forkPoints.current = new Map<string, string>([['u-local-1', 'u-msg-1']])

    return (
        <AssistantRuntimeProvider runtime={runtime}>
            <HappyChatProvider
                value={{
                    api,
                    sessionId: session.id,
                    metadata,
                    terminalToolDisplayMode: 'detailed',
                    showSessionSummaryInChat: false,
                    inputTranslationEnabled: false,
                    disabled: false,
                    onRefresh: noop,
                    onRetryMessage: stableCallbacks.onRetryMessage,
                    onBranchConversation: noop,
                    onForkConversation: stableCallbacks.onForkConversation,
                    onRewindConversation: stableCallbacks.onRewindConversation,
                    isLatestCompletedBoundary: noop as unknown as (id: string) => boolean,
                    assistantForkPoints: forkPoints.current,
                    onShareTurn: stableCallbacks.onShareTurn,
                    hasMoreMessages: false,
                    isSyncingTail: false,
                    isLoadingMoreMessages: false,
                    onNestedScrollFollowChange: noop,
                    loadOlderMessagesPreservingScroll: noopAsync,
                }}
            >
                <ThreadPrimitive.Root>
                    <ThreadRows counts={counts} />
                </ThreadPrimitive.Root>
            </HappyChatProvider>
        </AssistantRuntimeProvider>
    )
}

describe('live transcript updates', () => {
    it('re-renders only the row whose block changed', async () => {
        const counts: RenderCounts = {}
        const original = buildBlocks('Original answer')
        const updated = [...original]
        const lastBlock = original[original.length - 1] as Extract<VisibleChatBlock, { kind: 'agent-text' }>
        updated[updated.length - 1] = {
            ...lastBlock,
            text: 'Updated answer',
        }
        const view = render(
            <I18nProvider>
                <Harness blocks={original} counts={counts} />
            </I18nProvider>,
        )
        await act(async () => {})
        expect(Object.keys(counts)).toHaveLength(TURN_COUNT * 2)
        const before = { ...counts }

        await act(async () => {
            view.rerender(
                <I18nProvider>
                    <Harness blocks={updated} counts={counts} />
                </I18nProvider>,
            )
        })

        expect(view.getByText('Updated answer')).toBeTruthy()
        const changedRow = 'agent-text:a-6'
        expect(counts[changedRow]).toBeGreaterThan(before[changedRow] ?? 0)
        for (const [id, count] of Object.entries(before)) {
            if (id === changedRow) continue
            expect(counts[id], `untouched row ${id} re-rendered`).toBe(count)
        }
    })
})
