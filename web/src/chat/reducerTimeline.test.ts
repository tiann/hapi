import { describe, expect, it } from 'vitest'
import { reduceTimeline } from './reducerTimeline'
import { buildMessageMetadataLabels } from '@/components/AssistantChat/messages/MessageMetadata'
import { normalizeAgentRecord } from './normalizeAgent'
import { aggregateResponseGroups } from '@/lib/assistant-runtime'
import { buildVisibleChatBlocks } from './toolGroups'
import { toolDurationMs } from '@/components/ToolCard/toolDuration'
import type { TracedMessage } from './tracer'

function makeContext() {
    return {
        permissionsById: new Map(),
        groups: new Map(),
        consumedGroupIds: new Set<string>(),
        titleChangesByToolUseId: new Map(),
        emittedTitleChangeToolUseIds: new Set<string>()
    }
}

function makeUserMessage(text: string, overrides?: Partial<TracedMessage>): TracedMessage {
    return {
        id: 'msg-1',
        localId: null,
        createdAt: 1_700_000_000_000,
        role: 'user',
        content: { type: 'text', text },
        isSidechain: false,
        ...overrides
    } as TracedMessage
}

function makeAgentMessage(text: string, overrides?: Partial<TracedMessage>): TracedMessage {
    return {
        id: 'msg-agent-1',
        localId: null,
        createdAt: 1_700_000_000_000,
        role: 'agent',
        content: [{ type: 'text', text, uuid: 'u-1', parentUUID: null }],
        isSidechain: false,
        ...overrides
    } as TracedMessage
}

describe('reduceTimeline', () => {
    it('clears an existing Cursor plan card in place', () => {
        const plan = normalizeAgentRecord('plan', null, 1_700_000_000_000, {
            type: 'codex', data: { type: 'plan', entries: [{ content: 'Previous task' }] }
        }) as TracedMessage
        const clear = normalizeAgentRecord('clear', null, 1_700_000_000_001, {
            type: 'codex', data: { type: 'plan', entries: [] }
        }) as TracedMessage
        const { blocks } = reduceTimeline([plan, clear], makeContext())

        expect(blocks).toMatchObject([{ kind: 'tool-call', tool: { input: { plan: [] }, result: { plan: [] } } }])
    })

    it('renders user text as user-text block', () => {
        const text = 'Hello, this is a normal message'
        const { blocks } = reduceTimeline([makeUserMessage(text)], makeContext())

        expect(blocks).toHaveLength(1)
        expect(blocks[0].kind).toBe('user-text')
    })

    it('does not filter XML-like user text (filtering is in normalize layer)', () => {
        const text = '<task-notification> <summary>Some task</summary> </task-notification>'
        const { blocks } = reduceTimeline([makeUserMessage(text)], makeContext())

        expect(blocks).toHaveLength(1)
        expect(blocks[0].kind).toBe('user-text')
    })

    it('suppresses "No response requested." when parentUUID points to an injected turn', () => {
        // Simulate: sidechain message with uuid 'injected-uuid', then sentinel reply pointing to it
        const injectedMsg: TracedMessage = {
            id: 'msg-injected',
            localId: null,
            createdAt: 1_700_000_000_000,
            role: 'agent',
            content: [{ type: 'sidechain', uuid: 'injected-uuid', prompt: '<task-notification>...</task-notification>' }],
            isSidechain: true
        } as TracedMessage

        const sentinelMsg: TracedMessage = {
            id: 'msg-sentinel',
            localId: null,
            createdAt: 1_700_000_001_000,
            role: 'agent',
            content: [{ type: 'text', text: 'No response requested.', uuid: 'u-1', parentUUID: 'injected-uuid' }],
            isSidechain: false
        } as TracedMessage

        const { blocks } = reduceTimeline([injectedMsg, sentinelMsg], makeContext())
        const textBlocks = blocks.filter(b => b.kind === 'agent-text')
        expect(textBlocks).toHaveLength(0)
    })

    it('keeps "No response requested." when parentUUID points to a normal turn (not injected)', () => {
        // parentUUID points to a normal assistant message, not an injected turn
        const normalMsg: TracedMessage = {
            id: 'msg-normal',
            localId: null,
            createdAt: 1_700_000_000_000,
            role: 'agent',
            content: [{ type: 'text', text: 'Hello!', uuid: 'normal-uuid', parentUUID: null }],
            isSidechain: false
        } as TracedMessage

        const replyMsg: TracedMessage = {
            id: 'msg-reply',
            localId: null,
            createdAt: 1_700_000_001_000,
            role: 'agent',
            content: [{ type: 'text', text: 'No response requested.', uuid: 'u-2', parentUUID: 'normal-uuid' }],
            isSidechain: false
        } as TracedMessage

        const { blocks } = reduceTimeline([normalMsg, replyMsg], makeContext())
        const textBlocks = blocks.filter(b => b.kind === 'agent-text')
        // Should be 2: "Hello!" + "No response requested." (not filtered because parent is normal)
        expect(textBlocks).toHaveLength(2)
    })

    it('keeps "No response requested." when parentUUID is null (first message)', () => {
        const { blocks } = reduceTimeline([makeAgentMessage('No response requested.')], makeContext())
        const textBlocks = blocks.filter(b => b.kind === 'agent-text')
        expect(textBlocks).toHaveLength(1)
    })

    it('keeps "No response requested." when message also has other blocks (e.g. tool calls)', () => {
        const injectedMsg: TracedMessage = {
            id: 'msg-injected',
            localId: null,
            createdAt: 1_700_000_000_000,
            role: 'agent',
            content: [{ type: 'sidechain', uuid: 'injected-uuid', prompt: 'system content' }],
            isSidechain: true
        } as TracedMessage

        const multiMsg: TracedMessage = {
            id: 'msg-multi',
            localId: null,
            createdAt: 1_700_000_001_000,
            role: 'agent',
            content: [
                { type: 'text', text: 'No response requested.', uuid: 'u-1', parentUUID: 'injected-uuid' },
                { type: 'tool-call', id: 'tc-1', name: 'Bash', input: { command: 'ls' }, description: null, uuid: 'u-1', parentUUID: 'injected-uuid' }
            ],
            isSidechain: false
        } as TracedMessage

        const { blocks } = reduceTimeline([injectedMsg, multiMsg], makeContext())
        const textBlocks = blocks.filter(b => b.kind === 'agent-text')
        expect(textBlocks).toHaveLength(1)
    })

    it('keeps normal assistant text blocks', () => {
        const { blocks } = reduceTimeline([makeAgentMessage('Here is the answer.')], makeContext())

        const textBlocks = blocks.filter(b => b.kind === 'agent-text')
        expect(textBlocks).toHaveLength(1)
    })

    it('extracts task-notification summary as event from sidechain block', () => {
        const msg: TracedMessage = {
            id: 'msg-notif',
            localId: null,
            createdAt: 1_700_000_000_000,
            role: 'agent',
            content: [{ type: 'sidechain', uuid: 'n-1', prompt: '<task-notification> <summary>Background command stopped</summary> </task-notification>' }],
            isSidechain: true
        } as TracedMessage

        const { blocks } = reduceTimeline([msg], makeContext())
        const events = blocks.filter(b => b.kind === 'agent-event')
        expect(events).toHaveLength(1)
        expect((events[0] as any).event.message).toBe('Background command stopped')
    })

    function backgroundCall(createdAt: number): TracedMessage {
        return {
            id: `msg-call-${createdAt}`,
            localId: null,
            createdAt,
            role: 'agent',
            content: [{
                type: 'tool-call',
                id: 'call-bg',
                name: 'Bash',
                input: { command: 'sleep 30' },
                description: null,
                uuid: `u-call-${createdAt}`,
                parentUUID: null
            }],
            isSidechain: false
        } as unknown as TracedMessage
    }

    function backgroundResult(
        content: string,
        background: unknown,
        createdAt: number,
        options?: { isError?: boolean; agentTimestamp?: number | null }
    ): TracedMessage {
        return {
            id: `msg-result-${createdAt}`,
            localId: null,
            createdAt,
            ...(options?.agentTimestamp !== undefined ? { agentTimestamp: options.agentTimestamp } : {}),
            role: 'agent',
            content: [{
                type: 'tool-result',
                tool_use_id: 'call-bg',
                content,
                is_error: options?.isError ?? false,
                uuid: `u-result-${createdAt}`,
                parentUUID: null,
                ...(background === undefined ? {} : { background })
            }],
            isSidechain: false
        } as unknown as TracedMessage
    }

    function backgroundCard(messages: TracedMessage[]) {
        const { blocks } = reduceTimeline(messages, makeContext())
        return blocks.find((block) => block.kind === 'tool-call') as Extract<typeof blocks[number], { kind: 'tool-call' }>
    }

    it('replaces the Claude launch text with the completion summary on success and failure', () => {
        const start = { moment: 'start', terminal: { status: 'running' } }
        const complete = {
            moment: 'complete', terminal: { status: 'exited', exitCode: 0 }
        }
        const succeeded = backgroundCard([
            backgroundCall(1_700_000_000_000),
            backgroundResult('Command running in background with ID: bash_1', start, 1_700_000_001_000),
            backgroundResult('Background command "bun test" completed (exit code 0)', complete, 1_700_000_010_000)
        ])

        expect(succeeded.tool.state).toBe('completed')
        expect(succeeded.tool.result).toBe('Background command "bun test" completed (exit code 0)')
        expect(succeeded.tool.background).toEqual(complete)

        const failedRef = {
            moment: 'complete', terminal: { status: 'exited', exitCode: 1 }
        }
        const failed = backgroundCard([
            backgroundCall(1_700_000_000_000),
            backgroundResult('Command running in background with ID: bash_2', start, 1_700_000_001_000),
            backgroundResult(
                'Background command "Spawn two research jobs and wait" failed with exit code 1',
                failedRef,
                1_700_000_010_000,
                { isError: true }
            )
        ])

        expect(failed.tool.state).toBe('error')
        expect(failed.tool.result).toBe('Background command "Spawn two research jobs and wait" failed with exit code 1')
        expect(failed.tool.background).toEqual(failedRef)
    })

    it('replaces an agy placeholder with the completion output', () => {
        const start = { moment: 'start', terminal: { status: 'running' } }
        const complete = {
            moment: 'complete', terminal: { status: 'exited', exitCode: 0 }
        }
        const card = backgroundCard([
            backgroundCall(1_700_000_000_000),
            backgroundResult('Running in the background. The result appears when agy reports it.', start, 1_700_000_001_000),
            backgroundResult('done', complete, 1_700_000_010_000)
        ])

        expect(card.tool.result).toBe('done')
        expect(card.tool.background).toEqual(complete)
    })

    it('does not let a replayed start result overwrite a completed result or its completion time', () => {
        const complete = {
            moment: 'complete', terminal: { status: 'exited', exitCode: 0 }
        }
        const stale = { moment: 'start', terminal: { status: 'running' } }
        const card = backgroundCard([
            backgroundCall(1_700_000_000_000),
            backgroundResult('done', complete, 1_700_000_005_000),
            backgroundResult('Running in the background.', stale, 1_700_000_009_000)
        ])

        expect(card.tool.result).toBe('done')
        expect(card.tool.completedAt).toBe(1_700_000_005_000)
        expect(card.tool.background).toEqual(complete)
    })

    it('keeps error state and execCompletedAt when a late start arrives after completion', () => {
        const failed = { moment: 'complete', terminal: { status: 'exited', exitCode: 1 } }
        const start = { moment: 'start', terminal: { status: 'running' } }
        const card = backgroundCard([
            backgroundCall(1_700_000_000_000),
            backgroundResult('failed output', failed, 1_700_000_005_000, { isError: true }),
            backgroundResult('Command running in background with ID: bash_1', start, 1_700_000_009_000, {
                isError: false,
                agentTimestamp: 1_700_000_001_000
            })
        ])

        expect(card.tool.state).toBe('error')
        expect(card.tool.result).toBe('failed output')
        expect(card.tool.completedAt).toBe(1_700_000_005_000)
        expect(card.tool.execCompletedAt).toBeNull()
        expect(card.tool.background).toEqual(failed)
    })

    it('suppresses sentinel reply to task-notification (summary path)', () => {
        const notifMsg: TracedMessage = {
            id: 'msg-notif',
            localId: null,
            createdAt: 1_700_000_000_000,
            role: 'agent',
            content: [{ type: 'sidechain', uuid: 'notif-uuid', prompt: '<task-notification> <summary>Done</summary> </task-notification>' }],
            isSidechain: true
        } as TracedMessage

        const sentinelMsg: TracedMessage = {
            id: 'msg-sentinel',
            localId: null,
            createdAt: 1_700_000_001_000,
            role: 'agent',
            content: [{ type: 'text', text: 'No response requested.', uuid: 'u-1', parentUUID: 'notif-uuid' }],
            isSidechain: false
        } as TracedMessage

        const { blocks } = reduceTimeline([notifMsg, sentinelMsg], makeContext())
        const textBlocks = blocks.filter(b => b.kind === 'agent-text')
        expect(textBlocks).toHaveLength(0)
        // But the event should still be present
        const events = blocks.filter(b => b.kind === 'agent-event')
        expect(events).toHaveLength(1)
    })

    it('merges turn-duration event into assistant block by targetMessageId', () => {
        const assistantMsg = makeAgentMessage('Thinking...', { id: 'target-msg-id' })
        const durationEvent: TracedMessage = {
            id: 'event-1',
            role: 'event',
            createdAt: 1_700_000_002_000,
            content: { type: 'turn-duration', durationMs: 1500, targetMessageId: 'target-msg-id' }
        } as TracedMessage

        const { blocks } = reduceTimeline([assistantMsg, durationEvent], makeContext())
        const agentTextBlock = blocks.find(b => b.kind === 'agent-text') as any
        expect(agentTextBlock).toBeDefined()
        expect(agentTextBlock.durationMs).toBe(1500)
    })

    it('attaches marked top-level Codex usage as a one-turn Round summary', () => {
        const assistant = makeAgentMessage('Codex answer', {
            id: 'codex-answer',
            model: 'gpt-5.4'
        })
        const tokenCount: TracedMessage = {
            id: 'codex-token-count',
            localId: null,
            createdAt: 1_700_000_002_000,
            role: 'event',
            content: {
                type: 'token-count',
                provider: 'codex',
                model: 'gpt-5.4',
                info: {}
            },
            usage: { input_tokens: 100, output_tokens: 10 },
            isSidechain: false
        } as TracedMessage

        const { blocks } = reduceTimeline([assistant, tokenCount], makeContext())
        expect(blocks).toMatchObject([{
            kind: 'agent-text',
            roundSummary: {
                usage: { input_tokens: 100, output_tokens: 10 },
                modelUsage: {
                    'gpt-5.4': { inputTokens: 100, outputTokens: 10 }
                },
                numTurns: 1
            }
        }])
    })

    it.each([false, true])('preserves persisted Codex duration through hydration and tail reload (usage first: %s)', (usageFirst) => {
        const usage = { type: 'token_count', flavor: 'codex', model: 'gpt-5.4',
            info: { last_token_usage: { input_tokens: 100, output_tokens: 10 } } }
        const duration = { type: 'turn_duration', flavor: 'codex', durationMs: 39_426 }
        const tail = [
            { type: 'message', message: 'Completed answer' },
            ...(usageFirst ? [usage, duration] : [duration, usage]),
            // A late usage update must not erase the persisted duration.
            usage
        ].map((data, index) => normalizeAgentRecord(`tail-${index}`, null, 100_000 + index, { type: 'codex', data: { ...data, turn_id: 'round' } })).filter((message): message is TracedMessage => message !== null)
        for (const withUser of [true, false]) {
            const messages = withUser
                ? [makeUserMessage('prompt', { invokedAt: 1 }), ...tail]
                : JSON.parse(JSON.stringify(tail)) as TracedMessage[]
            const { blocks } = reduceTimeline(messages, makeContext())
            const visible = buildVisibleChatBlocks(blocks, { hasMoreMessages: !withUser })
            const summary = aggregateResponseGroups(visible).get('tail-0:0')?.roundSummary
            expect(summary).toMatchObject({ provider: 'codex', durationMs: 39_426, numTurns: 1,
                usage: { input_tokens: 100, output_tokens: 10 },
                modelUsage: { 'gpt-5.4': { inputTokens: 100, outputTokens: 10 } } })
        }
    })

    it('keeps the existing latest-usage model policy when a persisted duration is present', () => {
        const messages = [
            { type: 'message', message: 'answer' },
            { type: 'turn_duration', flavor: 'codex', durationMs: 1000 },
            ...['old-model', 'new-model'].map(model => ({ type: 'token_count', flavor: 'codex', model,
                info: { last_token_usage: { input_tokens: 100, output_tokens: 10 } } }))
        ].map((data, index) => normalizeAgentRecord(`model-${index}`, null, index, { type: 'codex', data: { ...data, turn_id: 'round' } }))
            .filter((message): message is TracedMessage => message !== null)
        const { blocks } = reduceTimeline(messages, makeContext())
        expect(blocks[0]).toMatchObject({ roundSummary: { durationMs: 1000,
            modelUsage: { 'new-model': { inputTokens: 100, outputTokens: 10 } } } })
        expect((blocks[0] as { roundSummary?: { modelUsage: unknown } }).roundSummary?.modelUsage).not.toHaveProperty('old-model')
    })

    it.each(['message', 'tool-call'] as const)('binds late metadata to its %s turn across queued user messages', (type) => {
        const wire = (id: string, turn_id: string, data: Record<string, unknown>) => normalizeAgentRecord(id, null, 1000, {
            type: 'codex', data: { ...data, turn_id }
        })!
        const answer = type === 'message' ? { type, message: 'first answer' }
            : { type, name: 'ExitPlanMode', callId: 'plan-first', input: { plan: '# First' } }
        const first = wire('first', 'turn-1', answer)
        const second = wire('second', 'turn-2', { type: 'message', message: 'second answer' })
        const usage = (turnId: string) => wire(`usage-${turnId}`, turnId, { type: 'token_count', flavor: 'codex',
            model: 'gpt-5.4', info: { last_token_usage: { input_tokens: 100, output_tokens: 10 } } })
        const duration = wire('duration', 'turn-1', { type: 'turn_duration', flavor: 'codex', durationMs: 39_426 })
        const { blocks } = reduceTimeline([first, makeUserMessage('queued next prompt'), second, usage('turn-2'), duration, usage('turn-1')], makeContext())
        const firstBlock = blocks.find(block => block.kind === (type === 'message' ? 'agent-text' : 'tool-call'))!
        expect(firstBlock).toMatchObject({ roundSummary: { turnId: 'turn-1', durationMs: 39_426, numTurns: 1 } })
        const secondBlock = blocks.find(block => block.id === 'second:0')!
        expect(secondBlock).toMatchObject({ roundSummary: { turnId: 'turn-2', numTurns: 1 } })
        expect((secondBlock as { roundSummary?: { durationMs?: number } }).roundSummary?.durationMs).toBeUndefined()
    })

    it('does not carry a previous native turn duration into a later summary in the same response group', () => {
        const messages = [
            { turn_id: 'first', type: 'message', message: 'first' },
            { turn_id: 'first', type: 'turn_duration', flavor: 'codex', durationMs: 1000 },
            { turn_id: 'second', type: 'message', message: 'second' },
            { turn_id: 'second', type: 'token_count', flavor: 'codex', model: 'gpt-5.4',
                info: { last_token_usage: { input_tokens: 100, output_tokens: 10 } } }
        ].map((data, index) => normalizeAgentRecord(`turn-${index}`, null, index, { type: 'codex', data })!)
        const { blocks } = reduceTimeline(messages, makeContext())
        expect(blocks[0]).toMatchObject({ roundSummary: { turnId: 'second', numTurns: 1 } })
        expect((blocks[0] as { roundSummary?: { durationMs?: number } }).roundSummary?.durationMs).toBeUndefined()
    })

    it('keeps legacy Codex Round usage when the persisted answer has no native turn ID', () => {
        const messages = [
            { type: 'message', message: 'legacy answer' },
            { type: 'token_count', flavor: 'codex', turn_id: 'turn', model: 'gpt-5.4',
                info: { last_token_usage: { input_tokens: 100, output_tokens: 10 } } },
            { type: 'turn_duration', flavor: 'codex', turn_id: 'turn', durationMs: 39_426 }
        ].map((data, index) => normalizeAgentRecord(`legacy-${index}`, null, index, { type: 'codex', data })!)
        const { blocks } = reduceTimeline(messages, makeContext())
        expect(blocks[0]).toMatchObject({ roundSummary: { provider: 'codex', numTurns: 1,
            usage: { input_tokens: 100, output_tokens: 10 },
            modelUsage: { 'gpt-5.4': { inputTokens: 100, outputTokens: 10 } } } })
        expect((blocks[0] as { roundSummary?: { durationMs?: number } }).roundSummary?.durationMs).toBeUndefined()
    })

    it('keeps the generation pair when token usage arrives after the turn duration', () => {
        const messages = [
            { turn_id: 'turn', type: 'message', message: 'answer' },
            { turn_id: 'turn', type: 'turn_duration', flavor: 'codex', durationMs: 4_000, generationMs: 2_200, generationOutputTokens: 50 },
            { turn_id: 'turn', type: 'token_count', flavor: 'codex', model: 'gpt-5.4',
                info: { last_token_usage: { input_tokens: 100, output_tokens: 10 } } }
        ].map((data, index) => normalizeAgentRecord(`late-usage-${index}`, null, index, { type: 'codex', data })!)
        const { blocks } = reduceTimeline(messages, makeContext())
        expect(blocks[0]).toMatchObject({ roundSummary: { provider: 'codex', turnId: 'turn', numTurns: 1,
            durationMs: 4_000, generationMs: 2_200, generationOutputTokens: 50,
            usage: { input_tokens: 100, output_tokens: 10 },
            modelUsage: { 'gpt-5.4': { inputTokens: 100, outputTokens: 10 } } } })
        expect(buildMessageMetadataLabels({ roundSummary: (blocks[0] as { roundSummary?: Record<string, unknown> }).roundSummary as never }))
            .toContain('Round: 4s · 1 turn · 22.7 tok/s')
    })

    it('carries the Codex generation pair into the round summary for the tok/s footer', () => {
        const messages = [
            { turn_id: 'turn', type: 'message', message: 'answer' },
            { turn_id: 'turn', type: 'token_count', flavor: 'codex', model: 'gpt-5.4',
                info: { last_token_usage: { input_tokens: 100, output_tokens: 10 } } },
            { turn_id: 'turn', type: 'turn_duration', flavor: 'codex', durationMs: 4_000, generationMs: 2_200, generationOutputTokens: 50 }
        ].map((data, index) => normalizeAgentRecord(`generation-${index}`, null, index, { type: 'codex', data })!)
        const { blocks } = reduceTimeline(messages, makeContext())
        expect(blocks[0]).toMatchObject({ roundSummary: { provider: 'codex', turnId: 'turn',
            durationMs: 4_000, generationMs: 2_200, generationOutputTokens: 50 } })
        expect(buildMessageMetadataLabels({ roundSummary: (blocks[0] as { roundSummary?: Record<string, unknown> }).roundSummary as never }))
            .toContain('Round: 4s · 1 turn · 22.7 tok/s')
    })

    it('rejects unmatched Codex metadata when the response has a different native turn ID', () => {
        const messages = [
            { type: 'message', message: 'new answer', turn_id: 'new' },
            { type: 'token_count', flavor: 'codex', turn_id: 'old', model: 'gpt-5.4',
                info: { last_token_usage: { input_tokens: 100, output_tokens: 10 } } },
            { type: 'turn_duration', flavor: 'codex', turn_id: 'old', durationMs: 39_426 }
        ].map((data, index) => normalizeAgentRecord(`unmatched-${index}`, null, index, { type: 'codex', data })!)
        const { blocks } = reduceTimeline(messages, makeContext())
        expect((blocks[0] as { roundSummary?: unknown }).roundSummary).toBeUndefined()
    })

    it('ignores older Codex metadata after a newer native turn summary in the same group', () => {
        const messages = [
            { turn_id: 'first', type: 'message', message: 'first' },
            { turn_id: 'second', type: 'message', message: 'second' },
            { turn_id: 'second', type: 'token_count', flavor: 'codex', model: 'new-model',
                info: { last_token_usage: { input_tokens: 200, output_tokens: 20 } } },
            { turn_id: 'first', type: 'turn_duration', flavor: 'codex', durationMs: 1000 },
            { turn_id: 'first', type: 'token_count', flavor: 'codex', model: 'old-model',
                info: { last_token_usage: { input_tokens: 100, output_tokens: 10 } } }
        ].map((data, index) => normalizeAgentRecord(`late-${index}`, null, index, { type: 'codex', data })!)
        const { blocks } = reduceTimeline(messages, makeContext())
        expect(blocks[0]).toMatchObject({ roundSummary: { turnId: 'second',
            usage: { input_tokens: 200, output_tokens: 20 },
            modelUsage: { 'new-model': { inputTokens: 200, outputTokens: 20 } } } })
        expect((blocks[0] as { roundSummary?: { durationMs?: number } }).roundSummary?.durationMs).toBeUndefined()
    })

    it('preserves completed Round summaries on plan cards scoped to each native turn', () => {
        const messages: TracedMessage[] = []
        for (const [index, turnId] of ['first', 'second'].entries()) {
            messages.push(makeUserMessage(`prompt ${turnId}`, { id: `user-${turnId}` }))
            const callId = `codex-plan-state:${turnId}`
            for (const [messageIndex, data] of [
                { type: 'tool-call', name: 'update_plan', callId, input: { plan: [{ step: turnId, status: 'completed' }] } },
                { type: 'tool-call-result', callId, output: { status: 'updated' } },
                { type: 'message', message: `${turnId} answer` },
                { type: 'token_count', flavor: 'codex', model: 'gpt-5.4',
                    info: { last_token_usage: { input_tokens: 100 * (index + 1), output_tokens: 10 } } },
                { type: 'turn_duration', flavor: 'codex', durationMs: 1000 * (index + 1) }
            ].entries()) {
                messages.push(normalizeAgentRecord(`${turnId}-${messageIndex}`, null, messages.length,
                    { type: 'codex', data: { ...data, turn_id: turnId } })!)
            }
        }
        const { blocks } = reduceTimeline(messages, makeContext())
        const plans = blocks.filter(block => block.kind === 'tool-call')
        expect(plans).toHaveLength(2)
        for (const [index, plan] of plans.entries()) {
            expect(plan).toMatchObject({ roundSummary: { turnId: index === 0 ? 'first' : 'second',
                durationMs: 1000 * (index + 1), usage: { input_tokens: 100 * (index + 1) } } })
        }
    })

    it('does not derive a Round summary from unmarked token usage', () => {
        const assistant = makeAgentMessage('Imported Codex answer', {
            id: 'imported-codex-answer',
            model: 'gpt-5.4'
        })
        const tokenCount: TracedMessage = {
            id: 'imported-codex-token-count',
            localId: null,
            createdAt: 1_700_000_002_000,
            role: 'event',
            content: {
                type: 'token-count',
                info: {}
            },
            usage: { input_tokens: 100, output_tokens: 10 },
            isSidechain: false
        } as TracedMessage

        const { blocks } = reduceTimeline([assistant, tokenCount], makeContext())
        expect(blocks[0]).not.toHaveProperty('roundSummary')
    })

    it('merges turn-duration event into the last assistant block as fallback', () => {
        const assistantMsg = makeAgentMessage('Hello')
        const durationEvent: TracedMessage = {
            id: 'event-1',
            role: 'event',
            createdAt: 1_700_000_002_000,
            content: { type: 'turn-duration', durationMs: 2500 } // No targetMessageId
        } as TracedMessage

        const { blocks } = reduceTimeline([assistantMsg, durationEvent], makeContext())
        const agentTextBlock = blocks.find(b => b.kind === 'agent-text') as any
        expect(agentTextBlock).toBeDefined()
        expect(agentTextBlock.durationMs).toBe(2500)
    })

    it('propagates model information to assistant blocks', () => {
        const assistantMsg = makeAgentMessage('Hello', { model: 'claude-3-opus' })
        const { blocks } = reduceTimeline([assistantMsg], makeContext())

        const agentTextBlock = blocks.find(b => b.kind === 'agent-text') as any
        expect(agentTextBlock).toBeDefined()
        expect(agentTextBlock.model).toBe('claude-3-opus')
    })

    it('preserves per-message model across mid-session model switches', () => {
        const earlier = makeAgentMessage('Earlier reply', {
            id: 'msg-earlier',
            createdAt: 1_700_000_000_000,
            model: 'claude-3-opus'
        })
        const later = makeAgentMessage('Later reply', {
            id: 'msg-later',
            createdAt: 1_700_000_001_000,
            model: 'gemini-3-flash-preview',
            content: [{ type: 'text', text: 'Later reply', uuid: 'u-2', parentUUID: null }]
        })

        const { blocks } = reduceTimeline([earlier, later], makeContext())
        const earlierBlock = blocks.find(b => b.id === 'msg-earlier:0') as any
        const laterBlock = blocks.find(b => b.id === 'msg-later:0') as any
        expect(earlierBlock.model).toBe('claude-3-opus')
        expect(laterBlock.model).toBe('gemini-3-flash-preview')
    })

    it('leaves model undefined when message lacks per-message model', () => {
        const assistantMsg = makeAgentMessage('Hello without model')
        const { blocks } = reduceTimeline([assistantMsg], makeContext())

        const agentTextBlock = blocks.find(b => b.kind === 'agent-text') as any
        expect(agentTextBlock).toBeDefined()
        expect(agentTextBlock.model).toBeUndefined()
    })

    it('drops empty reasoning so it does not split adjacent tool calls', () => {
        const row = (id: string, content: unknown[], offset: number): TracedMessage => ({
            id,
            localId: null,
            createdAt: 1_700_000_000_000 + offset,
            role: 'agent',
            content,
            isSidechain: false
        } as TracedMessage)
        const toolCall = (id: string) => ({
            type: 'tool-call', id, name: 'Bash', input: { command: 'ls' }, description: null, uuid: id, parentUUID: null
        })
        const emptyThinking = (id: string) => ({ type: 'reasoning', text: '', uuid: id, parentUUID: null })

        const { blocks } = reduceTimeline([
            row('row-1', [toolCall('tool-1')], 0),
            row('row-2', [emptyThinking('thinking-2'), toolCall('tool-2')], 100),
            row('row-3', [emptyThinking('thinking-3'), toolCall('tool-3')], 200)
        ], makeContext())

        expect(blocks.some((block) => block.kind === 'agent-reasoning')).toBe(false)
        const visible = buildVisibleChatBlocks(blocks, { hasMoreMessages: false, groupingMode: 'grouped' })
        expect(visible).toHaveLength(1)
        expect(visible[0]).toMatchObject({ kind: 'tool-group', tools: [{ id: 'tool-1' }, { id: 'tool-2' }, { id: 'tool-3' }] })
    })

    it('creates a streamed reasoning block once its first non-empty snapshot arrives', () => {
        const snapshot = (id: string, text: string, offset: number): TracedMessage => ({
            id,
            localId: null,
            createdAt: 1_700_000_000_000 + offset,
            role: 'agent',
            content: [{ type: 'reasoning', text, uuid: id, streamId: 'reasoning-stream-1', parentUUID: null }],
            isSidechain: false
        } as TracedMessage)

        const { blocks } = reduceTimeline([snapshot('row-1', '', 0), snapshot('row-2', 'thinking', 100)], makeContext())

        expect(blocks.filter((block) => block.kind === 'agent-reasoning')).toMatchObject([
            { id: 'reasoning-stream-1', text: 'thinking' }
        ])
    })

    it('collapses reasoning snapshots with the same stream id', () => {
        const first: TracedMessage = {
            id: 'reasoning-row-1',
            localId: null,
            createdAt: 1_700_000_000_000,
            role: 'agent',
            content: [{
                type: 'reasoning',
                text: 'first ',
                uuid: 'reasoning-row-1',
                streamId: 'reasoning-stream-1',
                parentUUID: null
            }],
            isSidechain: false
        } as TracedMessage
        const second: TracedMessage = {
            id: 'reasoning-row-2',
            localId: null,
            createdAt: 1_700_000_000_100,
            role: 'agent',
            content: [{
                type: 'reasoning',
                text: 'first second',
                uuid: 'reasoning-row-2',
                streamId: 'reasoning-stream-1',
                parentUUID: null
            }],
            isSidechain: false
        } as TracedMessage

        const { blocks } = reduceTimeline([first, second], makeContext())
        const reasoningBlocks = blocks.filter((block) => block.kind === 'agent-reasoning')

        expect(reasoningBlocks).toHaveLength(1)
        expect(reasoningBlocks[0]).toMatchObject({
            id: 'reasoning-stream-1',
            text: 'first second'
        })
    })

    it('keeps reasoning block identity stable when the surviving snapshot row changes', () => {
        // Production flow: the window store only keeps the newest snapshot row
        // of a stream, so each reduce pass can see a different underlying
        // message row. The block id must not churn with it, or the rendered
        // reasoning panel remounts (replaying its open animation) per snapshot.
        const makeRow = (id: string, text: string): TracedMessage => ({
            id,
            localId: null,
            createdAt: 1_700_000_000_000,
            role: 'agent',
            content: [{
                type: 'reasoning',
                text,
                uuid: id,
                streamId: 'reasoning-stream-1',
                parentUUID: null
            }],
            isSidechain: false
        } as TracedMessage)

        const firstPass = reduceTimeline([makeRow('row-1', 'partial')], makeContext())
        const secondPass = reduceTimeline([makeRow('row-2', 'partial extended')], makeContext())

        const firstBlock = firstPass.blocks.find((block) => block.kind === 'agent-reasoning') as any
        const secondBlock = secondPass.blocks.find((block) => block.kind === 'agent-reasoning') as any

        expect(firstBlock.id).toBe('reasoning-stream-1')
        expect(secondBlock.id).toBe(firstBlock.id)
        expect(secondBlock.text).toBe('partial extended')
    })

    it('treats blank stream ids as no stream so rows keep distinct row-derived ids', () => {
        const makeRow = (id: string, streamId: string): TracedMessage => ({
            id,
            localId: null,
            createdAt: 1_700_000_000_000,
            role: 'agent',
            content: [{
                type: 'reasoning',
                text: `text of ${id}`,
                uuid: id,
                streamId,
                parentUUID: null
            }],
            isSidechain: false
        } as TracedMessage)

        const { blocks } = reduceTimeline([
            makeRow('blank-1', ''),
            makeRow('blank-2', '   ')
        ], makeContext())
        const reasoningBlocks = blocks.filter((block) => block.kind === 'agent-reasoning')

        expect(reasoningBlocks).toHaveLength(2)
        expect(reasoningBlocks[0]).toMatchObject({ id: 'blank-1:0' })
        expect(reasoningBlocks[1]).toMatchObject({ id: 'blank-2:0' })
    })

    it('collapses text snapshots with the same stream id while leaving legacy text separate', () => {
        const first = makeAgentMessage('first ', {
            id: 'text-row-1',
            content: [{
                type: 'text',
                text: 'first ',
                uuid: 'text-row-1',
                streamId: 'text-stream-1',
                parentUUID: null
            }]
        })
        const second = makeAgentMessage('first second', {
            id: 'text-row-2',
            content: [{
                type: 'text',
                text: 'first second',
                uuid: 'text-row-2',
                streamId: 'text-stream-1',
                parentUUID: null
            }]
        })
        const legacy = makeAgentMessage('separate legacy text', {
            id: 'text-row-3',
            content: [{
                type: 'text',
                text: 'separate legacy text',
                uuid: 'text-row-3',
                parentUUID: null
            }]
        })

        const { blocks } = reduceTimeline([first, second, legacy], makeContext())
        const textBlocks = blocks.filter((block) => block.kind === 'agent-text')

        expect(textBlocks).toHaveLength(2)
        expect(textBlocks[0]).toMatchObject({
            id: 'text-stream-1',
            text: 'first second',
            sourceMessageIds: ['text-row-1', 'text-row-2']
        })
        expect(textBlocks[1]).toMatchObject({
            id: 'text-row-3:0',
            text: 'separate legacy text'
        })
    })

    it('updates one running tool card with progress snapshots before the final result', () => {
        const start: TracedMessage = {
            id: 'tool-start',
            localId: null,
            createdAt: 1_700_000_000_000,
            role: 'agent',
            content: [{
                type: 'tool-call',
                id: 'tool-progress',
                name: 'Bash',
                input: { command: 'bun test' },
                description: null,
                uuid: 'tool-start',
                parentUUID: null
            }],
            isSidechain: false
        } as TracedMessage
        const progressOne: TracedMessage = {
            id: 'tool-progress-one',
            localId: null,
            createdAt: 1_700_000_000_100,
            role: 'agent',
            content: [{
                type: 'tool-call',
                id: 'tool-progress',
                name: 'Bash',
                input: { command: 'bun test' },
                description: null,
                progress: { stdout: 'one\\n' },
                uuid: 'tool-progress-one',
                parentUUID: null
            }],
            isSidechain: false
        } as TracedMessage
        const progressTwo: TracedMessage = {
            id: 'tool-progress-two',
            localId: null,
            createdAt: 1_700_000_000_200,
            role: 'agent',
            content: [{
                type: 'tool-call',
                id: 'tool-progress',
                name: 'Bash',
                input: { command: 'bun test' },
                description: null,
                progress: { stdout: 'one\\ntwo\\n' },
                uuid: 'tool-progress-two',
                parentUUID: null
            }],
            isSidechain: false
        } as TracedMessage
        const end: TracedMessage = {
            id: 'tool-end',
            localId: null,
            createdAt: 1_700_000_000_300,
            role: 'agent',
            content: [{
                type: 'tool-result',
                tool_use_id: 'tool-progress',
                content: { stdout: 'done\\n', exitCode: 0 },
                is_error: false,
                uuid: 'tool-end',
                parentUUID: null
            }],
            isSidechain: false
        } as TracedMessage

        const progressive = reduceTimeline([start, progressOne, progressTwo], makeContext())
        const progressiveToolBlocks = progressive.blocks.filter((block) => block.kind === 'tool-call')
        expect(progressiveToolBlocks).toHaveLength(1)
        expect(progressiveToolBlocks[0]).toMatchObject({
            tool: {
                state: 'running',
                input: { command: 'bun test' },
                result: { stdout: 'one\\ntwo\\n' }
            }
        })

        const { blocks } = reduceTimeline([start, progressOne, progressTwo, end], makeContext())
        const toolBlocks = blocks.filter((block) => block.kind === 'tool-call')

        expect(toolBlocks).toHaveLength(1)
        expect(toolBlocks[0]).toMatchObject({
            tool: {
                id: 'tool-progress',
                state: 'completed',
                input: { command: 'bun test' },
                result: { stdout: 'done\\n', exitCode: 0 }
            }
        })
    })

    it('falls back to the last duration-bearing block when targetMessageId resolves to a non-duration block', () => {
        // Regression: the matcher used to take the first id-prefix match and
        // then silently drop the duration when that block was not duration-
        // bearing (agent-event / user-text). The fallback search must run.
        const userMsg = makeUserMessage('Earlier user text', { id: 'u-prefix' })
        const assistantMsg = makeAgentMessage('Assistant reply', { id: 'asst-1' })
        const durationEvent: TracedMessage = {
            id: 'event-fallback',
            role: 'event',
            createdAt: 1_700_000_002_000,
            // targetMessageId matches a user-text block id by prefix; the
            // matcher must skip it (kind is not duration-bearing) and fall
            // back to the last assistant-like block.
            content: { type: 'turn-duration', durationMs: 9999, targetMessageId: 'u-prefix' }
        } as TracedMessage

        const { blocks } = reduceTimeline([userMsg, assistantMsg, durationEvent], makeContext())
        const userBlock = blocks.find(b => b.kind === 'user-text') as any
        const agentBlock = blocks.find(b => b.kind === 'agent-text') as any
        expect((userBlock as { durationMs?: number }).durationMs).toBeUndefined()
        expect(agentBlock.durationMs).toBe(9999)
    })

    it('preserves the original tool-call invokedAt when the matching tool-result message arrives later', () => {
        // Regression: the second `ensureToolBlock` call (driven by a
        // tool-result message) used to overwrite the tool-call's invokedAt
        // with the result message's invokedAt, so the rendered "Invoke"
        // timestamp told the user when the result was processed instead of
        // when the tool was invoked.
        const toolUseMsg: TracedMessage = {
            id: 'msg-call',
            localId: null,
            createdAt: 1_700_000_000_000,
            invokedAt: 1_700_000_000_500,
            role: 'agent',
            content: [{
                type: 'tool-call',
                id: 'tc-invoked-at',
                name: 'Bash',
                input: { command: 'ls' },
                description: null,
                uuid: 'u-1',
                parentUUID: null
            }],
            isSidechain: false
        } as TracedMessage
        const toolResultMsg: TracedMessage = {
            id: 'msg-result',
            localId: null,
            createdAt: 1_700_000_001_000,
            invokedAt: 1_700_000_002_000, // would clobber the tool-call invokedAt without the guard
            role: 'agent',
            content: [{
                type: 'tool-result',
                tool_use_id: 'tc-invoked-at',
                content: 'ok',
                is_error: false,
                uuid: 'u-2',
                parentUUID: null
            }],
            isSidechain: false
        } as TracedMessage

        const { blocks } = reduceTimeline([toolUseMsg, toolResultMsg], makeContext())
        const toolBlock = blocks.find(b => b.kind === 'tool-call') as any
        expect(toolBlock).toBeDefined()
        expect(toolBlock.invokedAt).toBe(1_700_000_000_500)
    })

    describe('exec-timestamp (Claude entry clock) tool duration source', () => {
        function toolUse(agentTimestamp?: number): TracedMessage {
            return {
                id: 'msg-call',
                localId: null,
                createdAt: 1_700_000_000_000,
                role: 'agent',
                agentTimestamp,
                content: [{
                    type: 'tool-call',
                    id: 'tc-exec',
                    name: 'Bash',
                    input: { command: 'sleep 2' },
                    description: null,
                    uuid: 'u-call',
                    parentUUID: null
                }],
                isSidechain: false
            } as TracedMessage
        }

        function toolResult(agentTimestamp?: number): TracedMessage {
            return {
                id: 'msg-result',
                localId: null,
                createdAt: 1_700_000_001_800,
                role: 'agent',
                agentTimestamp,
                content: [{
                    type: 'tool-result',
                    tool_use_id: 'tc-exec',
                    content: 'ok',
                    is_error: false,
                    uuid: 'u-result',
                    parentUUID: null
                }],
                isSidechain: false
            } as TracedMessage
        }

        it('records the Claude exec timestamps distinct from the hub receive times', () => {
            const { blocks } = reduceTimeline([
                toolUse(1_700_000_000_100),
                toolResult(1_700_000_002_100)
            ], makeContext())
            const toolBlock = blocks.find(b => b.kind === 'tool-call') as any
            // hub receive times (createdAt) differ from the Claude entry stamps
            expect(toolBlock.tool.startedAt).toBe(1_700_000_000_000)
            expect(toolBlock.tool.completedAt).toBe(1_700_000_001_800)
            expect(toolBlock.tool.execStartedAt).toBe(1_700_000_000_100)
            expect(toolBlock.tool.execCompletedAt).toBe(1_700_000_002_100)
        })

        it('leaves exec timestamps null when no Claude timestamp is present (non-Claude flavor → hub fallback)', () => {
            const { blocks } = reduceTimeline([toolUse(), toolResult()], makeContext())
            const toolBlock = blocks.find(b => b.kind === 'tool-call') as any
            expect(toolBlock.tool.execStartedAt).toBeNull()
            expect(toolBlock.tool.execCompletedAt).toBeNull()
            // hub times still recorded so the legacy duration path works
            expect(toolBlock.tool.startedAt).toBe(1_700_000_000_000)
            expect(toolBlock.tool.completedAt).toBe(1_700_000_001_800)
        })

        it('never coalesces a missing Claude timestamp to the hub receive time (both-or-neither)', () => {
            // tool_use has a real Claude stamp, tool_result does not (e.g. a
            // hub-synthesized result). execCompletedAt must stay null so the
            // duration helper does not subtract two different clocks.
            const { blocks } = reduceTimeline([
                toolUse(1_700_000_000_100),
                toolResult()
            ], makeContext())
            const toolBlock = blocks.find(b => b.kind === 'tool-call') as any
            expect(toolBlock.tool.execStartedAt).toBe(1_700_000_000_100)
            expect(toolBlock.tool.execCompletedAt).toBeNull()
        })

        it('backfills execStartedAt when the tool_result entry is reduced before the tool_use', () => {
            // Reorder: result first, then the use. execStartedAt must still land
            // on the tool_use Claude stamp (earliest), not the result stamp.
            const { blocks } = reduceTimeline([
                toolResult(1_700_000_002_100),
                toolUse(1_700_000_000_100)
            ], makeContext())
            const toolBlock = blocks.find(b => b.kind === 'tool-call') as any
            expect(toolBlock.tool.execStartedAt).toBe(1_700_000_000_100)
            expect(toolBlock.tool.execCompletedAt).toBe(1_700_000_002_100)
        })

        it('leaves execStartedAt null on reorder when the tool_use entry has no timestamp (both-or-neither → legacy fallback)', () => {
            // Case C: result reduced before a tool_use that carries no Claude
            // stamp. execStartedAt must NOT be seeded from the result entry — it
            // stays null so toolDurationMs falls back to hub times instead of
            // collapsing to a bogus zero (execStartedAt === execCompletedAt).
            const { blocks } = reduceTimeline([
                toolResult(1_700_000_002_100),
                toolUse()
            ], makeContext())
            const toolBlock = blocks.find(b => b.kind === 'tool-call') as any
            expect(toolBlock.tool.execStartedAt).toBeNull()
            expect(toolBlock.tool.execCompletedAt).toBe(1_700_000_002_100)
        })

        it('backfills the hub startedAt on reorder so a timestamp-less pair is not shown as 0.0s', () => {
            // Reorder + no Claude timestamps: the block is created from the
            // tool_result, so the hub startedAt is the result receive time.
            // Without lowering it to the later tool_use's (earlier) receive
            // time, both hub ends equal the result time and the duration row
            // would read 0.0s instead of the real hub receive window.
            const { blocks } = reduceTimeline([
                toolResult(),
                toolUse()
            ], makeContext())
            const toolBlock = blocks.find(b => b.kind === 'tool-call') as any
            expect(toolBlock.tool.startedAt).toBe(1_700_000_000_000)
            expect(toolBlock.tool.completedAt).toBe(1_700_000_001_800)
            expect(toolDurationMs(toolBlock.tool)).toBe(1_800)
        })
    })

    it('populates block.children for Agent tool (same as Task)', () => {
        // Agent tool_use message with a sidechain group
        const agentToolMsg: TracedMessage = {
            id: 'msg-agent',
            localId: null,
            createdAt: 1_700_000_000_000,
            role: 'agent',
            content: [{
                type: 'tool-call',
                id: 'tc-agent-1',
                name: 'Agent',
                input: { prompt: 'explore stuff', subagent_type: 'general-purpose' },
                description: null,
                uuid: 'u-agent',
                parentUUID: null
            }],
            isSidechain: false
        } as TracedMessage

        // Sidechain child message that would be in the group for msg-agent
        const sidechainChild: TracedMessage = {
            id: 'sc-msg-1',
            localId: null,
            createdAt: 1_700_000_001_000,
            role: 'agent',
            content: [{
                type: 'tool-call',
                id: 'tc-glob-1',
                name: 'Glob',
                input: { pattern: '**/*.ts' },
                description: null,
                uuid: 'u-sc-1',
                parentUUID: null
            }],
            isSidechain: true,
            sidechainId: 'msg-agent'
        } as TracedMessage

        // Build groups map the way the real pipeline does it (keyed by message id)
        const groups = new Map<string, TracedMessage[]>()
        groups.set('msg-agent', [sidechainChild])

        const ctx = { ...makeContext(), groups }
        const { blocks } = reduceTimeline([agentToolMsg], ctx)

        const agentBlock = blocks.find(b => b.kind === 'tool-call') as any
        expect(agentBlock).toBeDefined()
        // block.children must be populated for Agent (was broken before fix)
        expect(agentBlock.children.length).toBeGreaterThan(0)
    })

    it('suppresses prompt-text duplicate for Agent tool (same as Task)', () => {
        // When an agent message contains an Agent tool_use, Claude often writes
        // the prompt as a text block before the tool_use. The reducer must skip
        // that duplicate text just like it does for Task.
        const prompt = 'explore the repository structure'
        const agentMsg: TracedMessage = {
            id: 'msg-agent-dup',
            localId: null,
            createdAt: 1_700_000_000_000,
            role: 'agent',
            content: [
                { type: 'text', text: prompt, uuid: 'u-text', parentUUID: null },
                {
                    type: 'tool-call',
                    id: 'tc-agent-2',
                    name: 'Agent',
                    input: { prompt, subagent_type: 'Explore' },
                    description: null,
                    uuid: 'u-agent',
                    parentUUID: null
                }
            ],
            isSidechain: false
        } as TracedMessage

        const { blocks } = reduceTimeline([agentMsg], makeContext())
        // text block with same content as Agent.input.prompt must be suppressed
        const textBlocks = blocks.filter(b => b.kind === 'agent-text')
        expect(textBlocks).toHaveLength(0)
    })

    it('keeps toolBlocksById reference identity when applying turn-duration to a tool-call', () => {
        const toolCallMsg: TracedMessage = {
            id: 'msg-tool',
            localId: null,
            createdAt: 1_700_000_000_000,
            role: 'agent',
            content: [{
                type: 'tool-call',
                id: 'tc-1',
                name: 'Bash',
                input: { command: 'ls' },
                description: null,
                uuid: 'u-1',
                parentUUID: null
            }],
            isSidechain: false
        } as TracedMessage
        const durationEvent: TracedMessage = {
            id: 'event-1',
            role: 'event',
            createdAt: 1_700_000_001_000,
            content: { type: 'turn-duration', durationMs: 1234, targetMessageId: 'msg-tool' }
        } as TracedMessage

        const { blocks, toolBlocksById } = reduceTimeline([toolCallMsg, durationEvent], makeContext())
        const toolBlock = blocks.find(b => b.kind === 'tool-call') as any
        expect(toolBlock).toBeDefined()
        expect(toolBlock.durationMs).toBe(1234)
        // The block in `blocks` and the one indexed in `toolBlocksById` must be
        // the same object reference, so that subsequent permission/result
        // mutations land on the rendered block instead of a stale clone.
        expect(toolBlocksById.get('tc-1')).toBe(toolBlock)
    })

    it.each([
        { knownFinish: null, sameTurn: true },
        { knownFinish: 1_700_000_001_000, sameTurn: true },
        { knownFinish: 1_700_000_001_000, sameTurn: false }
    ])('preserves a known finish only for its own child turn: %j', ({ knownFinish, sameTurn }) => {
        const event = (id: string, createdAt: number, content: { type: string } & Record<string, unknown>): TracedMessage => ({
            id, localId: null, createdAt, role: 'event', isSidechain: false,
            content: { cardId: 'codex-agent:child', agentId: 'child', ...content }
        })
        const messages = [event('old-trace', 1_700_000_000_000, {
            type: 'agent-run-trace', message: { type: 'message', message: 'Done' }
        })]
        if (knownFinish !== null) messages.push(event('live-completion', knownFinish, {
            type: 'agent-run-update', status: 'completed', agentTurnId: 'turn-a', startedAt: 1_700_000_000_000, completedAt: knownFinish
        }))
        messages.push(event('history-completion', 1_700_086_400_000, {
            type: 'agent-run-update', status: sameTurn ? 'completed' : 'failed', completedAt: null, agentTurnId: sameTurn ? 'turn-a' : 'turn-b'
        }))
        const { blocks } = reduceTimeline(messages, makeContext())
        const block = blocks.find(block => block.kind === 'tool-call')
        expect(block?.kind).toBe('tool-call')
        if (block?.kind !== 'tool-call') throw new Error('Missing agent card')
        expect(block.tool.state).toBe(sameTurn ? 'completed' : 'error')
        expect(block.tool.completedAt).toBe(sameTurn ? knownFinish : null)
        expect(toolDurationMs(block.tool)).toBe(knownFinish === null || !sameTurn ? null : 1_000)
    })

    it.each([false, true])('keeps unknown recovered finish timing in either delivery order: %s', finishFirst => {
        const event = (id: string, fields: Record<string, unknown>): TracedMessage => ({
            id, localId: null, createdAt: 86_400_000, role: 'event', isSidechain: false,
            content: { type: 'agent-run-update', agentId: 'child', cardId: 'codex-agent:child', agentTurnId: 'a', status: 'completed', startedAt: 1_000, ...fields }
        })
        const messages = [event('snapshot', { completedAt: null }), event('queued-finish', {})]
        if (finishFirst) messages.reverse()
        const cards = reduceTimeline(messages, makeContext()).blocks.filter(block => block.kind === 'tool-call')
        expect(cards[0].tool).toMatchObject({ state: 'completed', startedAt: 1_000, completedAt: null })
        expect(toolDurationMs(cards[0].tool)).toBeNull()
    })

    it.each(['running', 'completed', 'failed'].flatMap(status => [1_700_000_010_000, null].map(startedAt => ({ status, startedAt }))))(
        'recovers the latest child turn and scopes its timing across traces and card merges: %j', ({ status, startedAt }) => {
            const event = (id: string, content: { type: string } & Record<string, unknown>): TracedMessage => ({
                id, localId: null, createdAt: 1_700_086_400_000, role: 'event', isSidechain: false,
                content: { agentId: 'child', cardId: 'codex-agent:child', ...content }
            })
            const trace = { type: 'agent-run-trace', message: { type: 'message', message: 'New output' } }
            const completedAt = status === 'running' ? null : 1_700_000_011_000
            const { blocks } = reduceTimeline([
                event('old', { type: 'agent-run-update', agentTurnId: 'turn-a', status: 'completed',
                    startedAt: 1_700_000_000_000, completedAt: 1_700_000_001_000 }),
                event('new-trace', trace),
                event('recovery', { type: 'agent-run-update', agentTurnId: 'turn-b', status, startedAt, completedAt }),
                // A parent tool can merge the fallback card and carries its own clock.
                event('parent', { type: 'agent-run-update', cardId: 'spawn-card', turn_id: 'parent-turn', status,
                    startedAt: 1, completedAt: 1_700_086_500_000 }),
                event('late-trace', trace)
            ], makeContext())
            const cards = blocks.filter(block => block.kind === 'tool-call')
            expect(cards).toHaveLength(1)
            const tool = cards[0].tool
            expect(tool.state).toBe(status === 'failed' ? 'error' : status)
            expect(tool.startedAt).toBe(startedAt)
            expect(tool.completedAt).toBe(completedAt)
            expect(tool.startUnavailable).toBe(startedAt === null)
            expect(toolDurationMs(tool)).toBe(startedAt !== null && completedAt !== null ? 1_000 : null)
        }
    )

    it.each([false, true].flatMap(startFirst => [false, true].map(nativeStart => ({ startFirst, nativeStart }))))(
        'distinguishes native and delivery start times in both recovery orders: %j', ({ startFirst, nativeStart }) => {
        const event = (id: string, fields: Record<string, unknown>): TracedMessage => ({
            id, localId: null, createdAt: 86_400_000, role: 'event', isSidechain: false,
            content: { type: 'agent-run-update', agentId: 'child', cardId: 'codex-agent:child', agentTurnId: 'a', status: 'running', ...fields }
        })
        const messages = [event('snapshot', { startedAt: null }), event('queued-start', nativeStart ? { startedAt: 1_000 } : {})]
        if (startFirst) messages.reverse()
        let cards = reduceTimeline(messages, makeContext()).blocks.filter(block => block.kind === 'tool-call')
        expect(cards[0].tool).toMatchObject({ state: 'running', startedAt: nativeStart ? 1_000 : null, startUnavailable: !nativeStart })
        messages.push(event('native-finish', { status: 'completed', startedAt: 1_000, completedAt: 2_000 }))
        cards = reduceTimeline(messages, makeContext()).blocks.filter(block => block.kind === 'tool-call')
        expect(cards[0].tool).toMatchObject({ state: 'completed', startedAt: 1_000, completedAt: 2_000, startUnavailable: false })
    })

    it.each(['running', 'completed', 'failed'].flatMap(status => ['agent-run-start', 'agent-run-update'].map(type => ({ status, type }))))(
        'keeps the child status authoritative over queued parent tools: %j', ({ status, type }) => {
        const event = (id: string, fields: Record<string, unknown>): TracedMessage => ({
            id, localId: null, createdAt: 86_400_000, role: 'event', isSidechain: false,
            content: { type: 'agent-run-update', agentId: 'grandchild', cardId: 'codex-agent:grandchild', ...fields }
        })
        const messages = [event('child-history', { agentTurnId: 'a', status, startedAt: null, completedAt: null }),
            event('queued-parent', { type, cardId: 'spawn-card', status: status === 'running' ? 'completed' : 'running', summary: 'Original task' })]
        // Reattachment deduplicates the same rows at the hub; their order stays unchanged.
        for (let replay = 0; replay < 2; replay++) {
            const cards = reduceTimeline(messages, makeContext()).blocks.filter(block => block.kind === 'tool-call')
            expect(cards).toHaveLength(1)
            expect(cards[0].tool.state).toBe(status === 'failed' ? 'error' : status)
            expect(cards[0].tool.input).toMatchObject({ agentStatus: status, summary: 'Original task' })
        }
    })

    it.each(['completed', 'failed'])('retains recovered %s status and timing across queued updates', status => {
        const event = (id: string, fields: Record<string, unknown>): TracedMessage => ({
            id, localId: null, createdAt: 86_400_000, role: 'event', isSidechain: false,
            content: { type: 'agent-run-update', agentId: 'child', cardId: 'codex-agent:child', agentTurnId: 'a', ...fields }
        })
        const messages = [event('snapshot', { status, startedAt: null, completedAt: 2_000 })]
        for (const next of [event('queued-start', { status: 'running', startedAt: 1_000, completedAt: null }), event('queued-finish', { status })]) {
            messages.push(next)
            const cards = reduceTimeline(messages, makeContext()).blocks.filter(block => block.kind === 'tool-call')
            expect(cards).toHaveLength(1)
            expect(cards[0].tool).toMatchObject({ state: status === 'failed' ? 'error' : status,
                startedAt: 1_000, completedAt: 2_000 })
            expect(toolDurationMs(cards[0].tool)).toBe(1_000)
        }
    })

    it('aggregates Codex agent-run events into one agent block with child trace', () => {
        const messages: TracedMessage[] = [
            {
                id: 'agent-start',
                localId: null,
                createdAt: 1_700_000_000_000,
                role: 'event',
                content: {
                    type: 'agent-run-start',
                    cardId: 'spawn-1',
                    input: { message: 'inspect files', agent_type: 'explorer' },
                    status: 'starting',
                    statusText: 'Starting',
                    summary: 'Inspect files',
                    activity: 'Starting task',
                    activityKind: 'starting'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-update',
                localId: null,
                createdAt: 1_700_000_001_000,
                role: 'event',
                content: {
                    type: 'agent-run-update',
                    cardId: 'spawn-1',
                    agentId: 'agent-1',
                    status: 'running',
                    statusText: 'Running',
                    activity: 'Running command: ls'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-trace-tool',
                localId: null,
                createdAt: 1_700_000_002_000,
                role: 'event',
                content: {
                    type: 'agent-run-trace',
                    cardId: 'spawn-1',
                    agentId: 'agent-1',
                    message: {
                        type: 'tool-call',
                        name: 'CodexBash',
                        callId: 'cmd-1',
                        input: { command: 'ls' }
                    }
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-trace-result',
                localId: null,
                createdAt: 1_700_000_003_000,
                role: 'event',
                content: {
                    type: 'agent-run-trace',
                    cardId: 'spawn-1',
                    agentId: 'agent-1',
                    message: {
                        type: 'tool-call-result',
                        callId: 'cmd-1',
                        output: { stdout: 'ok\n', exit_code: 0 },
                        is_error: false
                    }
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-trace-message',
                localId: null,
                createdAt: 1_700_000_004_000,
                role: 'event',
                content: {
                    type: 'agent-run-trace',
                    cardId: 'spawn-1',
                    agentId: 'agent-1',
                    message: {
                        type: 'message',
                        message: 'agent done'
                    }
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-done',
                localId: null,
                createdAt: 1_700_000_005_000,
                role: 'event',
                content: {
                    type: 'agent-run-update',
                    cardId: 'spawn-1',
                    agentId: 'agent-1',
                    status: 'completed',
                    statusText: 'Completed',
                    activity: 'Completed: agent done',
                    result: 'agent done'
                },
                isSidechain: false
            } as TracedMessage
        ]

        const { blocks } = reduceTimeline(messages, makeContext())

        expect(blocks).toHaveLength(1)
        const agentBlock = blocks[0] as any
        expect(agentBlock.kind).toBe('tool-call')
        expect(agentBlock.tool.name).toBe('CodexAgent')
        expect(agentBlock.tool.state).toBe('completed')
        expect(agentBlock.tool.result).toBe('agent done')
        expect(agentBlock.tool.input).toMatchObject({
            agent_type: 'explorer',
            agentId: 'agent-1',
            statusText: 'Completed',
            summary: 'Inspect files',
            activity: 'Completed: agent done'
        })
        expect(agentBlock.children.some((child: any) => child.kind === 'tool-call' && child.tool.id === 'codex-agent:agent-1:call:cmd-1')).toBe(true)
        expect(agentBlock.children.some((child: any) => child.kind === 'agent-text' && child.text === 'agent done')).toBe(true)
    })

    it('keeps new Codex agent trace commands nested under the existing agent block', () => {
        const messages: TracedMessage[] = [
            {
                id: 'agent-start',
                localId: null,
                createdAt: 1_700_000_000_000,
                role: 'event',
                content: {
                    type: 'agent-run-start',
                    cardId: 'spawn-1',
                    input: { message: 'inspect files' },
                    status: 'starting',
                    summary: 'Inspect files',
                    activity: 'Starting'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-update',
                localId: null,
                createdAt: 1_700_000_001_000,
                role: 'event',
                content: {
                    type: 'agent-run-update',
                    cardId: 'spawn-1',
                    agentId: 'agent-1',
                    status: 'running',
                    activity: 'Running command: ls'
                },
                isSidechain: false
            } as TracedMessage,
            ...['cmd-1', 'cmd-2'].flatMap((callId, index) => ([
                {
                    id: `${callId}-trace`,
                    localId: null,
                    createdAt: 1_700_000_002_000 + index * 2,
                    role: 'event',
                    content: {
                        type: 'agent-run-trace',
                        cardId: 'spawn-1',
                        agentId: 'agent-1',
                        message: {
                            type: 'tool-call',
                            name: 'CodexBash',
                            callId,
                            input: { command: callId === 'cmd-1' ? 'ls' : 'pwd' }
                        }
                    },
                    isSidechain: false
                } as TracedMessage,
                {
                    id: `${callId}-result`,
                    localId: null,
                    createdAt: 1_700_000_003_000 + index * 2,
                    role: 'event',
                    content: {
                        type: 'agent-run-trace',
                        cardId: 'spawn-1',
                        agentId: 'agent-1',
                        message: {
                            type: 'tool-call-result',
                            callId,
                            output: { stdout: 'ok\n', exit_code: 0 },
                            is_error: false
                        }
                    },
                    isSidechain: false
                } as TracedMessage
            ]))
        ]

        const { blocks } = reduceTimeline(messages, makeContext())
        const agentBlock = blocks[0] as any

        expect(blocks).toHaveLength(1)
        expect(agentBlock.tool.name).toBe('CodexAgent')
        expect(agentBlock.children.filter((child: any) => child.kind === 'tool-call')).toHaveLength(2)
        expect(agentBlock.children.map((child: any) => child.kind === 'tool-call' ? child.tool.id : null).filter(Boolean)).toEqual([
            'codex-agent:agent-1:call:cmd-1',
            'codex-agent:agent-1:call:cmd-2'
        ])
    })

    it('namespaces Codex child trace tool ids away from parent tool ids', () => {
        const messages: TracedMessage[] = [
            {
                id: 'parent-tool',
                localId: null,
                createdAt: 1_700_000_000_000,
                role: 'agent',
                content: [{
                    type: 'tool-call',
                    id: 'cmd-1',
                    name: 'CodexBash',
                    input: { command: 'echo parent' },
                    description: null,
                    uuid: 'parent-tool',
                    parentUUID: null
                }],
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-start',
                localId: null,
                createdAt: 1_700_000_001_000,
                role: 'event',
                content: {
                    type: 'agent-run-start',
                    cardId: 'spawn-1',
                    input: { message: 'inspect files' },
                    status: 'starting'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-update',
                localId: null,
                createdAt: 1_700_000_002_000,
                role: 'event',
                content: {
                    type: 'agent-run-update',
                    cardId: 'spawn-1',
                    agentId: 'agent-1',
                    status: 'running'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-trace-tool',
                localId: null,
                createdAt: 1_700_000_003_000,
                role: 'event',
                content: {
                    type: 'agent-run-trace',
                    cardId: 'spawn-1',
                    agentId: 'agent-1',
                    message: {
                        type: 'tool-call',
                        name: 'CodexBash',
                        callId: 'cmd-1',
                        input: { command: 'echo child' }
                    }
                },
                isSidechain: false
            } as TracedMessage
        ]

        const { blocks } = reduceTimeline(messages, makeContext())
        const parentBlock = blocks.find((block: any) => block.kind === 'tool-call' && block.tool.id === 'cmd-1') as any
        const agentBlock = blocks.find((block: any) => block.kind === 'tool-call' && block.tool.name === 'CodexAgent') as any

        expect(parentBlock).toBeDefined()
        expect(parentBlock.tool.input).toEqual({ command: 'echo parent' })
        expect(agentBlock).toBeDefined()
        expect(agentBlock.children.some((child: any) => (
            child.kind === 'tool-call'
            && child.tool.id === 'codex-agent:agent-1:call:cmd-1'
            && child.tool.input.command === 'echo child'
        ))).toBe(true)
    })

    it('merges fallback Codex agent card ids into the spawn card for the same agent', () => {
        const messages: TracedMessage[] = [
            {
                id: 'agent-start',
                localId: null,
                createdAt: 1_700_000_000_000,
                role: 'event',
                content: {
                    type: 'agent-run-start',
                    cardId: 'spawn-1',
                    input: { message: 'inspect README' },
                    status: 'starting',
                    summary: 'Inspect README',
                    activity: 'Starting'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-early-update',
                localId: null,
                createdAt: 1_700_000_001_000,
                role: 'event',
                content: {
                    type: 'agent-run-update',
                    cardId: 'codex-agent:agent-1',
                    agentId: 'agent-1',
                    status: 'running',
                    statusText: 'Running',
                    activity: 'Starting task'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-early-trace',
                localId: null,
                createdAt: 1_700_000_001_500,
                role: 'event',
                content: {
                    type: 'agent-run-trace',
                    cardId: 'codex-agent:agent-1',
                    agentId: 'agent-1',
                    message: {
                        type: 'tool-call',
                        name: 'CodexBash',
                        callId: 'cmd-1',
                        input: { command: 'pwd' }
                    }
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-linked-update',
                localId: null,
                createdAt: 1_700_000_002_000,
                role: 'event',
                content: {
                    type: 'agent-run-update',
                    cardId: 'spawn-1',
                    agentId: 'agent-1',
                    status: 'running',
                    statusText: 'Running',
                    activity: 'Started'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-late-fallback-update',
                localId: null,
                createdAt: 1_700_000_003_000,
                role: 'event',
                content: {
                    type: 'agent-run-update',
                    cardId: 'codex-agent:agent-1',
                    agentId: 'agent-1',
                    status: 'running',
                    statusText: 'Waiting for agent',
                    activity: 'Waiting for agent',
                    activityKind: 'wait_agent'
                },
                isSidechain: false
            } as TracedMessage
        ]

        const { blocks, toolBlocksById } = reduceTimeline(messages, makeContext())
        const agentBlocks = blocks.filter((block: any) => block.kind === 'tool-call' && block.tool.name === 'CodexAgent') as any[]

        expect(agentBlocks).toHaveLength(1)
        expect(agentBlocks[0].id).toBe('spawn-1')
        expect(toolBlocksById.has('spawn-1')).toBe(true)
        expect(toolBlocksById.has('codex-agent:agent-1')).toBe(false)
        expect(agentBlocks[0].tool.input).toMatchObject({
            agentId: 'agent-1',
            summary: 'Inspect README',
            activity: 'Waiting for agent',
            activityKind: 'wait_agent'
        })
        expect(agentBlocks[0].children.some((child: any) => child.kind === 'tool-call' && child.tool.id === 'codex-agent:agent-1:call:cmd-1')).toBe(true)
    })

    it('does not create an orphan Codex agent card for fallback notFound updates', () => {
        const messages: TracedMessage[] = [
            {
                id: 'stale-agent-wait',
                localId: null,
                createdAt: 1_700_000_000_000,
                role: 'event',
                content: {
                    type: 'agent-run-update',
                    cardId: 'codex-agent:stale-agent',
                    agentId: 'stale-agent',
                    status: 'running',
                    statusText: 'Waiting for agent',
                    activity: 'Waiting for agent',
                    activityKind: 'wait_agent'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'stale-agent-not-found',
                localId: null,
                createdAt: 1_700_000_000_500,
                role: 'event',
                content: {
                    type: 'agent-run-update',
                    cardId: 'codex-agent:stale-agent',
                    agentId: 'stale-agent',
                    status: 'notFound',
                    statusText: 'notFound',
                    activity: 'notFound: {"status":"notFound","message":null}'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'new-agent-start',
                localId: null,
                createdAt: 1_700_000_001_000,
                role: 'event',
                content: {
                    type: 'agent-run-start',
                    cardId: 'spawn-1',
                    input: { message: 'inspect README' },
                    status: 'starting',
                    summary: 'Inspect README',
                    activity: 'Starting'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'new-agent-done',
                localId: null,
                createdAt: 1_700_000_002_000,
                role: 'event',
                content: {
                    type: 'agent-run-update',
                    cardId: 'spawn-1',
                    agentId: 'agent-1',
                    status: 'completed',
                    statusText: 'Completed',
                    activity: 'Completed: ok',
                    result: 'ok'
                },
                isSidechain: false
            } as TracedMessage
        ]

        const { blocks, toolBlocksById } = reduceTimeline(messages, makeContext())
        const agentBlocks = blocks.filter((block: any) => block.kind === 'tool-call' && block.tool.name === 'CodexAgent') as any[]

        expect(agentBlocks).toHaveLength(1)
        expect(agentBlocks[0].id).toBe('spawn-1')
        expect(toolBlocksById.has('codex-agent:stale-agent')).toBe(false)
    })

    it('shows notFound as an error when it belongs to a known Codex agent card', () => {
        const messages: TracedMessage[] = [
            {
                id: 'agent-start',
                localId: null,
                createdAt: 1_700_000_000_000,
                role: 'event',
                content: {
                    type: 'agent-run-start',
                    cardId: 'spawn-1',
                    input: { message: 'inspect README' },
                    status: 'starting',
                    summary: 'Inspect README',
                    activity: 'Starting'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-linked',
                localId: null,
                createdAt: 1_700_000_001_000,
                role: 'event',
                content: {
                    type: 'agent-run-update',
                    cardId: 'spawn-1',
                    agentId: 'agent-1',
                    status: 'running',
                    activity: 'Started'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-not-found',
                localId: null,
                createdAt: 1_700_000_002_000,
                role: 'event',
                content: {
                    type: 'agent-run-update',
                    cardId: 'codex-agent:agent-1',
                    agentId: 'agent-1',
                    status: 'notFound',
                    statusText: 'notFound',
                    activity: 'notFound: {"status":"notFound","message":null}'
                },
                isSidechain: false
            } as TracedMessage
        ]

        const { blocks } = reduceTimeline(messages, makeContext())
        const agentBlock = blocks[0] as any

        expect(blocks).toHaveLength(1)
        expect(agentBlock.id).toBe('spawn-1')
        expect(agentBlock.tool.state).toBe('error')
        expect(agentBlock.tool.input).toMatchObject({
            agentId: 'agent-1',
            agentStatus: 'notFound'
        })
    })

    it('does not regress a completed Codex agent card to running on a later wait_agent begin', () => {
        const messages: TracedMessage[] = [
            {
                id: 'agent-start',
                localId: null,
                createdAt: 1_700_000_000_000,
                role: 'event',
                content: {
                    type: 'agent-run-start',
                    cardId: 'spawn-1',
                    input: { message: 'inspect files' },
                    status: 'starting',
                    summary: 'Inspect files',
                    activity: 'Starting'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-done',
                localId: null,
                createdAt: 1_700_000_001_000,
                role: 'event',
                content: {
                    type: 'agent-run-update',
                    cardId: 'spawn-1',
                    agentId: 'agent-1',
                    status: 'completed',
                    statusText: 'Completed',
                    activity: 'Completed: done',
                    result: 'done'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-wait-begin',
                localId: null,
                createdAt: 1_700_000_002_000,
                role: 'event',
                content: {
                    type: 'agent-run-update',
                    cardId: 'spawn-1',
                    agentId: 'agent-1',
                    status: 'running',
                    statusText: 'Waiting for agent',
                    activity: 'Waiting for agent',
                    activityKind: 'wait_agent'
                },
                isSidechain: false
            } as TracedMessage
        ]

        const { blocks } = reduceTimeline(messages, makeContext())
        const agentBlock = blocks[0] as any

        expect(agentBlock.tool.state).toBe('completed')
        expect(agentBlock.tool.input).toMatchObject({
            agentStatus: 'completed',
            statusText: 'Completed',
            activity: 'Completed: done'
        })
    })

    it('keeps Codex agent elapsed time stable when the start event fell out of the visible window', () => {
        const messages: TracedMessage[] = [
            {
                id: 'agent-update',
                localId: null,
                createdAt: 1_700_000_010_000,
                role: 'event',
                content: {
                    type: 'agent-run-update',
                    cardId: 'spawn-1',
                    agentId: 'agent-1',
                    startedAt: 1_700_000_000_000,
                    status: 'running',
                    statusText: 'Running command',
                    activity: 'Running command: test'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-trace',
                localId: null,
                createdAt: 1_700_000_020_000,
                role: 'event',
                content: {
                    type: 'agent-run-trace',
                    cardId: 'spawn-1',
                    agentId: 'agent-1',
                    startedAt: 1_700_000_000_000,
                    message: {
                        type: 'message',
                        message: 'still running'
                    }
                },
                isSidechain: false
            } as TracedMessage
        ]

        const { blocks } = reduceTimeline(messages, makeContext())
        const agentBlock = blocks[0] as any

        expect(agentBlock.tool.name).toBe('CodexAgent')
        expect(agentBlock.tool.state).toBe('running')
        expect(agentBlock.tool.startedAt).toBe(1_700_000_000_000)
    })

    it('does not turn a completed Codex agent card into an error when close_agent cleans it up', () => {
        const messages: TracedMessage[] = [
            {
                id: 'agent-start',
                localId: null,
                createdAt: 1_700_000_000_000,
                role: 'event',
                content: {
                    type: 'agent-run-start',
                    cardId: 'spawn-1',
                    input: { message: 'review diff' },
                    status: 'starting',
                    summary: 'Review diff',
                    activity: 'Starting'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-done',
                localId: null,
                createdAt: 1_700_000_001_000,
                role: 'event',
                content: {
                    type: 'agent-run-update',
                    cardId: 'spawn-1',
                    agentId: 'agent-1',
                    status: 'completed',
                    statusText: 'Completed',
                    activity: 'Completed: approved',
                    result: 'approved'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-close-begin',
                localId: null,
                createdAt: 1_700_000_002_000,
                role: 'event',
                content: {
                    type: 'agent-run-update',
                    cardId: 'spawn-1',
                    agentId: 'agent-1',
                    status: 'running',
                    statusText: 'Closing agent',
                    activity: 'Closing agent',
                    activityKind: 'close_agent'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'agent-close-end',
                localId: null,
                createdAt: 1_700_000_003_000,
                role: 'event',
                content: {
                    type: 'agent-run-update',
                    cardId: 'spawn-1',
                    agentId: 'agent-1',
                    status: 'canceled',
                    statusText: 'Closed',
                    activity: 'Closed',
                    activityKind: 'canceled',
                    result: { previous_status: { completed: 'approved' }, agent_id: 'agent-1' }
                },
                isSidechain: false
            } as TracedMessage
        ]

        const { blocks } = reduceTimeline(messages, makeContext())
        const agentBlock = blocks[0] as any

        expect(agentBlock.tool.state).toBe('completed')
        expect(agentBlock.tool.result).toBe('approved')
        expect(agentBlock.tool.input).toMatchObject({
            agentStatus: 'completed',
            activity: 'Completed: approved'
        })
    })

    it('drops duplicate orphan Codex agent starts with the same work summary', () => {
        const messages: TracedMessage[] = [
            {
                id: 'orphan-start',
                localId: null,
                createdAt: 1_700_000_000_000,
                role: 'event',
                content: {
                    type: 'agent-run-start',
                    cardId: 'spawn-orphan',
                    input: { message: 'inspect README' },
                    status: 'starting',
                    summary: 'Inspect README',
                    activity: 'Starting'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'real-start',
                localId: null,
                createdAt: 1_700_000_001_000,
                role: 'event',
                content: {
                    type: 'agent-run-start',
                    cardId: 'spawn-real',
                    input: { message: 'inspect README' },
                    status: 'starting',
                    summary: 'Inspect README',
                    activity: 'Starting'
                },
                isSidechain: false
            } as TracedMessage,
            {
                id: 'real-update',
                localId: null,
                createdAt: 1_700_000_002_000,
                role: 'event',
                content: {
                    type: 'agent-run-update',
                    cardId: 'spawn-real',
                    agentId: 'agent-real',
                    status: 'completed',
                    summary: 'Inspect README',
                    activity: 'Completed: ok',
                    result: 'ok'
                },
                isSidechain: false
            } as TracedMessage
        ]

        const { blocks } = reduceTimeline(messages, makeContext())
        const agentBlocks = blocks.filter((block: any) => block.kind === 'tool-call' && block.tool.name === 'CodexAgent') as any[]

        expect(agentBlocks).toHaveLength(1)
        expect(agentBlocks[0].id).toBe('spawn-real')
        expect(agentBlocks[0].tool.input).toMatchObject({
            agentId: 'agent-real',
            summary: 'Inspect README',
            activity: 'Completed: ok'
        })
    })

    it('renders display-links agent content as a dedicated timeline block', () => {
        const href = 'https://github.com/tia' + 'nn' + '/hapi/issues/1516'
        const { blocks } = reduceTimeline([
            {
                id: 'msg-links',
                localId: null,
                createdAt: 1_700_000_000_000,
                role: 'agent',
                content: [{
                    type: 'display-links',
                    urls: [{ href, title: 'Issue 1516' }],
                    uuid: 'u-links',
                    parentUUID: null
                }],
                isSidechain: false
            } as TracedMessage
        ], makeContext())

        expect(blocks).toHaveLength(1)
        expect(blocks[0]).toMatchObject({
            kind: 'display-links',
            urls: [{ href: 'https://github.com/tiann/hapi/issues/1516', title: 'Issue 1516' }]
        })
        expect(blocks[0].kind).not.toBe('user-text')
    })
})


describe('Codex cache metadata through the chat pipeline', () => {
    it.each([undefined, 'gpt-5.4'])('preserves latest-request cache through replay and reload (model: %s)', (model) => {
        const wire = (id: string, data: Record<string, unknown>) => normalizeAgentRecord(id, id, 1000, {
            type: 'codex', data: { ...data, turn_id: 'cache-turn' }
        })!
        const answer = wire('cache-answer', { type: 'message', message: 'Cached answer' })
        const usage = (cached: number, id: string) => wire(id, {
            type: 'token_count', flavor: 'codex', model,
            info: {
                total_token_usage: { input_tokens: 10000, cached_input_tokens: 1000, output_tokens: 500 },
                last_token_usage: { input_tokens: 100, cached_input_tokens: cached, output_tokens: 10 }
            }
        })
        const latest = usage(80, 'cache-latest')
        const messages = [answer, usage(20, 'cache-earlier'), latest, latest]
        for (const records of [messages, JSON.parse(JSON.stringify(messages)) as TracedMessage[]]) {
            const { blocks } = reduceTimeline(records, makeContext())
            const visible = buildVisibleChatBlocks(blocks, { hasMoreMessages: false })
            const metadata = aggregateResponseGroups(visible).get('cache-answer:0')!
            expect(metadata.roundSummary?.usage?.cache_read_input_tokens).toBe(80)
            expect(buildMessageMetadataLabels(metadata)).toContain('Cached input: 80%')
            expect(buildMessageMetadataLabels(metadata)).toContain('Tokens: 110 (100 in · 10 out)')
        }
    })
})
