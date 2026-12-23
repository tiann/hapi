import { describe, expect, it } from 'vitest'
import {
    type AggregatedAssistantMeta,
    type BlockConversionInputs,
    type BlockWithThreadMessageId,
    aggregateResponseGroups,
    assignThreadMessageIds,
    assignThreadMessageIdsWithStableWrappers,
    buildSourceMessageIdsByBlock,
    findLatestCompletedBoundaryId,
    getBlockPresentationTimestamp,
    getResponseGroupTimestamps,
    reconcileAssistantCards
} from './assistant-runtime'
import type { AgentEventBlock, AgentTextBlock, CliOutputBlock, ToolCallBlock, UserTextBlock } from '@/chat/types'
import { buildVisibleChatBlocks, type ToolGroupBlock, type VisibleChatBlock } from '@/chat/toolGroups'

// Minimal builders for VisibleChatBlock fixtures. Tests focus on metadata
// aggregation behavior across response groups; non-metadata fields default to
// inert values.

function userText(id: string, overrides: Partial<UserTextBlock> = {}): UserTextBlock {
    return {
        kind: 'user-text',
        id,
        localId: null,
        createdAt: 0,
        text: '',
        ...overrides
    }
}

function agentText(id: string, overrides: Partial<AgentTextBlock> = {}): AgentTextBlock {
    return {
        kind: 'agent-text',
        id,
        localId: null,
        createdAt: 0,
        text: '',
        ...overrides
    }
}

function toolCall(id: string, overrides: Partial<ToolCallBlock> = {}): ToolCallBlock {
    return {
        kind: 'tool-call',
        id,
        localId: null,
        createdAt: 0,
        tool: {
            id,
            name: 'Read',
            state: 'completed',
            input: {},
            createdAt: 0,
            startedAt: null,
            completedAt: null,
            execStartedAt: null,
            execCompletedAt: null,
            description: null
        },
        children: [],
        ...overrides
    }
}

function agentEvent(id: string, event: AgentEventBlock['event']): AgentEventBlock {
    return {
        kind: 'agent-event',
        id,
        createdAt: 0,
        event
    }
}

function cliOutput(id: string, source: CliOutputBlock['source'], overrides: Partial<CliOutputBlock> = {}): CliOutputBlock {
    return {
        kind: 'cli-output',
        id,
        localId: null,
        createdAt: 0,
        text: '',
        source,
        ...overrides
    }
}

function toolGroup(id: string, tools: ToolCallBlock[], overrides: Partial<ToolGroupBlock> = {}): ToolGroupBlock {
    return {
        kind: 'tool-group',
        id,
        createdAt: 0,
        invokedAt: tools[0]?.invokedAt ?? null,
        firstToolId: tools[0]?.id ?? id,
        lastToolId: tools[tools.length - 1]?.id ?? id,
        tools,
        defaultOpen: false,
        historyState: 'complete',
        needsOlderHistory: false,
        summary: {
            totalTools: tools.length,
            countsByKind: { read: 0, search: 0, command: 0, mutation: 0, web: 0, other: 0 },
            fileTargets: [],
            commandTargets: [],
            searchTargets: [],
            urlTargets: [],
            otherTargets: [],
            errorCount: 0,
            runningCount: 0,
            pendingCount: 0
        },
        ...overrides
    }
}

function aggregate(overrides: Partial<AggregatedAssistantMeta> = {}): AggregatedAssistantMeta {
    return {
        model: null,
        invokedAt: null,
        durationMs: undefined,
        turnCount: 2,
        ...overrides
    }
}

function conversionInputs(
    overrides: Partial<BlockConversionInputs> = {}
): BlockConversionInputs {
    return {
        responseGroupTimestamps: overrides.responseGroupTimestamps ?? new Map(),
        aggregates: overrides.aggregates ?? new Map(),
        sourceMessageIdsByBlock: overrides.sourceMessageIdsByBlock ?? new Map()
    }
}

describe('assignThreadMessageIds', () => {
    it('suffixes duplicate kind+id pairs so assistant-ui never sees repeated thread ids', () => {
        const blocks: VisibleChatBlock[] = [
            agentText('dup'),
            userText('u1'),
            agentText('dup')
        ]

        const assigned = assignThreadMessageIds(blocks)
        expect(assigned.map((entry) => entry.threadMessageId)).toEqual([
            'agent-text:dup',
            'user-text:u1',
            'agent-text:dup~1'
        ])
    })

    it('reuses wrapper objects from a WeakMap cache when block ref, thread id and derived values are unchanged', () => {
        const block = agentText('a', { createdAt: 10 })
        const inputs = conversionInputs({
            responseGroupTimestamps: new Map([[block, 20]]),
            sourceMessageIdsByBlock: new Map([[block, ['src-a']]])
        })
        const cache = new WeakMap<VisibleChatBlock, BlockWithThreadMessageId>()
        const first = assignThreadMessageIdsWithStableWrappers([block], cache, inputs)
        const second = assignThreadMessageIdsWithStableWrappers([block, userText('u')], cache, inputs)
        expect(second[0]).toBe(first[0])
        expect(second[0].threadMessageId).toBe('agent-text:a')
        expect(second[0].groupTimestamp).toBe(20)
        expect(second[1].threadMessageId).toBe('user-text:u')
    })

    it('replaces the wrapper when a derived value changes for the same block object', () => {
        const block = agentText('a', { createdAt: 10 })
        const cache = new WeakMap<VisibleChatBlock, BlockWithThreadMessageId>()
        const inputs = conversionInputs({
            responseGroupTimestamps: new Map([[block, 20]]),
            aggregates: new Map([['a', aggregate({ turnCount: 2 })]]),
            sourceMessageIdsByBlock: new Map([[block, ['src-a']]])
        })
        const first = assignThreadMessageIdsWithStableWrappers([block], cache, inputs)

        // Equal derived values rebuilt into fresh objects still reuse the
        // cached wrapper so the converted result stays cached.
        const regrouped = assignThreadMessageIdsWithStableWrappers([block], cache, {
            responseGroupTimestamps: new Map([[block, 20]]),
            aggregates: new Map([['a', aggregate({ turnCount: 2 })]]),
            sourceMessageIdsByBlock: new Map([[block, ['src-a']]])
        })
        expect(regrouped[0]).toBe(first[0])
        expect(regrouped[0].aggregate?.turnCount).toBe(2)

        // A changed derived value must yield a new wrapper so the converted
        // result is recomputed with the fresh value.
        const advancedTimestamp = assignThreadMessageIdsWithStableWrappers([block], cache, {
            ...inputs,
            responseGroupTimestamps: new Map([[block, 30]])
        })
        expect(advancedTimestamp[0]).not.toBe(first[0])
        expect(advancedTimestamp[0].groupTimestamp).toBe(30)
        expect(advancedTimestamp[0].block).toBe(block)

        const advancedAggregate = assignThreadMessageIdsWithStableWrappers([block], cache, {
            ...inputs,
            aggregates: new Map([['a', aggregate({ turnCount: 3 })]])
        })
        expect(advancedAggregate[0]).not.toBe(first[0])
        expect(advancedAggregate[0].aggregate?.turnCount).toBe(3)
    })

    it('replaces the wrapper when only a nested roundSummary.modelUsage entry differs', () => {
        const block = agentText('a', { createdAt: 10 })
        const cache = new WeakMap<VisibleChatBlock, BlockWithThreadMessageId>()
        const aggregateWithModelUsage = (outputTokens: number): AggregatedAssistantMeta => aggregate({
            roundSummary: { modelUsage: { 'test-model': { inputTokens: 10, outputTokens } } }
        })
        const first = assignThreadMessageIdsWithStableWrappers([block], cache, conversionInputs({
            aggregates: new Map([['a', aggregateWithModelUsage(5)]])
        }))

        // Equal nested values on fresh objects still reuse the cached wrapper.
        const regrouped = assignThreadMessageIdsWithStableWrappers([block], cache, conversionInputs({
            aggregates: new Map([['a', aggregateWithModelUsage(5)]])
        }))
        expect(regrouped[0]).toBe(first[0])

        // A changed nested modelUsage entry must not be silently ignored.
        const changed = assignThreadMessageIdsWithStableWrappers([block], cache, conversionInputs({
            aggregates: new Map([['a', aggregateWithModelUsage(6)]])
        }))
        expect(changed[0]).not.toBe(first[0])
        expect(changed[0].aggregate?.roundSummary?.modelUsage['test-model']?.outputTokens).toBe(6)
    })
})

describe('reconcileAssistantCards', () => {
    it('reserves an inherited key for the first group even when the original row is in the second', () => {
        const a = agentText('a')
        const b = agentText('b')
        const initial = reconcileAssistantCards(assignThreadMessageIds([b]), null)
        const fragment = initial.fragments.get('agent-text:b')!
        fragment.displayedText = 'visible'
        const joined = reconcileAssistantCards(assignThreadMessageIds([a, b]), initial)
        expect(joined.cardKeys.get('agent-text:a')).toBe('agent-text:b')
        expect(joined.cardKeys.get('agent-text:b')).toBe('agent-text:b')
        expect(joined.fragments.get('agent-text:b')).toBe(fragment)
        expect(joined.fragments.get('agent-text:a')?.displayedText).toBeUndefined()
        const split = reconcileAssistantCards(assignThreadMessageIds([a, userText('u'), b]), joined)
        expect(split.cardKeys.get('agent-text:a')).toBe('agent-text:b')
        expect(split.cardKeys.get('agent-text:b')).not.toBe('agent-text:b')
        expect(new Set(split.cardKeys.values()).size).toBe(2)
    })
})

describe('buildSourceMessageIdsByBlock', () => {
    it('keeps a raw search-hit id on the first card of a joined assistant group', () => {
        const firstTool = toolCall('tool-1')
        const target = agentText('raw-target:0', {
            sourceMessageIds: ['raw-target', 'raw-target-stream-update']
        })
        const user = userText('user-1')
        const sourceIdsByBlock = buildSourceMessageIdsByBlock([firstTool, target, user])

        expect(sourceIdsByBlock.get(firstTool)).toEqual(['raw-target', 'raw-target-stream-update'])
        expect(sourceIdsByBlock.get(target)).toEqual(['raw-target', 'raw-target-stream-update'])
        expect(sourceIdsByBlock.get(user)).toEqual(['user-1'])
    })

    it('keeps one array instance for an unchanged group across updates', () => {
        const finishedA = agentText('msg-a:text', { sourceMessageIds: ['msg-a'] })
        const finishedB = agentText('msg-b:text')
        const finishedUser = userText('user-1')
        const cache = new WeakMap<VisibleChatBlock, string[]>()

        const before = buildSourceMessageIdsByBlock(
            [finishedA, finishedB, finishedUser],
            cache
        )
        // A later turn streams after the finished group: the finished blocks
        // keep their references while the block list grows.
        const after = buildSourceMessageIdsByBlock(
            [finishedA, finishedB, finishedUser, userText('user-2'), agentText('msg-c:text')],
            cache
        )

        expect(after.get(finishedA)).toBe(before.get(finishedA))
        expect(after.get(finishedB)).toBe(before.get(finishedB))
        expect(after.get(finishedA)).toEqual(['msg-a', 'msg-b'])
    })

    it('builds a fresh group array when the group grows', () => {
        const first = agentText('msg-a:text')
        const cache = new WeakMap<VisibleChatBlock, string[]>()

        const before = buildSourceMessageIdsByBlock([first], cache)
        const after = buildSourceMessageIdsByBlock([first, agentText('msg-b:text')], cache)

        expect(after.get(first)).not.toBe(before.get(first))
        expect(after.get(first)).toEqual(['msg-a', 'msg-b'])
    })

    it('keeps the held array instance when a summary replaces the first block', () => {
        const user = userText('user-1')
        const first = agentText('msg-a:text', { sourceMessageIds: ['msg-a'] })
        const second = agentText('msg-b:text')
        const cache = new WeakMap<VisibleChatBlock, string[]>()

        const before = buildSourceMessageIdsByBlock([user, first, second], cache)

        // A late round summary replaces the first block while the response's
        // source ids and the remaining blocks stay unchanged.
        const summarized = agentText('msg-a:text', {
            sourceMessageIds: ['msg-a'],
            roundSummary: { provider: 'codex', modelUsage: {} }
        })
        const replaced = buildSourceMessageIdsByBlock([user, summarized, second], cache)
        expect(replaced.get(summarized)).toBe(before.get(first))
        expect(replaced.get(second)).toBe(before.get(first))

        // A later turn streams after the replacement: the surviving blocks
        // must still hold the original instance so their reuse checks stay
        // identity comparisons.
        const later = buildSourceMessageIdsByBlock(
            [user, summarized, second, userText('user-2'), agentText('msg-c:text')],
            cache
        )
        expect(later.get(summarized)).toBe(before.get(first))
        expect(later.get(second)).toBe(before.get(first))
    })
})

describe('findLatestCompletedBoundaryId', () => {
    it('keeps the fork boundary before the active turn while streaming blocks change', () => {
        const completedUser = userText('u1', { invokedAt: 10 })
        const completedAssistant = agentText('a1')
        const activeUser = userText('u2', { invokedAt: 20 })

        const firstStreamingShape: VisibleChatBlock[] = [
            completedUser,
            completedAssistant,
            activeUser,
            agentText('thinking')
        ]
        const laterStreamingShape: VisibleChatBlock[] = [
            completedUser,
            completedAssistant,
            activeUser,
            agentText('thinking'),
            agentEvent('progress', { type: 'message', message: 'Working' }),
            agentText('answer')
        ]

        expect(findLatestCompletedBoundaryId(firstStreamingShape, true, 20)).toBe('agent-text:a1')
        expect(findLatestCompletedBoundaryId(laterStreamingShape, true, 20)).toBe('agent-text:a1')
    })

    it('keeps the completed boundary while the active prompt is still queued', () => {
        const blocks: VisibleChatBlock[] = [
            userText('u1', { createdAt: 10, invokedAt: 10 }),
            agentText('a1', { createdAt: 11 })
        ]

        expect(findLatestCompletedBoundaryId(blocks, true, 20)).toBe('agent-text:a1')
    })

    it('keeps the boundary before the first user message when a running Pi turn is steered', () => {
        const blocks: VisibleChatBlock[] = [
            userText('u1', { invokedAt: 10 }),
            agentText('a1'),
            userText('u2', { invokedAt: 20 }),
            agentText('streaming'),
            userText('steer', { invokedAt: 30 }),
            agentText('after-steer')
        ]

        expect(findLatestCompletedBoundaryId(blocks, true, 20)).toBe('agent-text:a1')
    })

    it('cuts off active output when the active user row is outside the tail window', () => {
        const withCompletedHistory: VisibleChatBlock[] = [
            userText('u1', { invokedAt: 10 }),
            agentText('a1', { createdAt: 11 }),
            agentText('streaming', { createdAt: 30 })
        ]
        const activeOnly: VisibleChatBlock[] = [
            agentText('streaming', { createdAt: 30 })
        ]

        expect(findLatestCompletedBoundaryId(withCompletedHistory, true, 20)).toBe('agent-text:a1')
        expect(findLatestCompletedBoundaryId(activeOnly, true, 20)).toBeNull()
    })

    it('promotes the final assistant boundary after the active turn completes', () => {
        const blocks: VisibleChatBlock[] = [
            userText('u1', { invokedAt: 10 }),
            agentText('a1'),
            userText('u2', { invokedAt: 20 }),
            agentText('thinking'),
            agentEvent('progress', { type: 'message', message: 'Working' }),
            agentText('answer')
        ]

        expect(findLatestCompletedBoundaryId(blocks, false, null)).toBe('agent-text:answer')
    })

    it('does not expose a transient boundary when a running tail has no invoked user marker', () => {
        expect(findLatestCompletedBoundaryId([agentText('streaming')], true, null)).toBeNull()
    })
})

describe('message presentation timestamps', () => {
    it('uses invocation time for user-role messages and falls back to creation time', () => {
        expect(getBlockPresentationTimestamp(userText('queued', {
            createdAt: 100,
            invokedAt: 200
        }))).toBe(200)
        expect(getBlockPresentationTimestamp(userText('immediate', {
            createdAt: 300
        }))).toBe(300)
        expect(getBlockPresentationTimestamp(cliOutput('terminal', 'user', {
            createdAt: 400,
            invokedAt: 500
        }))).toBe(500)
    })

    it('keeps a joined response timestamp stable when older assistant blocks are prepended', () => {
        const middle = agentText('middle', { createdAt: 200 })
        const tail = agentText('tail', { createdAt: 300 })

        const initial = getResponseGroupTimestamps([middle, tail])
        expect(initial.get(middle)).toBe(300)

        const older = agentText('older', { createdAt: 100 })
        const prepended = getResponseGroupTimestamps([older, middle, tail])
        expect(prepended.get(older)).toBe(300)
    })

    it('splits response timestamps at user and system boundaries', () => {
        const first = agentText('a1', { createdAt: 100 })
        const second = agentText('a2', { createdAt: 200 })
        const third = agentText('a3', { createdAt: 400 })
        const fourth = agentText('a4', { createdAt: 600 })
        const timestamps = getResponseGroupTimestamps([
            first,
            second,
            userText('u1', { createdAt: 300 }),
            third,
            agentEvent('e1', { type: 'ready' }),
            fourth
        ])

        expect(timestamps.get(first)).toBe(200)
        expect(timestamps.get(third)).toBe(400)
        expect(timestamps.get(fourth)).toBe(600)
        expect(timestamps.size).toBe(3)
    })

    it('uses the latest grouped tool completion as response activity time', () => {
        const first = toolCall('t1', {
            createdAt: 100,
            tool: {
                ...toolCall('seed').tool,
                id: 't1',
                createdAt: 100,
                completedAt: 300
            }
        })
        const last = toolCall('t2', {
            createdAt: 200,
            tool: {
                ...toolCall('seed').tool,
                id: 't2',
                createdAt: 200,
                completedAt: 250
            }
        })
        const group = toolGroup('g1', [first, last], { createdAt: 100 })

        expect(getBlockPresentationTimestamp(group)).toBe(300)
        expect(getResponseGroupTimestamps([group]).get(group)).toBe(300)
    })
})

describe('aggregateResponseGroups', () => {
    it('1. sums usage and dedups model across distinct localIds in a single response group', () => {
        // user (no aggregate) → agent-text L1 → tool-call L1 → tool-call L2 → agent-text L3
        // 3 distinct turns. Group's first visible block is the agent-text at L1.
        const blocks: VisibleChatBlock[] = [
            userText('u1'),
            agentText('a1', {
                localId: 'L1',
                invokedAt: 100,
                durationMs: 1234,
                model: 'claude-sonnet-4-6',
                usage: { input_tokens: 10, output_tokens: 20, service_tier: 'standard' }
            }),
            toolCall('t1', { localId: 'L1' }),
            toolCall('t2', {
                localId: 'L2',
                invokedAt: 200,
                model: 'claude-sonnet-4-6',
                usage: { input_tokens: 5, output_tokens: 7, service_tier: 'standard' }
            }),
            agentText('a3', {
                localId: 'L3',
                invokedAt: 300,
                durationMs: 5678,
                model: 'claude-haiku-4-5-20251001',
                usage: { input_tokens: 3, output_tokens: 11, service_tier: 'standard' }
            })
        ]

        const aggregates = aggregateResponseGroups(blocks)
        const meta = aggregates.get('a1')
        expect(meta).toBeDefined()
        expect(meta?.turnCount).toBe(3)
        // input/output sums across the three distinct localIds.
        expect(meta?.usage?.input_tokens).toBe(10 + 5 + 3)
        expect(meta?.usage?.output_tokens).toBe(20 + 7 + 11)
        // Model dedup preserves first-seen order. "claude-sonnet-4-6" appears
        // twice (L1, L2) and must not be duplicated.
        expect(meta?.model).toBe('claude-sonnet-4-6, claude-haiku-4-5-20251001')
        // Invoke time = first turn (regression guard for the user-reported
        // disappearance after PR #555).
        expect(meta?.invokedAt).toBe(100)
        // Duration is intentionally undefined so the library does not surface
        // the first turn's stale duration on the aggregated card.
        expect(meta?.durationMs).toBeUndefined()
        // Only the group's first visible block carries an aggregate entry.
        expect(aggregates.has('u1')).toBe(false)
        expect(aggregates.has('t1')).toBe(false)
        expect(aggregates.has('t2')).toBe(false)
        expect(aggregates.has('a3')).toBe(false)
    })

    it('2. leaves a single-turn group untouched so the existing footer renders unchanged', () => {
        // localId 'L1' shared across multiple blocks → still one turn.
        const blocks: VisibleChatBlock[] = [
            userText('u1'),
            agentText('a1', {
                localId: 'L1',
                invokedAt: 42,
                durationMs: 999,
                model: 'claude-sonnet-4-6',
                usage: { input_tokens: 3, output_tokens: 19, service_tier: 'standard' }
            }),
            toolCall('t1', { localId: 'L1' })
        ]

        const aggregates = aggregateResponseGroups(blocks)
        // No entry → upstream callback emits the original per-block metadata.
        expect(aggregates.size).toBe(0)
    })

    it('3. splits response groups on each user-text boundary', () => {
        // user → agent L1 → tool L1 → user → agent L2 → agent L3
        const blocks: VisibleChatBlock[] = [
            userText('u1'),
            agentText('a1', {
                localId: 'L1',
                invokedAt: 100,
                model: 'claude-sonnet-4-6',
                usage: { input_tokens: 10, output_tokens: 20, service_tier: 'standard' }
            }),
            toolCall('t1', { localId: 'L1' }),
            userText('u2'),
            agentText('a2', {
                localId: 'L2',
                invokedAt: 200,
                model: 'claude-sonnet-4-6',
                usage: { input_tokens: 4, output_tokens: 8, service_tier: 'standard' }
            }),
            agentText('a3', {
                localId: 'L3',
                invokedAt: 300,
                model: 'claude-haiku-4-5-20251001',
                usage: { input_tokens: 5, output_tokens: 7, service_tier: 'standard' }
            })
        ]

        const aggregates = aggregateResponseGroups(blocks)
        // First group is a single turn → no entry.
        expect(aggregates.has('a1')).toBe(false)
        // Second group spans L2 + L3, first visible block is a2.
        const meta2 = aggregates.get('a2')
        expect(meta2?.turnCount).toBe(2)
        expect(meta2?.usage?.input_tokens).toBe(9)
        expect(meta2?.usage?.output_tokens).toBe(15)
        expect(meta2?.model).toBe('claude-sonnet-4-6, claude-haiku-4-5-20251001')
        expect(meta2?.invokedAt).toBe(200)
    })

    it('4. preserves first-seen order when dedup yields two distinct models in one group', () => {
        const blocks: VisibleChatBlock[] = [
            userText('u1'),
            agentText('a1', {
                localId: 'L1',
                invokedAt: 100,
                model: 'claude-sonnet-4-6',
                usage: { input_tokens: 1, output_tokens: 1, service_tier: 'standard' }
            }),
            agentText('a2', {
                localId: 'L2',
                invokedAt: 200,
                model: 'claude-haiku-4-5-20251001',
                usage: { input_tokens: 1, output_tokens: 1, service_tier: 'standard' }
            })
        ]

        const aggregates = aggregateResponseGroups(blocks)
        const meta = aggregates.get('a1')
        expect(meta?.model).toBe('claude-sonnet-4-6, claude-haiku-4-5-20251001')
    })

    it('5. falls back to a (model, usage) fingerprint to count turns when localId is null', () => {
        // Claude code spawn sessions today never stamp `localId`; all
        // blocks emitted in one Claude SDK message carry an identical
        // `usage` object instead. We dedup by that fingerprint so a
        // single turn does not over-count when its blocks repeat.
        const turn1Usage = { input_tokens: 1, output_tokens: 2, service_tier: 'standard' as const }
        const turn2Usage = { input_tokens: 4, output_tokens: 8, service_tier: 'standard' as const }
        const turn3Usage = { input_tokens: 16, output_tokens: 32, service_tier: 'standard' as const }
        const blocks: VisibleChatBlock[] = [
            userText('u1'),
            // turn 1: thinking + tool_use share one usage object
            agentText('a1', { localId: null, invokedAt: 100, model: 'claude-sonnet-4-6', usage: turn1Usage }),
            toolCall('t1', { localId: null, invokedAt: 105, model: 'claude-sonnet-4-6', usage: turn1Usage }),
            // turn 2: a different usage object -> new turn
            agentText('a2', { localId: null, invokedAt: 200, model: 'claude-sonnet-4-6', usage: turn2Usage }),
            // turn 3: a different model + usage -> new turn
            agentText('a3', { localId: null, invokedAt: 300, model: 'claude-haiku-4-5-20251001', usage: turn3Usage })
        ]

        const aggregates = aggregateResponseGroups(blocks)
        const meta = aggregates.get('a1')
        expect(meta?.turnCount).toBe(3)
        // sum across the three distinct turns
        expect(meta?.usage?.input_tokens).toBe(21)
        expect(meta?.usage?.output_tokens).toBe(42)
        expect(meta?.model).toBe('claude-sonnet-4-6, claude-haiku-4-5-20251001')
    })

    it('5a. fingerprint dedup is ordering-based: identical adjacent blocks count as one turn, identical non-adjacent blocks count as separate turns', () => {
        // Each Claude SDK message emits multiple blocks that share an
        // identical usage object — adjacent blocks must collapse to one
        // turn. But two distinct SDK messages occasionally happen to
        // produce the same (model, usage) fingerprint when separated by
        // a third turn with different totals. A Set-based dedup would
        // collapse those non-adjacent matches into one turn and under-
        // count; an ordering-based dedup only merges adjacent matches.
        const sharedUsage = { input_tokens: 5, output_tokens: 7, service_tier: 'standard' as const }
        const middleUsage = { input_tokens: 11, output_tokens: 13, service_tier: 'standard' as const }
        const blocks: VisibleChatBlock[] = [
            userText('u1'),
            // Turn 1 emits two blocks sharing the same usage fingerprint.
            agentText('a1', { localId: null, invokedAt: 100, model: 'claude-sonnet-4-6', usage: sharedUsage }),
            toolCall('t1', { localId: null, invokedAt: 101, model: 'claude-sonnet-4-6', usage: sharedUsage }),
            // Turn 2: different fingerprint.
            agentText('a2', { localId: null, invokedAt: 200, model: 'claude-sonnet-4-6', usage: middleUsage }),
            // Turn 3 happens to repeat turn 1's (model, usage) fingerprint.
            agentText('a3', { localId: null, invokedAt: 300, model: 'claude-sonnet-4-6', usage: sharedUsage })
        ]

        const aggregates = aggregateResponseGroups(blocks)
        const meta = aggregates.get('a1')
        // Three distinct turns: adjacent fingerprint match collapses (a1+t1),
        // non-adjacent fingerprint match does not (a1 vs a3).
        expect(meta?.turnCount).toBe(3)
        // Sum: shared + middle + shared.
        expect(meta?.usage?.input_tokens).toBe(5 + 11 + 5)
        expect(meta?.usage?.output_tokens).toBe(7 + 13 + 7)
    })

    it("5b. skips chunk blocks without model or usage so they do not inflate the turn count", () => {
        // hapi's hub stores tool_result chunks as separate agent-role
        // messages with no `model`, no `usage`, and `localId=null`.
        // They share an SDK turn with the preceding tool_use but the
        // fingerprint signal is missing, so the aggregator must skip
        // them rather than inflate the turn count.
        const turn1Usage = { input_tokens: 3, output_tokens: 8, service_tier: 'standard' as const }
        const turn2Usage = { input_tokens: 1, output_tokens: 5, service_tier: 'standard' as const }
        const blocks: VisibleChatBlock[] = [
            userText('u1'),
            agentText('a1', { localId: null, invokedAt: 100, model: 'claude-sonnet-4-6', usage: turn1Usage }),
            toolCall('t1', { localId: null, invokedAt: 101, model: 'claude-sonnet-4-6', usage: turn1Usage }),
            // tool_result chunk: no model, no usage
            agentText('a2_result', { localId: null, invokedAt: 102 }),
            // final turn with a different usage
            agentText('a3_final', { localId: null, invokedAt: 200, model: 'claude-sonnet-4-6', usage: turn2Usage })
        ]

        const aggregates = aggregateResponseGroups(blocks)
        const meta = aggregates.get('a1')
        expect(meta?.turnCount).toBe(2)
        expect(meta?.usage?.input_tokens).toBe(4)
        expect(meta?.usage?.output_tokens).toBe(13)
    })

    it('6. ends a response group at an agent-event boundary (library chunk flush)', () => {
        const blocks: VisibleChatBlock[] = [
            userText('u1'),
            agentText('a1', {
                localId: 'L1',
                invokedAt: 100,
                model: 'claude-sonnet-4-6',
                usage: { input_tokens: 10, output_tokens: 20, service_tier: 'standard' }
            }),
            // limit-reached splits the library's chunk; the next assistant
            // block starts a new card and therefore a new response group.
            agentEvent('e1', { type: 'limit-reached', endsAt: 0, limitType: '5h' }),
            agentText('a2', {
                localId: 'L2',
                invokedAt: 200,
                model: 'claude-sonnet-4-6',
                usage: { input_tokens: 4, output_tokens: 8, service_tier: 'standard' }
            }),
            agentText('a3', {
                localId: 'L3',
                invokedAt: 300,
                model: 'claude-haiku-4-5-20251001',
                usage: { input_tokens: 1, output_tokens: 1, service_tier: 'standard' }
            })
        ]

        const aggregates = aggregateResponseGroups(blocks)
        // Pre-event group is a single turn → no entry.
        expect(aggregates.has('a1')).toBe(false)
        // Post-event group has two turns starting at a2.
        const meta2 = aggregates.get('a2')
        expect(meta2?.turnCount).toBe(2)
        expect(meta2?.invokedAt).toBe(200)
        expect(meta2?.usage?.input_tokens).toBe(5)
        expect(meta2?.usage?.output_tokens).toBe(9)
    })

    it('does not aggregate user-role cli-output blocks (they do not belong to a response group)', () => {
        // Defensive: a cli-output with source='user' is rendered as a user
        // role message by the converter, so it must not be folded into an
        // assistant response group nor act as the group's first block.
        const blocks: VisibleChatBlock[] = [
            cliOutput('c1', 'user'),
            agentText('a1', {
                localId: 'L1',
                invokedAt: 100,
                model: 'claude-sonnet-4-6',
                usage: { input_tokens: 1, output_tokens: 2, service_tier: 'standard' }
            }),
            agentText('a2', {
                localId: 'L2',
                invokedAt: 200,
                model: 'claude-sonnet-4-6',
                usage: { input_tokens: 3, output_tokens: 4, service_tier: 'standard' }
            })
        ]

        const aggregates = aggregateResponseGroups(blocks)
        expect(aggregates.has('c1')).toBe(false)
        // a1 is the first visible block of the response group spanning L1+L2.
        const meta = aggregates.get('a1')
        expect(meta?.turnCount).toBe(2)
    })

    it('counts a tool-group whose tools all belong to a single turn as one turn', () => {
        // `buildVisibleChatBlocks` merges adjacent eligible tool-calls into a
        // single `tool-group` block. When every underlying tool shares one
        // turn (same localId, same usage), the aggregator must collapse them
        // to one turn — the group is not its own turn boundary.
        const turn1Usage = { input_tokens: 7, output_tokens: 11, service_tier: 'standard' as const }
        const turn2Usage = { input_tokens: 2, output_tokens: 9, service_tier: 'standard' as const }
        const tool1 = toolCall('t1', { localId: 'L1', invokedAt: 100, model: 'claude-sonnet-4-6', usage: turn1Usage })
        const tool2 = toolCall('t2', { localId: 'L1', invokedAt: 105, model: 'claude-sonnet-4-6', usage: turn1Usage })
        const blocks: VisibleChatBlock[] = [
            userText('u1'),
            toolGroup('g1', [tool1, tool2]),
            agentText('a1', {
                localId: 'L2',
                invokedAt: 200,
                model: 'claude-sonnet-4-6',
                usage: turn2Usage
            })
        ]

        const aggregates = aggregateResponseGroups(blocks)
        // g1 is the group's first visible block.
        const meta = aggregates.get('g1')
        expect(meta?.turnCount).toBe(2)
        // input/output sums across the tool-group turn and the agent-text turn.
        expect(meta?.usage?.input_tokens).toBe(7 + 2)
        expect(meta?.usage?.output_tokens).toBe(11 + 9)
        expect(meta?.invokedAt).toBe(100)
    })

    it('skips an empty tool-group block without throwing or inflating the turn count', () => {
        // Defensive: a malformed tool-group with zero tools must degrade to
        // null rather than crash. The surrounding response group continues.
        const blocks: VisibleChatBlock[] = [
            userText('u1'),
            toolGroup('g0', []),
            agentText('a1', {
                localId: 'L1',
                invokedAt: 100,
                model: 'claude-sonnet-4-6',
                usage: { input_tokens: 1, output_tokens: 2, service_tier: 'standard' }
            }),
            agentText('a2', {
                localId: 'L2',
                invokedAt: 200,
                model: 'claude-sonnet-4-6',
                usage: { input_tokens: 3, output_tokens: 4, service_tier: 'standard' }
            })
        ]

        const aggregates = aggregateResponseGroups(blocks)
        // g0 is the first visible block of the response group (no entry — the
        // empty group contributes no turn, and the boundary remains at the
        // user block).
        const meta = aggregates.get('g0')
        expect(meta?.turnCount).toBe(2)
        expect(meta?.usage?.input_tokens).toBe(4)
        expect(meta?.usage?.output_tokens).toBe(6)
    })

    it('counts every turn inside a tool-group that spans multiple assistant turns', () => {
        // Regression guard for the case the helper expands: a single
        // `tool-group` block may wrap tool-calls from two distinct turns.
        const turn1Usage = { input_tokens: 7, output_tokens: 11, service_tier: 'standard' as const }
        const turn2Usage = { input_tokens: 2, output_tokens: 9, service_tier: 'standard' as const }
        const tool1 = toolCall('t1', { localId: 'L1', invokedAt: 100, model: 'claude-sonnet-4-6', usage: turn1Usage })
        const tool2 = toolCall('t2', { localId: 'L2', invokedAt: 110, model: 'claude-haiku-4-5-20251001', usage: turn2Usage })
        const blocks: VisibleChatBlock[] = [
            userText('u1'),
            toolGroup('g1', [tool1, tool2])
        ]

        const aggregates = aggregateResponseGroups(blocks)
        const meta = aggregates.get('g1')
        expect(meta?.turnCount).toBe(2)
        expect(meta?.usage?.input_tokens).toBe(7 + 2)
        expect(meta?.usage?.output_tokens).toBe(11 + 9)
        expect(meta?.model).toBe('claude-sonnet-4-6, claude-haiku-4-5-20251001')
        expect(meta?.invokedAt).toBe(100)
    })

    it('keeps two fingerprint-mode turns distinct when only token totals coincide (different createdAt)', () => {
        // Two consecutive SDK messages happen to report identical
        // `(model, usage)` (rare but possible on very short turns). Different
        // createdAt values keep their fingerprints distinct so the aggregator
        // counts both turns instead of dedupping them.
        const usage = { input_tokens: 3, output_tokens: 5, service_tier: 'standard' as const }
        const blocks: VisibleChatBlock[] = [
            userText('u1'),
            agentText('a1', { localId: null, createdAt: 1000, invokedAt: 100, model: 'claude-sonnet-4-6', usage }),
            agentText('a2', { localId: null, createdAt: 2000, invokedAt: 200, model: 'claude-sonnet-4-6', usage })
        ]

        const aggregates = aggregateResponseGroups(blocks)
        const meta = aggregates.get('a1')
        expect(meta?.turnCount).toBe(2)
        expect(meta?.usage?.input_tokens).toBe(3 + 3)
        expect(meta?.usage?.output_tokens).toBe(5 + 5)
    })

    it('preserves a 0 sum on cache token fields instead of folding it to undefined', () => {
        // Both turns omit cache_creation/cache_read entirely. The aggregator
        // must not invent a 0 either — the field remains undefined when no
        // turn carried a value. Conversely, if one turn reports 0 explicitly
        // we keep 0 in the sum (covered by the next case).
        const blocks: VisibleChatBlock[] = [
            userText('u1'),
            agentText('a1', {
                localId: 'L1',
                invokedAt: 100,
                model: 'claude-sonnet-4-6',
                usage: { input_tokens: 1, output_tokens: 2, service_tier: 'standard' }
            }),
            agentText('a2', {
                localId: 'L2',
                invokedAt: 200,
                model: 'claude-sonnet-4-6',
                usage: { input_tokens: 3, output_tokens: 4, service_tier: 'standard' }
            })
        ]

        const aggregates = aggregateResponseGroups(blocks)
        const meta = aggregates.get('a1')
        expect(meta?.usage?.cache_creation_input_tokens).toBeUndefined()
        expect(meta?.usage?.cache_read_input_tokens).toBeUndefined()
    })

    it('keeps an explicit 0 in a cache token sum (does not coerce 0 → undefined via ||)', () => {
        // Regression for the `(a ?? 0) + (b ?? 0) || undefined` pattern:
        // 0 + 0 must remain 0 when at least one turn carried the field
        // explicitly, otherwise downstream surfaces lose the signal.
        const blocks: VisibleChatBlock[] = [
            userText('u1'),
            agentText('a1', {
                localId: 'L1',
                invokedAt: 100,
                model: 'claude-sonnet-4-6',
                usage: {
                    input_tokens: 1,
                    output_tokens: 2,
                    cache_creation_input_tokens: 0,
                    cache_read_input_tokens: 0,
                    service_tier: 'standard'
                }
            }),
            agentText('a2', {
                localId: 'L2',
                invokedAt: 200,
                model: 'claude-sonnet-4-6',
                usage: {
                    input_tokens: 3,
                    output_tokens: 4,
                    cache_creation_input_tokens: 0,
                    cache_read_input_tokens: 0,
                    service_tier: 'standard'
                }
            })
        ]

        const aggregates = aggregateResponseGroups(blocks)
        const meta = aggregates.get('a1')
        expect(meta?.usage?.cache_creation_input_tokens).toBe(0)
        expect(meta?.usage?.cache_read_input_tokens).toBe(0)
    })

    it('keeps a partial cache token value when only one turn carries it', () => {
        // The other turn contributes 0 (treated as the missing-side default)
        // and the sum equals the side that did carry a value.
        const blocks: VisibleChatBlock[] = [
            userText('u1'),
            agentText('a1', {
                localId: 'L1',
                invokedAt: 100,
                model: 'claude-sonnet-4-6',
                usage: {
                    input_tokens: 1,
                    output_tokens: 2,
                    cache_creation_input_tokens: 50,
                    service_tier: 'standard'
                }
            }),
            agentText('a2', {
                localId: 'L2',
                invokedAt: 200,
                model: 'claude-sonnet-4-6',
                usage: {
                    input_tokens: 3,
                    output_tokens: 4,
                    service_tier: 'standard'
                }
            })
        ]

        const aggregates = aggregateResponseGroups(blocks)
        const meta = aggregates.get('a1')
        expect(meta?.usage?.cache_creation_input_tokens).toBe(50)
        expect(meta?.usage?.cache_read_input_tokens).toBeUndefined()
    })

    it('does not surface cache_read/cache_creation tokens via aggregation (sums them but display ignores)', () => {
        // We still sum every UsageData field so the aggregate is structurally
        // complete, but the visible label only consumes input/output. This
        // lets future surfaces decide independently.
        const blocks: VisibleChatBlock[] = [
            userText('u1'),
            agentText('a1', {
                localId: 'L1',
                invokedAt: 100,
                model: 'claude-sonnet-4-6',
                usage: {
                    input_tokens: 1,
                    output_tokens: 2,
                    cache_creation_input_tokens: 100,
                    cache_read_input_tokens: 50,
                    service_tier: 'standard'
                }
            }),
            agentText('a2', {
                localId: 'L2',
                invokedAt: 200,
                model: 'claude-sonnet-4-6',
                usage: {
                    input_tokens: 3,
                    output_tokens: 4,
                    cache_creation_input_tokens: 200,
                    cache_read_input_tokens: 50,
                    service_tier: 'standard'
                }
            })
        ]

        const aggregates = aggregateResponseGroups(blocks)
        const meta = aggregates.get('a1')
        expect(meta?.usage?.cache_creation_input_tokens).toBe(300)
        expect(meta?.usage?.cache_read_input_tokens).toBe(100)
    })

    it('prefers a result summary for single-turn and tool-group response metadata', () => {
        const summary = {
            usage: { input_tokens: 100, output_tokens: 20 },
            modelUsage: { 'claude-opus-5': { inputTokens: 100, outputTokens: 20 } },
            totalCostUsd: 0.02,
            numTurns: 2,
            durationMs: 1500
        }
        const singleTurn = Object.assign(agentText('single', {
            localId: 'L1', model: 'derived-model', usage: { input_tokens: 1, output_tokens: 1 }
        }), { roundSummary: summary })
        const groupedTurn = Object.assign(agentText('grouped', {
            localId: 'L2', model: 'derived-model', usage: { input_tokens: 2, output_tokens: 2 }
        }), { roundSummary: summary })
        const tool = toolGroup('tool-group', [toolCall('tool', { localId: 'L2' })])

        expect(aggregateResponseGroups([userText('u1'), singleTurn]).get('single')?.roundSummary).toEqual(summary)
        expect(aggregateResponseGroups([userText('u2'), groupedTurn, tool]).get('grouped')?.roundSummary).toEqual(summary)
    })

    it('derives Codex Round duration from invocation to response completion', () => {
        const summary = {
            provider: 'codex' as const,
            modelUsage: {
                'gpt-5.4': { inputTokens: 100, outputTokens: 10 }
            },
            numTurns: 1
        }
        const blocks: VisibleChatBlock[] = [
            userText('u1', { invokedAt: 1_000 }),
            Object.assign(agentText('codex-answer', { createdAt: 2_800 }), { roundSummary: summary })
        ]

        expect(aggregateResponseGroups(blocks).get('codex-answer')?.roundSummary).toEqual({
            ...summary,
            durationMs: 1_800
        })
    })

    it('preserves a tool-only result summary through tool-call to tool-group conversion', () => {
        const summary = {
            usage: { input_tokens: 100, output_tokens: 20 },
            modelUsage: { 'claude-opus-5': { inputTokens: 100, outputTokens: 20 } },
            totalCostUsd: 0.02,
            numTurns: 2,
            durationMs: 1500
        }
        const firstTool = Object.assign(toolCall('read', { localId: 'L1' }), { roundSummary: summary })
        const visible = buildVisibleChatBlocks([
            userText('u1'),
            firstTool,
            toolCall('grep', { localId: 'L1' })
        ], { hasMoreMessages: false })
        const group = visible.find(block => block.kind === 'tool-group')
        if (!group || group.kind !== 'tool-group') throw new Error('Expected tool group')

        expect(group.roundSummary).toEqual(summary)
        expect(aggregateResponseGroups(visible).get(group.id)?.roundSummary).toEqual(summary)
    })
})
