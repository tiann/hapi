import { describe, expect, it } from 'vitest'
import { reduceChatBlocks } from './reducer'
import { reconcileChatBlocks } from './reconcile'
import { buildVisibleChatBlocks, type VisibleChatBlock } from './toolGroups'
import { aggregateResponseGroups, assignThreadMessageIdsWithStableWrappers, type BlockWithThreadMessageId } from '@/lib/assistant-runtime'
import { normalizeDecryptedMessage } from './normalize'
import type { AgentTextBlock, NormalizedMessage } from './types'
import type { DecryptedMessage } from '@/types/api'
import type { AgentState, ThreadGoal, ThreadGoalStatus } from '@/types/api'

function userMessage(id: string, text: string, createdAt: number): NormalizedMessage {
    return {
        id,
        localId: null,
        createdAt,
        role: 'user',
        content: { type: 'text', text },
        isSidechain: false
    }
}

function goalMessage(id: string, status: ThreadGoalStatus, createdAt: number): NormalizedMessage {
    const goal: ThreadGoal = {
        threadId: 'thread-1',
        objective: 'ship goal support',
        status,
        tokenBudget: null,
        tokensUsed: 0,
        timeUsedSeconds: 0,
        createdAt,
        updatedAt: createdAt
    }
    return {
        id,
        localId: null,
        createdAt,
        role: 'event',
        content: {
            type: 'thread-goal-updated',
            threadId: 'thread-1',
            goal
        },
        isSidechain: false
    }
}

function goalClearedMessage(id: string, createdAt: number): NormalizedMessage {
    return {
        id,
        localId: null,
        createdAt,
        role: 'event',
        content: {
            type: 'thread-goal-cleared',
            threadId: 'thread-1'
        },
        isSidechain: false
    }
}

function eventMessage(id: string, message: string, createdAt: number): NormalizedMessage {
    return {
        id,
        localId: null,
        createdAt,
        role: 'event',
        content: {
            type: 'message',
            message
        },
        isSidechain: false
    }
}

function decryptedMessage(id: string, content: unknown, createdAt: number): DecryptedMessage {
    return {
        id,
        seq: 1,
        localId: null,
        content,
        createdAt
    }
}

describe('reduceChatBlocks', () => {
    it('renders Codex proposed plan tool messages as a completed plan card', () => {
        const plan = '# Plan\n\n1. Inspect\n2. Implement'
        const messages = [
            decryptedMessage('plan-call', {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'tool-call',
                        name: 'ExitPlanMode',
                        callId: 'codex-proposed-plan:plan-1',
                        input: { plan },
                        id: 'plan-1'
                    }
                }
            }, 1),
            decryptedMessage('plan-result', {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'tool-call-result',
                        callId: 'codex-proposed-plan:plan-1',
                        output: null,
                        id: 'plan-1:result'
                    }
                }
            }, 2)
        ].map(message => normalizeDecryptedMessage(message))
            .filter((message): message is NormalizedMessage => message !== null)

        const reduced = reduceChatBlocks(messages, null)

        expect(reduced.blocks).toContainEqual(expect.objectContaining({
            kind: 'tool-call',
            id: 'codex-proposed-plan:plan-1',
            tool: expect.objectContaining({
                name: 'ExitPlanMode',
                state: 'completed',
                input: { plan },
                result: null
            })
        }))
    })

    it('ignores child agent usage when calculating parent latest usage', () => {
        const messages: NormalizedMessage[] = [
            {
                id: 'parent-usage',
                localId: null,
                createdAt: 1_700_000_000_000,
                role: 'event',
                content: { type: 'token-count', info: {} },
                isSidechain: false,
                usage: {
                    input_tokens: 100,
                    output_tokens: 10,
                    context_tokens: 100,
                    scope_role: 'parent'
                }
            },
            {
                id: 'child-usage',
                localId: null,
                createdAt: 1_700_000_001_000,
                role: 'event',
                content: { type: 'token-count', info: {} },
                isSidechain: false,
                usage: {
                    input_tokens: 999,
                    output_tokens: 1,
                    context_tokens: 999,
                    scope_role: 'child'
                }
            }
        ] as NormalizedMessage[]

        const reduced = reduceChatBlocks(messages, null)

        expect(reduced.latestUsage).toMatchObject({
            inputTokens: 100,
            outputTokens: 10,
            contextSize: 100
        })
    })

    it('ignores Claude subagent usage when calculating parent latest usage', () => {
        // Claude never stamps scope_role, so a Task subagent's assistant
        // messages look like ordinary parent usage apart from isSidechain.
        // Letting them through made the status bar's ctx numerator collapse
        // while a subagent ran and snap back when the parent resumed.
        const messages: NormalizedMessage[] = [
            {
                id: 'parent-turn',
                localId: null,
                createdAt: 1_700_000_000_000,
                role: 'agent',
                content: [],
                isSidechain: false,
                usage: {
                    input_tokens: 500,
                    output_tokens: 20,
                    cache_read_input_tokens: 120_000,
                    context_window: 200_000
                }
            },
            {
                id: 'subagent-turn',
                localId: null,
                createdAt: 1_700_000_001_000,
                role: 'agent',
                content: [],
                isSidechain: true,
                parentToolUseId: 'tc-task-1',
                usage: {
                    input_tokens: 300,
                    output_tokens: 5,
                    cache_read_input_tokens: 8_000,
                    context_window: 200_000
                }
            }
        ] as NormalizedMessage[]

        const reduced = reduceChatBlocks(messages, null)

        expect(reduced.latestUsage).toMatchObject({
            inputTokens: 500,
            outputTokens: 20,
            cacheRead: 120_000,
            contextSize: 120_500
        })
    })

    it('carries the usage message model for the context-window heuristic', () => {
        // Local-mode Claude transcripts have no context_window in usage and
        // session.model is often null, so latestUsage.model is the only
        // signal the status bar has to resolve a plausible window.
        const messages: NormalizedMessage[] = [
            {
                id: 'local-turn',
                localId: null,
                createdAt: 1_700_000_000_000,
                role: 'agent',
                content: [],
                isSidechain: false,
                model: 'claude-fable-5',
                usage: {
                    input_tokens: 2,
                    output_tokens: 50,
                    cache_read_input_tokens: 250_000
                }
            }
        ] as NormalizedMessage[]

        const reduced = reduceChatBlocks(messages, null)

        expect(reduced.latestUsage).toMatchObject({
            contextSize: 250_002,
            contextWindow: null,
            model: 'claude-fable-5'
        })
    })

    it('keeps active goals visible across later normal user messages', () => {
        const reduced = reduceChatBlocks([
            goalMessage('goal-active', 'active', 1),
            userMessage('user-later', 'continue working', 2)
        ], null)

        expect(reduced.latestGoal).toMatchObject({
            status: 'active',
            objective: 'ship goal support'
        })
    })

    it('keeps a completed goal visible when it is the latest relevant event', () => {
        const reduced = reduceChatBlocks([
            goalMessage('goal-complete', 'complete', 1)
        ], null)

        expect(reduced.latestGoal).toMatchObject({
            status: 'complete',
            objective: 'ship goal support'
        })
    })

    it('hides a completed goal after a later non-goal user message', () => {
        const reduced = reduceChatBlocks([
            goalMessage('goal-complete', 'complete', 1),
            userMessage('user-later', 'start a new task', 2)
        ], null)

        expect(reduced.latestGoal).toBeNull()
    })

    it('can clear completed goal state using messages hidden from the rendered timeline', () => {
        const renderedMessages = [
            goalMessage('goal-complete', 'complete', 1)
        ]
        const goalStateMessages = [
            ...renderedMessages,
            userMessage('queued-user-later', 'start a new task', 2)
        ]

        const reduced = reduceChatBlocks(renderedMessages, null, { goalStateMessages })

        expect(reduced.blocks).toHaveLength(0)
        expect(reduced.latestGoal).toBeNull()
    })

    it('does not treat later goal slash commands as non-goal activity', () => {
        const reduced = reduceChatBlocks([
            goalMessage('goal-complete', 'complete', 1),
            userMessage('user-later', '/goal', 2)
        ], null)

        expect(reduced.latestGoal).toMatchObject({
            status: 'complete'
        })
    })

    it('treats slash commands with a goal prefix as non-goal activity', () => {
        const reduced = reduceChatBlocks([
            goalMessage('goal-complete', 'complete', 1),
            userMessage('user-later', '/goal-foo', 2)
        ], null)

        expect(reduced.latestGoal).toBeNull()
    })

    it('clears latest goal after an explicit goal clear event', () => {
        const reduced = reduceChatBlocks([
            goalMessage('goal-active', 'active', 1),
            goalClearedMessage('goal-cleared', 2)
        ], null)

        expect(reduced.latestGoal).toBeNull()
    })

    it('uses goal events for latest goal state without rendering timeline prompts', () => {
        const reduced = reduceChatBlocks([
            goalMessage('goal-active', 'active', 1)
        ], null)

        expect(reduced.blocks).toHaveLength(0)
        expect(reduced.latestGoal).toMatchObject({
            threadId: 'thread-1',
            objective: 'ship goal support',
            status: 'active'
        })
    })

    it('uses goal clear events to clear latest goal without rendering timeline prompts', () => {
        const reduced = reduceChatBlocks([
            goalMessage('goal-active', 'active', 1),
            goalClearedMessage('goal-cleared', 2)
        ], null)

        expect(reduced.blocks).toHaveLength(0)
        expect(reduced.latestGoal).toBeNull()
    })

    it('hides redundant goal status messages but keeps actionable goal messages', () => {
        const reduced = reduceChatBlocks([
            eventMessage('goal-active-message', 'Goal active', 1),
            eventMessage('goal-active-usage-message', 'Goal active · 181737 tokens', 2),
            eventMessage('goal-complete-message', 'Goal complete', 3),
            eventMessage('goal-cleared-message', 'Goal cleared', 4),
            eventMessage('goal-actionable-message', 'No goal to clear', 5)
        ], null)

        expect(reduced.blocks).toHaveLength(1)
        expect(reduced.blocks[0]).toMatchObject({
            kind: 'agent-event',
            event: { type: 'message', message: 'No goal to clear' }
        })
    })

    it('hides persisted goal status event envelopes alongside structured goal events', () => {
        const goal: ThreadGoal = {
            threadId: 'thread-1',
            objective: 'ship goal support',
            status: 'active',
            tokenBudget: null,
            tokensUsed: 8016,
            timeUsedSeconds: 10,
            createdAt: 1,
            updatedAt: 2
        }
        const normalized = [
            decryptedMessage('goal-status-envelope', {
                role: 'agent',
                content: {
                    id: 'event-1',
                    type: 'event',
                    data: { type: 'message', message: 'Goal active · 8016 tokens' }
                }
            }, 1),
            decryptedMessage('goal-structured-envelope', {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'thread_goal_updated',
                        thread_id: 'thread-1',
                        goal
                    }
                }
            }, 2)
        ].map(message => normalizeDecryptedMessage(message))
            .filter((message): message is NormalizedMessage => message !== null)

        const reduced = reduceChatBlocks(normalized, null)

        expect(reduced.blocks).toHaveLength(0)
        expect(reduced.latestGoal).toMatchObject({
            threadId: 'thread-1',
            status: 'active',
            tokensUsed: 8016
        })
    })

    it('renders reused agent tool call ids as separate cards via per-lifetime ids, next to legacy rows', () => {
        // Some agents reuse `question:0` every turn. The CLI now stores each
        // call lifetime as `<agent id>#<uuid>`; a session stored before that
        // keeps its plain `question:0` row and request.
        const questionCall = (messageId: string, callId: string, createdAt: number): NormalizedMessage => ({
            id: messageId, localId: null, createdAt, role: 'agent', isSidechain: false,
            content: [{
                type: 'tool-call', id: callId, name: 'AskUserQuestion',
                input: { questions: [{ question: 'Pick?', options: [{ label: 'A' }, { label: 'B' }] }] },
                description: null, uuid: `u-${messageId}`, parentUUID: null
            }]
        })
        const aborted = 'question:0#3f0e8b9a-1d2c-4e5f-8a9b-0c1d2e3f4a5b'
        const reused = 'question:0#9b1c2d3e-4f5a-4b6c-8d7e-0f1a2b3c4d5e'
        const messages = [
            userMessage('u1', 'first', 1_700_000_000_000),
            questionCall('legacy', 'question:0', 1_700_000_000_100),
            userMessage('u2', 'second', 1_700_000_000_200),
            questionCall('aborted', aborted, 1_700_000_000_300),
            userMessage('u3', 'third', 1_700_000_000_400),
            questionCall('reused', reused, 1_700_000_000_500)
        ]
        const agentState = {
            requests: {
                [reused]: { tool: 'AskUserQuestion', toolCallId: reused, arguments: {}, createdAt: 1_700_000_000_510 }
            },
            completedRequests: {
                'question:0': {
                    tool: 'AskUserQuestion', arguments: {}, status: 'approved', decision: 'approved',
                    answers: { 0: ['A'] }, createdAt: 1_700_000_000_110, completedAt: 1_700_000_000_150
                },
                [aborted]: {
                    tool: 'AskUserQuestion', toolCallId: aborted, arguments: {}, status: 'canceled', decision: 'abort',
                    createdAt: 1_700_000_000_310, completedAt: 1_700_000_000_350
                }
            }
        } as unknown as AgentState

        const render = () => reduceChatBlocks(messages, agentState).blocks.flatMap((block) => (
            block.kind === 'tool-call' ? [{ id: block.id, permission: block.tool.permission }] : []
        ))
        const cards = render()

        expect(cards.map((card) => card.id)).toEqual(['question:0', aborted, reused])
        expect(cards[0].permission).toMatchObject({ id: 'question:0', status: 'approved', answers: { 0: ['A'] } })
        expect(cards[1].permission).toMatchObject({ id: aborted, status: 'canceled' })
        expect(cards[2].permission).toMatchObject({ id: reused, status: 'pending' })
        // A reload reduces the same stored rows and state to the same cards.
        expect(render()).toEqual(cards)
    })

    it('does not pin a resolved request as a bottom card when its message is not in the window', () => {
        // agentState keeps completedRequests after an ask is answered. With no
        // tool_use message loaded for it, the permission-only synthesis used to
        // append an "answered" card at the end of the timeline (no re-sort),
        // pinning it above the composer forever.
        const messages = [userMessage('u1', 'hello', 1_700_000_000_000)]
        const agentState = {
            requests: {},
            completedRequests: {
                'ask-done': {
                    tool: 'AskUserQuestion',
                    arguments: { questions: [] },
                    status: 'approved',
                    createdAt: 1_700_000_000_500,
                    completedAt: 1_700_000_000_600
                }
            }
        } as unknown as AgentState

        const reduced = reduceChatBlocks(messages, agentState)
        expect(reduced.blocks.some(b => b.kind === 'tool-call' && b.id === 'ask-done')).toBe(false)
    })

    describe('question card free-text flag from the pending request', () => {
        const toolCall = (input: unknown): NormalizedMessage => ({
            id: 'agent-ask', localId: null, createdAt: 1_700_000_000_100, role: 'agent', isSidechain: false,
            content: [{
                type: 'tool-call', id: 'call_q', name: 'AskUserQuestion', input,
                description: null, uuid: 'u-ask', parentUUID: null
            }]
        })
        const pending = (allowFreeText?: boolean) => ({
            requests: {
                call_q: {
                    tool: 'AskUserQuestion',
                    arguments: { questions: [{ question: 'Pick?', options: [{ label: 'A' }], ...(allowFreeText === undefined ? {} : { allowFreeText }) }] },
                    createdAt: 1_700_000_000_200
                }
            },
            completedRequests: {}
        }) as unknown as AgentState
        const renderedFlag = (agentState: AgentState) => {
            // agy's tool call input carries no flag: the form arrives later.
            const reduced = reduceChatBlocks([
                userMessage('u1', 'hello', 1_700_000_000_000),
                toolCall({ questions: [{ question: 'Pick?', header: null, options: [{ label: 'A', description: null }], multiSelect: false }] })
            ], agentState)
            const block = reduced.blocks.find(b => b.kind === 'tool-call' && b.id === 'call_q')
            const input = block?.kind === 'tool-call' ? block.tool.input as { questions: Array<{ allowFreeText?: boolean }> } : null
            return input?.questions[0]?.allowFreeText
        }

        it('carries allowFreeText=false from the pending request onto the tool call input', () => {
            expect(renderedFlag(pending(false))).toBe(false)
        })

        it('leaves the input without a flag when the request has none', () => {
            expect(renderedFlag(pending())).toBeUndefined()
        })
    })

    it('keeps one native DSH card answerable across windows and renders its history on the matching tool call', () => {
        const requestId = 'askuser-11111111-1111-4111-8111-111111111111'
        const toolCallId = 'dsh-call-1'
        const form = { questions: [{ id: 'color', question: 'Pick?', options: [{ label: 'Blue' }] }], hapiDshQuestionVersion: 1 }
        const transcript: NormalizedMessage = {
            id: 'agent-ask', localId: null, createdAt: 100, role: 'agent', isSidechain: false,
            content: [{ type: 'tool-call', id: toolCallId, name: 'ask_user_question', input: { raw: 'different dialect' },
                description: null, uuid: 'call-row', parentUUID: null }]
        }
        const current = [userMessage('newer-message', 'Later', 100_000)]
        const request = { tool: 'AskUserQuestion', toolCallId, arguments: form, createdAt: 120 }
        const pending: AgentState = { requests: {
            [requestId]: request, older: { tool: 'Bash', arguments: {}, createdAt: 90 }
        } }
        const cards = (messages: NormalizedMessage[], agentState: AgentState) =>
            reduceChatBlocks(messages, agentState).blocks.filter(b => b.kind === 'tool-call')
        for (const window of [current, [transcript, ...current]]) {
            expect(cards(window, pending)).toMatchObject([{
                id: toolCallId, tool: { input: form, permission: { id: requestId, status: 'pending' } }
            }])
        }

        const answers = { 0: ['Blue'], __hapi_dsh_ask_user_v1: ['{"0":{"selected":[],"custom":"Blue"}}'] }
        const settled: AgentState = { completedRequests: {
            [requestId]: { ...request, status: 'approved', completedAt: 100_010, answers }
        } }
        expect(cards(current, settled)).toEqual([])
        expect(cards([transcript, ...current], settled)).toMatchObject([{
            id: toolCallId, tool: { input: form, permission: { id: requestId, status: 'approved', answers } }
        }])
    })

    it('synthesizes the selected live-only request even when it predates the window', () => {
        const messages = [userMessage('u1', 'hello', 1_700_000_000_000)]
        const agentState = {
            requests: {
                'cursor-old': { tool: 'CursorAskQuestion', toolCallId: 'cursor-tool-call', arguments: { prompt: 'Pick one' }, createdAt: 1_600_000_000_000 },
                'other-old': { tool: 'Bash', arguments: {}, createdAt: 1_600_000_000_100 }
            },
            completedRequests: {}
        } as unknown as AgentState

        const reduced = reduceChatBlocks(messages, agentState, { pendingRequestTargetId: 'cursor-old' })
        const rendered = reduced.blocks.filter((block) => block.kind === 'tool-call').map((block) => block.kind === 'tool-call' ? block.id : null)
        expect(rendered).toContain('cursor-tool-call')
        const selectedBlock = reduced.blocks.find((block) => block.kind === 'tool-call' && block.id === 'cursor-tool-call')
        expect(selectedBlock?.kind === 'tool-call' ? selectedBlock.tool.permission?.id : null).toBe('cursor-old')
        expect(rendered).not.toContain('other-old')
    })

    it('still synthesizes a card for a pending request with no message in the window', () => {
        const messages = [userMessage('u1', 'hello', 1_700_000_000_000)]
        const agentState = {
            requests: {
                'ask-pending': { tool: 'AskUserQuestion', arguments: { questions: [] }, createdAt: 1_700_000_000_500 }
            },
            completedRequests: {}
        } as unknown as AgentState

        const reduced = reduceChatBlocks(messages, agentState)
        const block = reduced.blocks.find(b => b.kind === 'tool-call' && b.id === 'ask-pending')
        expect(block).toBeDefined()
        expect(block?.kind === 'tool-call' ? block.tool.permission?.status : null).toBe('pending')
    })

    it('synthesizes a card for a pending permission whose sidechain tool_use was dropped by the tracer', () => {
        // Regression (hapi#1073): background subagents arrive with no
        // parentToolUseId and no prompt-holding sidechain root, so the tracer
        // cannot attribute the chain to its parent Task and drops it as
        // orphans. The raw transcript still contains the tool_use id, which
        // used to suppress the orphan fallback — leaving the request pending
        // in agentState with no answerable card anywhere.
        const messages: NormalizedMessage[] = [
            userMessage('u1', 'hello', 1_700_000_000_000),
            {
                id: 'agent-tool', localId: null, createdAt: 1_700_000_000_100, role: 'agent', isSidechain: false,
                content: [{
                    type: 'tool-call', id: 'toolu-task-1', name: 'Agent',
                    input: { prompt: 'research a topic', subagent_type: 'general-purpose' },
                    description: null, uuid: 'root-uuid-1', parentUUID: null
                }]
            },
            {
                id: 'sidechain-call', localId: null, createdAt: 1_700_000_000_200, role: 'agent', isSidechain: true,
                parentToolUseId: null,
                content: [{
                    type: 'tool-call', id: 'toolu-sub-1', name: 'WebFetch',
                    input: { url: 'https://example.com', prompt: 'summarize' },
                    description: null, uuid: 'side-uuid-2', parentUUID: 'side-uuid-1'
                }]
            }
        ]
        const agentState = {
            requests: {
                'toolu-sub-1': {
                    tool: 'WebFetch',
                    arguments: { url: 'https://example.com', prompt: 'summarize' },
                    createdAt: 1_700_000_000_200
                }
            },
            completedRequests: {}
        } as unknown as AgentState

        const reduced = reduceChatBlocks(messages, agentState)
        const block = reduced.blocks.find(b => b.kind === 'tool-call' && b.id === 'toolu-sub-1')
        expect(block).toBeDefined()
        expect(block?.kind === 'tool-call' ? block.tool.permission?.status : null).toBe('pending')
    })

    it('does not duplicate a pending permission card when its sidechain tool_use renders nested', () => {
        const messages: NormalizedMessage[] = [
            {
                id: 'agent-tool', localId: null, createdAt: 1_700_000_000_100, role: 'agent', isSidechain: false,
                content: [{
                    type: 'tool-call', id: 'toolu-task-1', name: 'Agent',
                    input: { prompt: 'inspect the code', subagent_type: 'general-purpose' },
                    description: null, uuid: 'root-uuid-1', parentUUID: null
                }]
            },
            {
                id: 'sidechain-call', localId: null, createdAt: 1_700_000_000_200, role: 'agent', isSidechain: true,
                parentToolUseId: 'toolu-task-1',
                content: [{
                    type: 'tool-call', id: 'toolu-sub-2', name: 'WebFetch',
                    input: { url: 'https://example.com', prompt: 'summarize' },
                    description: null, uuid: 'side-uuid-1', parentUUID: null
                }]
            }
        ]
        const agentState = {
            requests: {
                'toolu-sub-2': {
                    tool: 'WebFetch',
                    arguments: { url: 'https://example.com', prompt: 'summarize' },
                    createdAt: 1_700_000_000_200
                }
            },
            completedRequests: {}
        } as unknown as AgentState

        const reduced = reduceChatBlocks(messages, agentState)

        const countBlocksWithId = (list: typeof reduced.blocks, id: string): number =>
            list.reduce((count, block) => {
                const self = block.kind === 'tool-call' && block.id === id ? 1 : 0
                const nested = block.kind === 'tool-call' ? countBlocksWithId(block.children, id) : 0
                return count + self + nested
            }, 0)
        expect(countBlocksWithId(reduced.blocks, 'toolu-sub-2')).toBe(1)

        // The single card must be nested under the Agent card, not a root-level orphan.
        const agentCard = reduced.blocks.find(b => b.kind === 'tool-call' && b.id === 'toolu-task-1')
        expect(
            agentCard?.kind === 'tool-call'
                ? agentCard.children.some(c => c.kind === 'tool-call' && c.id === 'toolu-sub-2')
                : false
        ).toBe(true)
        expect(reduced.blocks.some(b => b.kind === 'tool-call' && b.id === 'toolu-sub-2')).toBe(false)
    })

    it('attaches a result summary to the first block in the preceding contiguous assistant group', () => {
        const summary = {
            usage: { input_tokens: 100, output_tokens: 20 },
            modelUsage: { 'claude-opus-5': { inputTokens: 100, outputTokens: 20 } },
            totalCostUsd: 0.02,
            numTurns: 2,
            durationMs: 1500
        }
        const messages: NormalizedMessage[] = [
            userMessage('u1', 'hello', 1),
            {
                id: 'a1', localId: 'turn-1', createdAt: 2, role: 'agent', isSidechain: false,
                content: [{ type: 'text', text: 'thinking', uuid: 'a1', parentUUID: null }]
            },
            {
                id: 'a2', localId: 'turn-2', createdAt: 3, role: 'agent', isSidechain: false,
                content: [{ type: 'text', text: 'answer', uuid: 'a2', parentUUID: 'a1' }]
            },
            {
                id: 'title-event', localId: null, createdAt: 4, role: 'event', isSidechain: false,
                content: { type: 'message', message: 'fixture title' } as any
            },
            {
                id: 'summary', localId: null, createdAt: 4, role: 'event', isSidechain: false,
                content: { type: 'turn-summary', summary } as any
            }
        ]

        const reduced = reduceChatBlocks(messages, null)
        const firstAssistant = reduced.blocks.find(block => block.kind === 'agent-text' && block.id.startsWith('a1'))
        expect((firstAssistant as any)?.roundSummary).toEqual(summary)
        const secondAssistant = reduced.blocks.find(block => block.kind === 'agent-text' && block.id.startsWith('a2'))
        expect((secondAssistant as any)?.roundSummary).toBeUndefined()
    })

    it('keeps a sidechain result summary on the subagent card instead of the next root response', () => {
        const summary = {
            modelUsage: { 'claude-opus-5': { inputTokens: 10, outputTokens: 2 } },
            totalCostUsd: 0.01,
            numTurns: 1,
            durationMs: 800
        }
        const messages: NormalizedMessage[] = [
            {
                id: 'agent-tool', localId: null, createdAt: 1, role: 'agent', isSidechain: false,
                content: [{
                    type: 'tool-call', id: 'toolu-agent-1', name: 'Agent',
                    input: { prompt: 'inspect the code', subagent_type: 'general-purpose' },
                    description: null, uuid: 'root-1', parentUUID: null
                }]
            },
            {
                id: 'sidechain-answer', localId: null, createdAt: 2, role: 'agent', isSidechain: true,
                parentToolUseId: 'toolu-agent-1',
                content: [{ type: 'text', text: 'subagent answer', uuid: 'side-1', parentUUID: null }]
            },
            {
                id: 'sidechain-summary', localId: null, createdAt: 3, role: 'event', isSidechain: true,
                parentToolUseId: 'toolu-agent-1',
                content: { type: 'turn-summary', summary } as any
            },
            {
                id: 'root-answer', localId: null, createdAt: 4, role: 'agent', isSidechain: false,
                content: [{ type: 'text', text: 'root answer', uuid: 'root-2', parentUUID: 'root-1' }]
            }
        ]

        const reduced = reduceChatBlocks(messages, null)
        const agentCard = reduced.blocks.find(block => block.kind === 'tool-call')
        const sidechainAnswer = agentCard?.kind === 'tool-call'
            ? agentCard.children.find(block => block.kind === 'agent-text')
            : undefined
        const rootAnswer = reduced.blocks.find(block => block.kind === 'agent-text')

        expect(sidechainAnswer?.kind === 'agent-text' ? sidechainAnswer.roundSummary : undefined).toEqual(summary)
        expect(rootAnswer?.kind === 'agent-text' ? rootAnswer.roundSummary : undefined).toBeUndefined()
    })

    it('keeps a late result summary when reconciling an existing assistant block', () => {
        const summary = {
            usage: { input_tokens: 10, output_tokens: 2 },
            modelUsage: { 'claude-haiku-4-5': { inputTokens: 10, outputTokens: 2 } },
            totalCostUsd: 0.02,
            numTurns: 1,
            durationMs: 1200
        }
        const baseMessages: NormalizedMessage[] = [
            userMessage('u1', 'hello', 1),
            {
                id: 'a1', localId: 'turn-1', createdAt: 2, role: 'agent', isSidechain: false,
                content: [{ type: 'text', text: 'answer', uuid: 'a1', parentUUID: null }]
            }
        ]
        const before = reduceChatBlocks(baseMessages, null)
        const previousById = new Map(before.blocks.map(block => [block.id, block]))
        const after = reduceChatBlocks([
            ...baseMessages,
            {
                id: 'summary', localId: null, createdAt: 3, role: 'event', isSidechain: false,
                content: { type: 'turn-summary', summary } as any
            }
        ], null)

        const reconciled = reconcileChatBlocks(after.blocks, previousById)
        const assistant = reconciled.blocks.find(block => block.kind === 'agent-text')
        expect(assistant?.kind === 'agent-text' ? assistant.roundSummary : undefined).toEqual(summary)
    })
    it('keeps a late Codex round summary on the first visible response block through tool updates and title event', () => {
        const wire = [
            decryptedMessage('u', { role: 'user', content: { type: 'text', text: 'prompt' } }, 1),
            decryptedMessage('tool-pending', { role: 'agent', content: { type: 'codex', data: { type: 'tool-call', name: 'unknown', callId: 'call_fixture', input: {}, status: 'pending' } } }, 2),
            decryptedMessage('tool-running-1', { role: 'agent', content: { type: 'codex', data: { type: 'tool-call', name: 'read_file', callId: 'call_fixture', input: { path: 'fixture.txt' }, status: 'in_progress' } } }, 3),
            decryptedMessage('tool-running-2', { role: 'agent', content: { type: 'codex', data: { type: 'tool-call', name: 'read_file', callId: 'call_fixture', input: { path: 'fixture.txt' }, progress: { completed: 1 }, status: 'in_progress' } } }, 4),
            decryptedMessage('tool-running-3', { role: 'agent', content: { type: 'codex', data: { type: 'tool-call', name: 'Read', callId: 'call_fixture', input: { path: 'fixture.txt' }, status: 'in_progress' } } }, 5),
            decryptedMessage('result', { role: 'agent', content: { type: 'codex', data: { type: 'tool-call-result', callId: 'call_fixture', output: 'ok' } } }, 6),
            decryptedMessage('usage1', { role: 'agent', content: { type: 'codex', data: { type: 'token_count', info: { total: { inputTokens: 1, outputTokens: 1 } } } } }, 7),
            decryptedMessage('answer', { role: 'agent', content: { type: 'codex', data: { type: 'message', message: 'fixture final answer' } } }, 8),
            decryptedMessage('usage2', { role: 'agent', content: { type: 'codex', data: { type: 'token_count', info: { total: { inputTokens: 2, outputTokens: 2 } } } } }, 9),
            decryptedMessage('title', { role: 'agent', content: { type: 'output', data: { type: 'summary', summary: 'title' } } }, 10),
            decryptedMessage('round', { role: 'agent', content: { type: 'codex', data: { type: 'round-summary', summary: { usage: { input_tokens: 3, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, modelUsage: { 'fixture/model': { inputTokens: 3, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } }, num_turns: 2, duration_ms: 10, generation_ms: 500, generation_output_tokens: 2 } } } }, 11),
            decryptedMessage('ready', { role: 'agent', content: { type: 'codex', data: { type: 'ready' } } }, 12)
        ].map(normalizeDecryptedMessage).filter((message): message is NormalizedMessage => message !== null)
        const before = reduceChatBlocks(wire.slice(0, -2), null)
        const after = reduceChatBlocks(wire, null)
        const reconciled = reconcileChatBlocks(after.blocks, new Map(before.blocks.map(block => [block.id, block])))
        const beforeVisible = buildVisibleChatBlocks(before.blocks, { hasMoreMessages: false })
        const visible = buildVisibleChatBlocks(reconciled.blocks, { hasMoreMessages: false })

        expect(visible.map(block => block.kind)).toEqual(['user-text', 'tool-call', 'agent-text', 'agent-event'])
        const firstVisibleAssistant = visible.find(block => block.kind === 'tool-call')
        expect(firstVisibleAssistant?.kind === 'tool-call' ? firstVisibleAssistant.id : null).toBe('call_fixture')
        expect(firstVisibleAssistant?.kind === 'tool-call' ? firstVisibleAssistant.tool.name : null).toBe('Read')
        expect(firstVisibleAssistant?.kind === 'tool-call' ? firstVisibleAssistant.tool.state : null).toBe('completed')
        expect(firstVisibleAssistant?.kind === 'tool-call' ? firstVisibleAssistant.roundSummary : undefined).toMatchObject({ numTurns: 2, durationMs: 10, generationMs: 500, generationOutputTokens: 2 })

        const aggregate = aggregateResponseGroups(visible).get('call_fixture')
        expect(aggregate?.roundSummary).toMatchObject({ numTurns: 2, durationMs: 10, generationMs: 500, generationOutputTokens: 2 })

        const beforeFirst = beforeVisible.find(block => block.kind === 'tool-call')
        const afterFirst = visible.find(block => block.kind === 'tool-call')
        expect(afterFirst).not.toBe(beforeFirst)
        const wrapperCache = new WeakMap<VisibleChatBlock, BlockWithThreadMessageId>()
        const beforeWrapper = assignThreadMessageIdsWithStableWrappers(beforeVisible, wrapperCache).find(({ block }) => block.kind === 'tool-call')
        const afterWrapper = assignThreadMessageIdsWithStableWrappers(visible, wrapperCache).find(({ block }) => block.kind === 'tool-call')
        expect(afterWrapper).not.toBe(beforeWrapper)
    })

    it('does not attach a summary across the latest user boundary', () => {
        const summary = { modelUsage: { 'fixture/model': { inputTokens: 3, outputTokens: 2 } }, numTurns: 2, durationMs: 10 }
        const reduced = reduceChatBlocks([
            userMessage('first-user', 'first prompt', 1),
            { id: 'first-answer', localId: null, createdAt: 2, role: 'agent', isSidechain: false, content: [{ type: 'text', text: 'first answer', uuid: 'first-answer', parentUUID: null }] },
            userMessage('second-user', 'second prompt', 3),
            eventMessage('title-event', 'fixture title', 4),
            { id: 'summary', localId: null, createdAt: 5, role: 'event', isSidechain: false, content: { type: 'turn-summary', summary } as any }
        ], null)
        const firstAnswer = reduced.blocks.find(block => block.kind === 'agent-text' && block.text === 'first answer')
        expect(firstAnswer?.kind === 'agent-text' ? firstAnswer.roundSummary : undefined).toBeUndefined()
    })


    it('keeps terminal stream source IDs when reconciling unchanged text', () => {
        const previous: AgentTextBlock = {
            kind: 'agent-text',
            id: 'stream-1',
            sourceMessageIds: ['live-row'],
            localId: null,
            createdAt: 2,
            text: 'same answer'
        }
        const next: AgentTextBlock = {
            ...previous,
            sourceMessageIds: ['live-row', 'terminal-row'],
            createdAt: 3
        }

        const reconciled = reconcileChatBlocks([next], new Map([[previous.id, previous]]))
        const assistant = reconciled.blocks[0]

        expect(assistant).toBe(next)
        expect(assistant.kind === 'agent-text' ? assistant.sourceMessageIds : undefined)
            .toEqual(['live-row', 'terminal-row'])
    })
})
