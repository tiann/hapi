import type {
    AgentEvent,
    AgentEventBlock,
    AgentReasoningBlock,
    AgentTextBlock,
    ChatBlock,
    GeneratedImageBlock,
    DisplayLinksBlock,
    CliOutputBlock,
    CodexReviewBlock,
    ToolCallBlock,
    ToolPermission,
    UserTextBlock,
    RoundSummary,
    RoundModelUsage,
    UsageData,
} from '@/chat/types'
import { areInlineMediaSourcesEqual } from '@/chat/inlineMediaSource'

export type ChatBlocksById = Map<string, ChatBlock>

function indexBlocks(blocks: ChatBlock[], map: ChatBlocksById): void {
    for (const block of blocks) {
        map.set(block.id, block)
        if (block.kind === 'tool-call') {
            indexBlocks(block.children, map)
        }
    }
}

function areUsageDataEqual(left?: UsageData, right?: UsageData): boolean {
    if (left === right) return true
    if (!left || !right) return false
    return left.input_tokens === right.input_tokens
        && left.output_tokens === right.output_tokens
        && left.cache_creation_input_tokens === right.cache_creation_input_tokens
        && left.cache_read_input_tokens === right.cache_read_input_tokens
        && left.context_tokens === right.context_tokens
        && left.context_window === right.context_window
        && left.thread_id === right.thread_id
        && left.scope_role === right.scope_role
        && left.service_tier === right.service_tier
}

function areRoundModelUsagesEqual(left: RoundModelUsage, right: RoundModelUsage): boolean {
    return left.inputTokens === right.inputTokens
        && left.outputTokens === right.outputTokens
        && left.cacheReadInputTokens === right.cacheReadInputTokens
        && left.cacheCreationInputTokens === right.cacheCreationInputTokens
}

function areRoundSummariesEqual(left?: RoundSummary, right?: RoundSummary): boolean {
    if (left === right) return true
    if (!left || !right) return false
    const leftModels = Object.keys(left.modelUsage)
    const rightModels = Object.keys(right.modelUsage)
    return left.provider === right.provider
        && left.agyUsage?.input_tokens === right.agyUsage?.input_tokens
        && left.agyUsage?.output_tokens === right.agyUsage?.output_tokens
        && left.agyUsage?.thinking_tokens === right.agyUsage?.thinking_tokens
        && left.agyUsage?.cache_read_tokens === right.agyUsage?.cache_read_tokens
        && left.agyUsage?.total_tokens === right.agyUsage?.total_tokens
        && left.totalCostUsd === right.totalCostUsd
        && left.numTurns === right.numTurns
        && left.durationMs === right.durationMs
        && left.generationMs === right.generationMs
        && left.generationOutputTokens === right.generationOutputTokens
        && areUsageDataEqual(left.usage, right.usage)
        && leftModels.length === rightModels.length
        && leftModels.every(model => right.modelUsage[model] !== undefined
            && areRoundModelUsagesEqual(left.modelUsage[model], right.modelUsage[model]))
}

function areStringArraysEqual(left?: string[] | null, right?: string[] | null): boolean {
    if (left === right) return true
    if (!left || !right) return false
    if (left.length !== right.length) return false
    for (let i = 0; i < left.length; i += 1) {
        if (left[i] !== right[i]) return false
    }
    return true
}

type AnswersFormat = Record<string, string[]> | Record<string, { answers: string[] }>

function normalizeAnswerEntry(entry: string[] | { answers: string[] }): string[] {
    if (Array.isArray(entry)) {
        return entry
    }
    return entry.answers ?? []
}

function areAnswersEqual(
    left?: AnswersFormat | null,
    right?: AnswersFormat | null
): boolean {
    if (left === right) return true
    if (!left || !right) return false
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    leftKeys.sort()
    rightKeys.sort()
    for (let i = 0; i < leftKeys.length; i += 1) {
        const leftKey = leftKeys[i]
        if (leftKey !== rightKeys[i]) return false
        const leftEntry = (left as Record<string, string[] | { answers: string[] }>)[leftKey]
        const rightEntry = (right as Record<string, string[] | { answers: string[] }>)[leftKey]
        if (!areStringArraysEqual(normalizeAnswerEntry(leftEntry), normalizeAnswerEntry(rightEntry))) return false
    }
    return true
}

function arePermissionsEqual(left?: ToolPermission, right?: ToolPermission): boolean {
    if (left === right) return true
    if (!left || !right) return false
    return left.id === right.id
        && left.status === right.status
        && left.reason === right.reason
        && left.mode === right.mode
        && left.decision === right.decision
        && left.date === right.date
        && left.createdAt === right.createdAt
        && left.completedAt === right.completedAt
        && areStringArraysEqual(left.allowedTools, right.allowedTools)
        && areAnswersEqual(left.answers, right.answers)
}

function getEventKey(event: AgentEvent): string {
    switch (event.type) {
        case 'switch':
            return `switch:${event.mode}`
        case 'message':
            return `message:${event.message}`
        case 'title-changed':
            return `title:${event.title}`
        case 'limit-reached':
            return `limit:${event.endsAt}:${(event as Record<string, unknown>).limitType}`
        case 'limit-warning':
            return `limit-warning:${event.endsAt}:${(event as Record<string, unknown>).utilization}:${(event as Record<string, unknown>).limitType}`
        case 'ready':
            return 'ready'
        default:
            try {
                return JSON.stringify(event)
            } catch {
                return event.type
            }
    }
}

function areAgentEventsEqual(left: AgentEvent, right: AgentEvent): boolean {
    if (left === right) return true
    return getEventKey(left) === getEventKey(right)
}

function areUserTextBlocksEqual(left: UserTextBlock, right: UserTextBlock): boolean {
    return left.text === right.text
        && left.status === right.status
        && left.originalText === right.originalText
        && left.localId === right.localId
        && left.createdAt === right.createdAt
        && left.meta === right.meta
}

function areAgentTextBlocksEqual(left: AgentTextBlock, right: AgentTextBlock): boolean {
    return left.text === right.text
        && areStringArraysEqual(left.sourceMessageIds, right.sourceMessageIds)
        && left.localId === right.localId
        && left.createdAt === right.createdAt
        && left.meta === right.meta
        && areRoundSummariesEqual(left.roundSummary, right.roundSummary)
}

function areAgentReasoningBlocksEqual(left: AgentReasoningBlock, right: AgentReasoningBlock): boolean {
    return left.text === right.text
        && areStringArraysEqual(left.sourceMessageIds, right.sourceMessageIds)
        && left.localId === right.localId
        && left.createdAt === right.createdAt
        && left.meta === right.meta
        && areRoundSummariesEqual(left.roundSummary, right.roundSummary)
}

function areCliOutputBlocksEqual(left: CliOutputBlock, right: CliOutputBlock): boolean {
    return left.text === right.text
        && left.localId === right.localId
        && left.createdAt === right.createdAt
        && left.source === right.source
        && left.meta === right.meta
        && areRoundSummariesEqual(left.roundSummary, right.roundSummary)
}

function areGeneratedImageBlocksEqual(left: GeneratedImageBlock, right: GeneratedImageBlock): boolean {
    return left.localId === right.localId
        && left.createdAt === right.createdAt
        && left.imageId === right.imageId
        && left.fileName === right.fileName
        && left.mimeType === right.mimeType
        && areInlineMediaSourcesEqual(left.source, right.source)
        && left.meta === right.meta
        && areRoundSummariesEqual(left.roundSummary, right.roundSummary)
}

function areDisplayLinksBlocksEqual(left: DisplayLinksBlock, right: DisplayLinksBlock): boolean {
    if (left.localId !== right.localId || left.createdAt !== right.createdAt || left.meta !== right.meta) {
        return false
    }
    if (!areRoundSummariesEqual(left.roundSummary, right.roundSummary)) return false
    if (left.urls.length !== right.urls.length) return false
    for (let i = 0; i < left.urls.length; i += 1) {
        if (left.urls[i]?.href !== right.urls[i]?.href || left.urls[i]?.title !== right.urls[i]?.title) {
            return false
        }
    }
    if ((left.texts?.length ?? 0) !== (right.texts?.length ?? 0)) return false
    const leftTexts = left.texts ?? []
    const rightTexts = right.texts ?? []
    for (let i = 0; i < leftTexts.length; i += 1) {
        if (leftTexts[i]?.value !== rightTexts[i]?.value || leftTexts[i]?.title !== rightTexts[i]?.title) {
            return false
        }
    }
    return true
}

function areCodexReviewBlocksEqual(left: CodexReviewBlock, right: CodexReviewBlock): boolean {
    return left.review === right.review
        && left.localId === right.localId
        && left.createdAt === right.createdAt
        && left.meta === right.meta
        && areRoundSummariesEqual(left.roundSummary, right.roundSummary)
}

function areAgentEventBlocksEqual(left: AgentEventBlock, right: AgentEventBlock): boolean {
    return left.createdAt === right.createdAt
        && left.meta === right.meta
        && areAgentEventsEqual(left.event, right.event)
}

function areToolCallsEqual(left: ToolCallBlock, right: ToolCallBlock, childrenSame: boolean): boolean {
    if (!childrenSame) return false
    return left.localId === right.localId
        && left.createdAt === right.createdAt
        && left.meta === right.meta
        && left.tool.id === right.tool.id
        && left.tool.name === right.tool.name
        && left.tool.state === right.tool.state
        && left.tool.input === right.tool.input
        && left.tool.result === right.tool.result
        && left.tool.description === right.tool.description
        && left.tool.createdAt === right.tool.createdAt
        && left.tool.startedAt === right.tool.startedAt
        && left.tool.startUnavailable === right.tool.startUnavailable
        && left.tool.executionDurationMs === right.tool.executionDurationMs
        && left.tool.completedAt === right.tool.completedAt
        && left.tool.execStartedAt === right.tool.execStartedAt
        && left.tool.execCompletedAt === right.tool.execCompletedAt
        && arePermissionsEqual(left.tool.permission, right.tool.permission)
        && areRoundSummariesEqual(left.roundSummary, right.roundSummary)
}

function reconcileBlockList(blocks: ChatBlock[], prevById: ChatBlocksById): ChatBlock[] {
    let changed = false
    const reconciled = blocks.map((block) => {
        const next = reconcileBlock(block, prevById)
        if (next !== block) {
            changed = true
        }
        return next
    })
    return changed ? reconciled : blocks
}

function reconcileBlock(block: ChatBlock, prevById: ChatBlocksById): ChatBlock {
    const prev = prevById.get(block.id)

    if (block.kind === 'tool-call') {
        const nextChildren = reconcileBlockList(block.children, prevById)
        const nextBlock = nextChildren === block.children
            ? block
            : { ...block, children: nextChildren }

        if (prev && prev.kind === 'tool-call') {
            const childrenSame = prev.children.length === nextChildren.length
                && prev.children.every((child, idx) => child === nextChildren[idx])
            if (areToolCallsEqual(prev, nextBlock, childrenSame)) {
                return prev
            }
        }
        return nextBlock
    }

    if (!prev || prev.kind !== block.kind) {
        return block
    }

    if (block.kind === 'user-text') {
        const prevBlock = prev as UserTextBlock
        return areUserTextBlocksEqual(prevBlock, block) ? prevBlock : block
    }

    if (block.kind === 'agent-text') {
        const prevBlock = prev as AgentTextBlock
        return areAgentTextBlocksEqual(prevBlock, block) ? prevBlock : block
    }

    if (block.kind === 'cli-output') {
        const prevBlock = prev as CliOutputBlock
        return areCliOutputBlocksEqual(prevBlock, block) ? prevBlock : block
    }

    if (block.kind === 'agent-reasoning') {
        const prevBlock = prev as AgentReasoningBlock
        return areAgentReasoningBlocksEqual(prevBlock, block) ? prevBlock : block
    }

    if (block.kind === 'generated-image') {
        const prevBlock = prev as GeneratedImageBlock
        return areGeneratedImageBlocksEqual(prevBlock, block) ? prevBlock : block
    }

    if (block.kind === 'display-links') {
        const prevBlock = prev as DisplayLinksBlock
        return areDisplayLinksBlocksEqual(prevBlock, block) ? prevBlock : block
    }

    if (block.kind === 'codex-review') {
        const prevBlock = prev as CodexReviewBlock
        return areCodexReviewBlocksEqual(prevBlock, block) ? prevBlock : block
    }

    const prevBlock = prev as AgentEventBlock
    return areAgentEventBlocksEqual(prevBlock, block) ? prevBlock : block
}

export function reconcileChatBlocks(nextBlocks: ChatBlock[], prevById: ChatBlocksById): {
    blocks: ChatBlock[]
    byId: ChatBlocksById
} {
    const blocks = reconcileBlockList(nextBlocks, prevById)
    const byId: ChatBlocksById = new Map()
    indexBlocks(blocks, byId)
    return { blocks, byId }
}
