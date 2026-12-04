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
import { buildVisibleChatBlocks, isToolGroupBlock } from '@/chat/toolGroups'
import type { VisibleChatBlock } from '@/chat/toolGroups'
import type { ChatBlock, ToolCallBlock } from '@/chat/types'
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

function makeToolBlock(id: string, name: string): ToolCallBlock {
    const at = BASE_AT + 10_000
    return {
        kind: 'tool-call',
        id,
        localId: `local-${id}`,
        createdAt: at,
        invokedAt: at,
        tool: {
            id,
            name,
            state: 'completed',
            input: {},
            createdAt: at,
            startedAt: at,
            completedAt: at + 100,
            execStartedAt: null,
            execCompletedAt: null,
            description: null,
            result: null,
            permission: undefined,
        },
        children: [],
    }
}

describe('live transcript updates', () => {
    // One response group of two assistant blocks, then a user boundary with
    // another single-block group. Block ids carry a `message:part` shape so
    // each block's source message id is distinct.
    function buildGroupedBlocks(): VisibleChatBlock[] {
        const firstAt = BASE_AT + 10_000
        const secondAt = BASE_AT + 100_000
        const assistant = (id: string, localId: string, at: number, text: string): VisibleChatBlock => ({
            kind: 'agent-text',
            id,
            localId,
            createdAt: at,
            invokedAt: at,
            text,
            model: 'test-model',
            usage: { input_tokens: 100, output_tokens: 10 },
        })
        return [
            {
                kind: 'user-text',
                id: 'u-1',
                localId: 'u-local-1',
                createdAt: firstAt,
                invokedAt: firstAt,
                text: 'User prompt 1',
            },
            assistant('ma1:1', 'turn-1', firstAt + 1_000, 'Reply part 1'),
            assistant('ma2:1', 'turn-2', firstAt + 2_000, 'Reply part 2'),
            {
                kind: 'user-text',
                id: 'u-2',
                localId: 'u-local-2',
                createdAt: secondAt,
                invokedAt: secondAt,
                text: 'User prompt 2',
            },
            assistant('mb1:1', 'turn-3', secondAt + 1_000, 'Second reply'),
        ]
    }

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

    it('refreshes the joined card when its response group grows in a live update', async () => {
        const counts: RenderCounts = {}
        const original = buildGroupedBlocks()
        const firstGroupAt = BASE_AT + 10_000
        const appendedBlock: VisibleChatBlock = {
            kind: 'agent-text',
            id: 'ma2b:1',
            localId: 'turn-4',
            createdAt: firstGroupAt + 3_000,
            invokedAt: firstGroupAt + 3_000,
            text: 'Reply part 3',
            model: 'test-model',
            usage: { input_tokens: 100, output_tokens: 30 },
        }
        const grown = [...original]
        grown.splice(3, 0, appendedBlock)

        const view = render(
            <I18nProvider>
                <Harness blocks={original} counts={counts} />
            </I18nProvider>,
        )
        await act(async () => {})

        const joinedCard = 'agent-text:ma1:1'
        const untouchedCard = 'agent-text:mb1:1'
        const cardElement = (id: string) => view.container.querySelector(`[id="hapi-message-${id}"]`)
        const joinedElement = cardElement(joinedCard)
        expect(joinedElement?.getAttribute('data-hapi-source-message-ids')).toBe('ma1 ma2')
        expect(joinedElement?.querySelector('time')?.getAttribute('dateTime'))
            .toBe(new Date(firstGroupAt + 2_000).toISOString())
        expect(view.getByText('2 turns')).toBeTruthy()
        const before = { ...counts }

        await act(async () => {
            view.rerender(
                <I18nProvider>
                    <Harness blocks={grown} counts={counts} />
                </I18nProvider>,
            )
        })

        expect(view.getByText('Reply part 3')).toBeTruthy()
        // The appended block's id joins the card's source message ids...
        expect(cardElement(joinedCard)?.getAttribute('data-hapi-source-message-ids')).toBe('ma1 ma2 ma2b')
        // ...the card's timestamp advances to the appended block's time...
        expect(cardElement(joinedCard)?.querySelector('time')?.getAttribute('dateTime'))
            .toBe(new Date(firstGroupAt + 3_000).toISOString())
        // ...and the group footer counts the new turn.
        expect(view.getByText('3 turns')).toBeTruthy()
        expect(view.queryByText('2 turns')).toBeNull()
        // Rows in earlier, untouched groups do not re-render.
        expect(counts[untouchedCard]).toBe(before[untouchedCard])
    })

    it('keeps a reused tool group row unrendered when only the last text block changes', async () => {
        const counts: RenderCounts = {}
        const groupAt = BASE_AT + 10_000
        const lastAt = BASE_AT + 100_000
        const lastText = (text: string): ChatBlock => ({
            kind: 'agent-text',
            id: 'a-last',
            localId: null,
            createdAt: lastAt,
            invokedAt: lastAt,
            text,
        })
        const userGroup: ChatBlock = {
            kind: 'user-text',
            id: 'u-group',
            localId: null,
            createdAt: groupAt,
            invokedAt: groupAt,
            text: 'Run tools',
        }
        const userLast: ChatBlock = {
            kind: 'user-text',
            id: 'u-last',
            localId: null,
            createdAt: lastAt,
            invokedAt: lastAt,
            text: 'Next question',
        }
        const tools = [makeToolBlock('tg-read', 'Read'), makeToolBlock('tg-bash', 'Bash')]
        const options = { hasMoreMessages: false, groupingMode: 'grouped' as const }
        const original = buildVisibleChatBlocks([userGroup, ...tools, userLast, lastText('Original answer')], options)
        const previousGroups = original.filter(isToolGroupBlock)
        expect(previousGroups).toHaveLength(1)
        const groupCard = `tool-group:${previousGroups[0].id}`
        const updated = buildVisibleChatBlocks(
            [userGroup, ...tools, userLast, lastText('Updated answer')],
            { ...options, previousGroups },
        )

        const view = render(
            <I18nProvider>
                <Harness blocks={original} counts={counts} />
            </I18nProvider>,
        )
        await act(async () => {})
        expect(counts[groupCard]).toBeGreaterThan(0)
        const before = { ...counts }

        await act(async () => {
            view.rerender(
                <I18nProvider>
                    <Harness blocks={updated} counts={counts} />
                </I18nProvider>,
            )
        })

        expect(view.getByText('Updated answer')).toBeTruthy()
        expect(counts[groupCard]).toBe(before[groupCard])
        expect(counts['agent-text:a-last']).toBeGreaterThan(before['agent-text:a-last'] ?? 0)
    })
})
