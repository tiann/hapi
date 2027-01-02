import type { AgentEventBlock, AgentReasoningBlock, AgentTextBlock, ChatBlock, CliOutputBlock, CodexReviewBlock, RoundSummary, ToolCallBlock, ToolPermission, UserTextBlock } from '@/chat/types'
import type { RoundSegment } from '@hapi/protocol/schemas'
import type { TracedMessage } from '@/chat/tracer'
import { createCliOutputBlock, isCliOutputText, mergeCliOutputBlocks } from '@/chat/reducerCliOutput'
import { parseMessageAsEvent } from '@/chat/reducerEvents'
import { collectTitleChanges, ensureToolBlock, extractTitleFromChangeTitleInput, isChangeTitleToolName, type PermissionEntry } from '@/chat/reducerTools'
import { isSubagentToolName } from '@/chat/subagentTool'
import { isTitlesOnly } from '@/chat/thinkingTitle'
import { asString, isObject } from '@hapi/protocol'

type AgentRunTiming = { turnId: string; status: string; nativeStart: boolean; nativeFinish: boolean; startedAt: number | null; completedAt: number | null }

function applyAgentRunTiming(block: ToolCallBlock, timing: AgentRunTiming): void {
    block.tool = { ...block.tool, startedAt: timing.startedAt, completedAt: timing.completedAt,
        startUnavailable: timing.startedAt === null }
}

/**
 * A question tool call's own input can predate what limits its answers (agy
 * learns whether free text is allowed only when the form arrives), so take
 * `allowFreeText` from the pending request's input for questions that carry
 * none. Anything else is left as is.
 */
function withRequestFreeTextFlags(input: unknown, requestInput: unknown): unknown {
    if (!isObject(input) || !isObject(requestInput)) return input
    const requestQuestions = requestInput.questions
    if (!Array.isArray(input.questions) || !Array.isArray(requestQuestions)) return input
    let changed = false
    const questions = input.questions.map((question, index) => {
        const requested: unknown = requestQuestions[index]
        if (!isObject(question) || 'allowFreeText' in question) return question
        if (!isObject(requested) || typeof requested.allowFreeText !== 'boolean') return question
        changed = true
        return { ...question, allowFreeText: requested.allowFreeText }
    })
    return changed ? { ...input, questions } : input
}

function getEventString(event: Record<string, unknown>, key: string): string | null {
    return asString(event[key])
}

// Stream identity must match the wire-level semantics in @hapi/protocol
// (blank ids are not streams): a blank value falls back to row-derived ids
// instead of colliding every blank-id row onto one block identity.
function nonBlank(value: unknown): string | null {
    const raw = asString(value)
    return raw !== null && raw.trim().length > 0 ? raw : null
}

function getEventNumber(event: Record<string, unknown>, key: string): number | null {
    const value = event[key]
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function getAgentRunStartedAt(event: Record<string, unknown>): number | null {
    return getEventNumber(event, 'startedAt') ?? getEventNumber(event, 'started_at')
}

function getAgentRunCompletedAt(event: Record<string, unknown>): number | null {
    return getEventNumber(event, 'completedAt') ?? getEventNumber(event, 'completed_at')
}

function setEarliestStartedAt(block: ToolCallBlock, startedAt: number | null): void {
    if (startedAt === null) return
    const nextStartedAt = block.tool.startedAt === null
        ? startedAt
        : Math.min(block.tool.startedAt, startedAt)
    if (nextStartedAt !== block.tool.startedAt) {
        block.tool = { ...block.tool, startedAt: nextStartedAt }
    }
}

// Mirror of setEarliestStartedAt for the Claude-entry execution-machine start
// timestamp. Only ever fed a real Claude `agentTimestamp` (never the hub
// receive time) so the both-or-neither contract in `toolDurationMs` holds; a
// null argument is a no-op. Takes the earliest so it also backfills correctly
// when the tool_result entry was processed before the tool_use entry.
function setEarliestExecStartedAt(block: ToolCallBlock, execStartedAt: number | null): void {
    if (execStartedAt === null) return
    const nextExecStartedAt = block.tool.execStartedAt === null
        ? execStartedAt
        : Math.min(block.tool.execStartedAt, execStartedAt)
    if (nextExecStartedAt !== block.tool.execStartedAt) {
        block.tool = { ...block.tool, execStartedAt: nextExecStartedAt }
    }
}

function getAgentRunCardId(event: Record<string, unknown>, fallback: string): string {
    return getEventString(event, 'cardId') ?? getEventString(event, 'card_id') ?? fallback
}

function isFallbackAgentRunCardId(cardId: string, agentId: string | null): boolean {
    return agentId !== null && cardId === `codex-agent:${agentId}`
}

function mapAgentRunStatusToToolState(status: string | null): ToolCallBlock['tool']['state'] {
    if (status === 'completed') return 'completed'
    if (
        status === 'failed'
        || status === 'error'
        || status === 'canceled'
        || status === 'cancelled'
        || status === 'notFound'
        || status === 'not_found'
    ) return 'error'
    if (status === 'pending') return 'pending'
    return 'running'
}

/**
 * Puts each segment of a steered turn on the replies it covers: the last one
 * joins the turn's totals, the earlier ones go before the steer that ended them.
 */
function attachRoundSegments(blocks: ChatBlock[], tailIndex: number, summary: RoundSummary, segments: RoundSegment[] | undefined): void {
    if (!segments) return
    const isUser = (block: ChatBlock) => block.kind === 'user-text' || (block.kind === 'cli-output' && block.source === 'user')
    const tail = blocks[tailIndex]
    const steerIndexOf = (steerLocalId: string | undefined) =>
        steerLocalId ? blocks.findLastIndex(block => block.kind === 'user-text' && block.localId === steerLocalId) : -1
    // The last segment belongs to the reply that follows the final steer; with
    // no such reply the summary block is the last reply before the steer and
    // keeps the whole-turn totals without a segment.
    const lastSteerIndex = steerIndexOf(segments[segments.length - 1].steer_local_id)
    if (tail && tailIndex > lastSteerIndex && tail.kind !== 'user-text' && tail.kind !== 'agent-event' && tail.roundSummary) {
        tail.roundSummary = { ...tail.roundSummary, segment: { ...segments[segments.length - 1], last: true } }
    }
    const models = Object.keys(summary.modelUsage)
    for (let segmentIndex = segments.length - 1; segmentIndex > 0; segmentIndex -= 1) {
        const steerIndex = steerIndexOf(segments[segmentIndex].steer_local_id)
        if (steerIndex === -1) return
        let firstIndex = -1
        for (let index = steerIndex - 1; index >= 0 && !isUser(blocks[index]); index -= 1) {
            if (blocks[index].kind !== 'agent-event') firstIndex = index
            else if (firstIndex !== -1) break
        }
        if (firstIndex === tailIndex) continue
        const target = blocks[firstIndex]
        if (!target || target.kind === 'user-text' || target.kind === 'agent-event') continue
        target.roundSummary = {
            // Codex already reported this side's own requests.
            ...(target.roundSummary?.provider === 'codex'
                ? target.roundSummary
                : { provider: summary.provider, modelUsage: models.length === 1 ? { [models[0]]: {} } : {} }),
            segment: { ...segments[segmentIndex - 1], last: false }
        }
    }
}

/** Returns the index of the block that carries the summary, or -1. */
function attachCodexRoundSummaryToLatestGroup(blocks: ChatBlock[], summary: RoundSummary): number {
    type SummaryTargetBlock = Exclude<ChatBlock, UserTextBlock | AgentEventBlock>
    const isSummaryTarget = (block: ChatBlock): block is SummaryTargetBlock =>
        block.kind !== 'user-text'
        && block.kind !== 'agent-event'
        && !(block.kind === 'cli-output' && block.source === 'user')

    let targetIndex = summary.turnId
        ? blocks.findLastIndex(block => isSummaryTarget(block) && isObject(block.meta) && block.meta.codexTurnId === summary.turnId)
        : blocks.length - 1
    // Persisted replies from earlier versions have no native turn IDs.
    if (targetIndex === -1 && summary.usage) {
        for (let index = blocks.length - 1; index >= 0 && isSummaryTarget(blocks[index]); index -= 1) {
            const meta = blocks[index].meta
            if (isObject(meta) && typeof meta.codexTurnId === 'string') return -1
        }
        targetIndex = blocks.length - 1
    }
    let firstIndex = -1
    for (let index = targetIndex; index >= 0; index -= 1) {
        if (!isSummaryTarget(blocks[index])) break
        firstIndex = index
    }
    if (firstIndex === -1) return -1

    const firstBlock = blocks[firstIndex]
    if (isSummaryTarget(firstBlock)) {
        const previousSummary = firstBlock.roundSummary
        if (previousSummary?.turnId && summary.turnId && previousSummary.turnId !== summary.turnId) {
            for (let index = targetIndex + 1; index < blocks.length && isSummaryTarget(blocks[index]); index += 1) {
                const meta = blocks[index].meta
                if (isObject(meta) && meta.codexTurnId === previousSummary.turnId) return -1
            }
        }
        const previous = previousSummary?.provider === 'codex'
            && (!summary.turnId || previousSummary.turnId === summary.turnId) ? previousSummary : undefined
        firstBlock.roundSummary = {
            ...previous,
            ...summary,
            modelUsage: summary.usage ? summary.modelUsage : previous?.modelUsage ?? summary.modelUsage,
            durationMs: summary.durationMs ?? previous?.durationMs
        }
    }
    return firstIndex
}

function isTerminalAgentRunState(state: ToolCallBlock['tool']['state']): boolean {
    return state === 'completed' || state === 'error'
}

function isNonTerminalAgentRunState(state: ToolCallBlock['tool']['state']): boolean {
    return state === 'running' || state === 'pending'
}

function shouldIgnoreAgentRunNonTerminalUpdateAfterTerminal(
    block: ToolCallBlock,
    nextState: ToolCallBlock['tool']['state'],
    event: Record<string, unknown>
): boolean {
    if (!isTerminalAgentRunState(block.tool.state)) return false
    if (!isNonTerminalAgentRunState(nextState)) return false

    const activityKind = getEventString(event, 'activityKind') ?? getEventString(event, 'activity_kind')
    return activityKind === 'wait_agent' || activityKind === 'close_agent'
}

function isCloseAgentCleanupUpdate(event: Record<string, unknown>): boolean {
    const activityKind = getEventString(event, 'activityKind') ?? getEventString(event, 'activity_kind')
    if (activityKind === 'close_agent' || activityKind === 'closed') return true

    const activity = getEventString(event, 'activity')
    const statusText = getEventString(event, 'statusText') ?? getEventString(event, 'status_text')
    if (activityKind !== 'canceled' || (activity !== 'Closed' && statusText !== 'Closed')) return false

    const result = isObject(event.result) ? event.result : null
    return Boolean(result && (isObject(result.previous_status) || isObject(result.previousStatus)))
}

function shouldIgnoreAgentRunCloseCleanupAfterTerminal(
    block: ToolCallBlock,
    status: string | null,
    event: Record<string, unknown>
): boolean {
    if (!isTerminalAgentRunState(block.tool.state)) return false
    if (status === 'failed' || status === 'error') return false
    return isCloseAgentCleanupUpdate(event)
}

function getAgentRunDisplayPatch(event: Record<string, unknown>): Record<string, unknown> {
    const patch: Record<string, unknown> = {}
    const summary = getEventString(event, 'summary')
    const activity = getEventString(event, 'activity')
    const activityKind = getEventString(event, 'activityKind') ?? getEventString(event, 'activity_kind')

    if (summary) patch.summary = summary
    if (activity) patch.activity = activity
    if (activityKind) patch.activityKind = activityKind

    return patch
}

function getAgentRunFingerprint(event: Record<string, unknown>): string | null {
    const summary = getEventString(event, 'summary')
    if (summary) return summary

    const input = isObject(event.input) ? event.input : null
    const direct = input ? asString(input.message) ?? asString(input.prompt) : null
    if (direct) return direct.replace(/\s+/g, ' ').trim()

    if (input && Array.isArray(input.items)) {
        const text = input.items
            .map((item) => isObject(item) ? asString(item.text) : null)
            .filter((part): part is string => Boolean(part))
            .join('\n\n')
            .replace(/\s+/g, ' ')
            .trim()
        return text.length > 0 ? text : null
    }

    return null
}

function isAgentNotFoundUpdate(event: Record<string, unknown>): boolean {
    const status = getEventString(event, 'status')
    const activityKind = getEventString(event, 'activityKind') ?? getEventString(event, 'activity_kind')
    return status === 'notFound'
        || status === 'not_found'
        || activityKind === 'not_found'
}

function isAgentToolOnlyUpdate(event: Record<string, unknown>): boolean {
    const activityKind = getEventString(event, 'activityKind') ?? getEventString(event, 'activity_kind')
    return activityKind === 'wait_agent'
        || activityKind === 'send_input'
        || activityKind === 'resume_agent'
        || activityKind === 'close_agent'
        || isAgentNotFoundUpdate(event)
}

function isOrphanAgentRunBlock(block: ToolCallBlock): boolean {
    if (block.children.length > 0) return false
    if (block.tool.result !== undefined) return false
    if (block.tool.state === 'completed' || block.tool.state === 'error') return false
    if (isObject(block.tool.input) && (asString(block.tool.input.agentId) || asString(block.tool.input.agent_id))) {
        return false
    }
    return true
}

function prefixAgentTraceId(agentId: string, kind: 'trace' | 'call', id: string): string {
    const prefix = `codex-agent:${agentId}:`
    return id.startsWith(prefix) ? id : `${prefix}${kind}:${id}`
}

function normalizeTraceMessage(
    agentId: string,
    message: unknown,
    source: TracedMessage,
): TracedMessage[] {
    const data = isObject(message) ? message : null
    if (!data || typeof data.type !== 'string') return []

    const traceId = prefixAgentTraceId(agentId, 'trace', asString(data.id) ?? `${source.id}:trace`)
    const createdAt = source.createdAt
    const base = {
        localId: null,
        createdAt,
        isSidechain: false,
        meta: source.meta
    }

    if (data.type === 'error' && typeof data.message === 'string') {
        return [{
            ...base,
            id: traceId,
            role: 'event',
            content: { type: 'error', message: data.message }
        } as TracedMessage]
    }

    if (data.type === 'message' && typeof data.message === 'string') {
        return [{
            ...base,
            id: traceId,
            role: 'agent',
            content: [{ type: 'text', text: data.message, uuid: traceId, parentUUID: null }]
        } as TracedMessage]
    }

    if (data.type === 'reasoning' && typeof data.message === 'string') {
        return [{
            ...base,
            id: traceId,
            role: 'agent',
            content: [{ type: 'reasoning', text: data.message, uuid: traceId, streamId: traceId, parentUUID: null }]
        } as TracedMessage]
    }

    if (data.type === 'tool-call' && typeof data.callId === 'string') {
        const callId = prefixAgentTraceId(agentId, 'call', data.callId)
        return [{
            ...base,
            id: traceId,
            role: 'agent',
            content: [{
                type: 'tool-call',
                id: callId,
                name: asString(data.name) ?? 'unknown',
                input: data.input,
                description: null,
                uuid: traceId,
                parentUUID: null
            }]
        } as TracedMessage]
    }

    if (data.type === 'tool-call-result' && typeof data.callId === 'string') {
        const callId = prefixAgentTraceId(agentId, 'call', data.callId)
        return [{
            ...base,
            id: traceId,
            role: 'agent',
            content: [{
                type: 'tool-result',
                tool_use_id: callId,
                content: data.output,
                is_error: Boolean(data.is_error),
                uuid: traceId,
                parentUUID: null
            }]
        } as TracedMessage]
    }

    if (data.type === 'token_count') {
        return []
    }

    if (data.type === 'ready' || data.type === 'task_complete') {
        return [{
            ...base,
            id: traceId,
            role: 'event',
            content: { type: 'ready', agentId }
        } as TracedMessage]
    }

    return [{
        ...base,
        id: traceId,
        role: 'event',
        content: {
            type: 'message',
            message: asString(data.statusText) ?? asString(data.status) ?? data.type
        }
    } as TracedMessage]
}

export function reduceTimeline(
    messages: TracedMessage[],
    context: {
        permissionsById: Map<string, PermissionEntry>
        groups: Map<string, TracedMessage[]>
        consumedGroupIds: Set<string>
        titleChangesByToolUseId: Map<string, string>
        emittedTitleChangeToolUseIds: Set<string>
    }
): { blocks: ChatBlock[]; toolBlocksById: Map<string, ToolCallBlock>; hasReadyEvent: boolean } {
    const blocks: ChatBlock[] = []
    const toolBlocksById = new Map<string, ToolCallBlock>()
    const agentRunBlocksByCardId = new Map<string, ToolCallBlock>()
    const agentRunCardByAgentId = new Map<string, string>()
    const agentRunTimingByAgentId = new Map<string, AgentRunTiming>()
    const agentRunTraceMessagesByCardId = new Map<string, TracedMessage[]>()
    const pendingAgentRunCardByFingerprint = new Map<string, string>()
    const textBlocksByStreamId = new Map<string, AgentTextBlock>()
    const reasoningBlocksByStreamId = new Map<string, AgentReasoningBlock>()
    let hasReadyEvent = false

    const ensureAgentRunBlock = (
        cardId: string,
        seed: {
            createdAt: number
            invokedAt?: number | null
            model?: string | null
            localId: string | null
            meta?: unknown
            input?: unknown
        }
    ): ToolCallBlock => {
        const block = ensureToolBlock(blocks, toolBlocksById, cardId, {
            createdAt: seed.createdAt,
            invokedAt: seed.invokedAt,
            model: seed.model,
            localId: seed.localId,
            meta: seed.meta,
            name: 'CodexAgent',
            input: seed.input,
            description: null
        })
        agentRunBlocksByCardId.set(cardId, block)
        return block
    }

    const refreshAgentRunChildren = (cardId: string): void => {
        const block = agentRunBlocksByCardId.get(cardId)
        if (!block) return
        const traceMessages = agentRunTraceMessagesByCardId.get(cardId) ?? []
        if (traceMessages.length === 0) {
            block.children = []
            return
        }

        const child = reduceTimeline(traceMessages, {
            permissionsById: context.permissionsById,
            groups: new Map(),
            consumedGroupIds: new Set<string>(),
            titleChangesByToolUseId: collectTitleChanges(traceMessages),
            emittedTitleChangeToolUseIds: new Set<string>()
        })
        block.children = child.blocks
    }

    const patchAgentRunInput = (block: ToolCallBlock, patch: Record<string, unknown>): void => {
        const current = isObject(block.tool.input) ? block.tool.input : {}
        block.tool = {
            ...block.tool,
            input: {
                ...current,
                ...patch
            }
        }
    }

    const removeAgentRunBlock = (cardId: string): void => {
        const block = agentRunBlocksByCardId.get(cardId)
        if (!block) return
        const index = blocks.findIndex((candidate) => candidate === block)
        if (index !== -1) {
            blocks.splice(index, 1)
        }
        toolBlocksById.delete(cardId)
        agentRunBlocksByCardId.delete(cardId)
        agentRunTraceMessagesByCardId.delete(cardId)
        for (const [fingerprint, pendingCardId] of pendingAgentRunCardByFingerprint) {
            if (pendingCardId === cardId) {
                pendingAgentRunCardByFingerprint.delete(fingerprint)
            }
        }
    }

    const mergeAgentRunBlock = (fromCardId: string, toCardId: string, toBlock: ToolCallBlock): void => {
        if (fromCardId === toCardId) return

        const fromBlock = agentRunBlocksByCardId.get(fromCardId)
        if (!fromBlock || fromBlock === toBlock) return

        const fromInput = isObject(fromBlock.tool.input) ? fromBlock.tool.input : {}
        const toInput = isObject(toBlock.tool.input) ? toBlock.tool.input : {}
        if (Object.keys(fromInput).length > 0 || Object.keys(toInput).length > 0) {
            toBlock.tool.input = {
                ...fromInput,
                ...toInput
            }
        }

        toBlock.createdAt = Math.min(toBlock.createdAt, fromBlock.createdAt)
        toBlock.tool.createdAt = Math.min(toBlock.tool.createdAt, fromBlock.tool.createdAt)
        if (fromBlock.tool.startedAt !== null) {
            toBlock.tool.startedAt = toBlock.tool.startedAt === null
                ? fromBlock.tool.startedAt
                : Math.min(toBlock.tool.startedAt, fromBlock.tool.startedAt)
        }
        if (fromBlock.tool.completedAt !== null) {
            toBlock.tool.completedAt = toBlock.tool.completedAt === null
                ? fromBlock.tool.completedAt
                : Math.max(toBlock.tool.completedAt, fromBlock.tool.completedAt)
        }
        // Keep the exec-timestamp pair merged the same way as startedAt/
        // completedAt so a merged card never carries a stale exec pair (agent-run
        // cards currently never carry exec timestamps, but keep the invariant).
        if (fromBlock.tool.execStartedAt !== null) {
            toBlock.tool.execStartedAt = toBlock.tool.execStartedAt === null
                ? fromBlock.tool.execStartedAt
                : Math.min(toBlock.tool.execStartedAt, fromBlock.tool.execStartedAt)
        }
        if (fromBlock.tool.execCompletedAt !== null) {
            toBlock.tool.execCompletedAt = toBlock.tool.execCompletedAt === null
                ? fromBlock.tool.execCompletedAt
                : Math.max(toBlock.tool.execCompletedAt, fromBlock.tool.execCompletedAt)
        }
        toBlock.durationMs = toBlock.durationMs ?? fromBlock.durationMs
        toBlock.usage = toBlock.usage ?? fromBlock.usage
        toBlock.model = toBlock.model ?? fromBlock.model

        if (!isTerminalAgentRunState(toBlock.tool.state) && isTerminalAgentRunState(fromBlock.tool.state)) {
            toBlock.tool.state = fromBlock.tool.state
        }
        if (toBlock.tool.result === undefined && fromBlock.tool.result !== undefined) {
            toBlock.tool.result = fromBlock.tool.result
        }

        const fromTrace = agentRunTraceMessagesByCardId.get(fromCardId) ?? []
        const toTrace = agentRunTraceMessagesByCardId.get(toCardId) ?? []
        if (fromTrace.length > 0 || toTrace.length > 0) {
            const mergedTrace = [...toTrace, ...fromTrace]
                .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id))
            agentRunTraceMessagesByCardId.set(toCardId, mergedTrace)
            agentRunTraceMessagesByCardId.delete(fromCardId)
            refreshAgentRunChildren(toCardId)
        } else if (toBlock.children.length === 0 && fromBlock.children.length > 0) {
            toBlock.children = fromBlock.children
        }

        const index = blocks.findIndex((candidate) => candidate === fromBlock)
        if (index !== -1) {
            blocks.splice(index, 1)
        }
        toolBlocksById.delete(fromCardId)
        agentRunBlocksByCardId.delete(fromCardId)

        for (const [fingerprint, pendingCardId] of pendingAgentRunCardByFingerprint) {
            if (pendingCardId === fromCardId) {
                pendingAgentRunCardByFingerprint.set(fingerprint, toCardId)
            }
        }
        for (const [mappedAgentId, mappedCardId] of agentRunCardByAgentId) {
            if (mappedCardId === fromCardId) {
                agentRunCardByAgentId.set(mappedAgentId, toCardId)
            }
        }
    }

    // Pre-scan: collect UUIDs of system-injected user turns (sidechain
    // prompts, task notifications, system reminders).  These are used below
    // to identify sentinel auto-replies ("No response requested.") whose
    // parentUUID points to one of these injected messages.
    const injectedTurnUuids = new Set<string>()
    for (const msg of messages) {
        if (msg.role !== 'agent' || !msg.isSidechain) continue
        for (const c of msg.content) {
            if (c.type === 'sidechain') {
                injectedTurnUuids.add(c.uuid)
            }
        }
    }

    for (const msg of messages) {
        if (msg.role === 'event') {
            if (msg.content.type === 'ready') {
                hasReadyEvent = true
                continue
            }
            if (msg.content.type === 'token-count') {
                const tokenCount = msg.content as {
                    type: 'token-count'
                    provider?: 'codex'
                    turnId?: string
                    model?: string | null
                }
                if (
                    tokenCount.provider === 'codex'
                    && msg.usage
                    && msg.usage.scope_role !== 'child'
                ) {
                    const model = tokenCount.model ?? undefined
                    attachCodexRoundSummaryToLatestGroup(blocks, {
                        provider: 'codex',
                        turnId: tokenCount.turnId,
                        usage: msg.usage,
                        modelUsage: model
                            ? {
                                [model]: {
                                    inputTokens: msg.usage.input_tokens,
                                    outputTokens: msg.usage.output_tokens
                                }
                            }
                            : {},
                        numTurns: 1
                    })
                }
                continue
            }
            // abort-restore is a side-effect signal for the web composer,
            // not a visible chat event. Skip it in the timeline.
            if (msg.content.type === 'abort-restore') {
                continue
            }
            if (msg.content.type === 'turn-summary') {
                const { segments, ...summary } = msg.content.summary as RoundSummary
                type SummaryTargetBlock = Exclude<ChatBlock, UserTextBlock | AgentEventBlock>
                const isSummaryTarget = (block: ChatBlock): block is SummaryTargetBlock =>
                    block.kind !== 'user-text'
                    && block.kind !== 'agent-event'
                    && !(block.kind === 'cli-output' && block.source === 'user')
                let firstIndex = -1
                for (let index = blocks.length - 1; index >= 0; index -= 1) {
                    const block = blocks[index]
                    if (block.kind === 'user-text' || (block.kind === 'cli-output' && block.source === 'user')) break
                    // Ignore trailing notices, but never cross a rendered response
                    // boundary after locating the latest assistant group.
                    if (block.kind === 'agent-event') {
                        if (firstIndex !== -1) break
                        continue
                    }
                    if (!isSummaryTarget(block)) break
                    firstIndex = index
                }
                if (firstIndex !== -1) {
                    const summaryTarget = blocks[firstIndex]
                    if (isSummaryTarget(summaryTarget)) summaryTarget.roundSummary = summary
                }
                attachRoundSegments(blocks, firstIndex, summary, segments)
                continue
            }
            if (msg.content.type === 'turn-duration') {
                if (msg.content.provider === 'codex') {
                    // The pair rides conditionally: a later usage summary must
                    // not wipe a duration summary's generation fields.
                    const durationContent = msg.content as { generationMs?: unknown; generationOutputTokens?: unknown; segments?: RoundSegment[] }
                    const generationMs = typeof durationContent.generationMs === 'number' ? durationContent.generationMs : undefined
                    const generationOutputTokens = typeof durationContent.generationOutputTokens === 'number' ? durationContent.generationOutputTokens : undefined
                    const generation = generationMs !== undefined && generationOutputTokens !== undefined
                        ? { generationMs, generationOutputTokens } : {}
                    const summary: RoundSummary = {
                        provider: 'codex', turnId: msg.content.turnId as string, modelUsage: {}, numTurns: 1, durationMs: msg.content.durationMs as number,
                        ...generation
                    }
                    attachRoundSegments(blocks, attachCodexRoundSummaryToLatestGroup(blocks, summary), summary, durationContent.segments)
                    continue
                }
                const targetId = msg.content.targetMessageId
                const durationMs = msg.content.durationMs as number
                type DurationBearingBlock = AgentTextBlock | AgentReasoningBlock | CliOutputBlock | ToolCallBlock
                const isDurationTarget = (b: ChatBlock): b is DurationBearingBlock | CodexReviewBlock =>
                    b.kind === 'agent-text' || b.kind === 'agent-reasoning' || b.kind === 'codex-review' || b.kind === 'cli-output' || b.kind === 'tool-call'
                let foundIndex = -1

                if (targetId) {
                    foundIndex = blocks.findLastIndex(b => isDurationTarget(b) && (b.id === targetId || b.id.startsWith(`${targetId}:`)))
                    if (foundIndex === -1) {
                        foundIndex = blocks.findLastIndex(b => b.kind === 'tool-call' && b.tool.id === targetId)
                    }
                }

                if (foundIndex === -1) {
                    foundIndex = blocks.findLastIndex(isDurationTarget)
                }

                if (foundIndex !== -1) {
                    const b = blocks[foundIndex]
                    if (isDurationTarget(b)) {
                        b.durationMs = durationMs
                    }
                }
                continue
            }

            if (
                msg.content.type === 'agent-run-start'
                || msg.content.type === 'agent-run-update'
                || msg.content.type === 'agent-run-trace'
            ) {
                const event = msg.content as Record<string, unknown>
                const agentId = getEventString(event, 'agentId') ?? getEventString(event, 'agent_id')
                const fallbackCardId = agentId ? `codex-agent:${agentId}` : msg.id
                const rawCardId = getAgentRunCardId(event, fallbackCardId)
                const previousCardId = agentId ? agentRunCardByAgentId.get(agentId) ?? null : null
                const previousIsFallback = previousCardId !== null && isFallbackAgentRunCardId(previousCardId, agentId)
                const rawIsFallback = isFallbackAgentRunCardId(rawCardId, agentId)
                const cardId = agentId && previousCardId && !previousIsFallback && rawIsFallback
                    ? previousCardId
                    : rawCardId
                const mergeFromCardId = agentId
                    && previousCardId
                    && previousCardId !== cardId
                    && previousIsFallback
                    && !rawIsFallback
                    ? previousCardId
                    : null
                const fingerprint = getAgentRunFingerprint(event)

                if (
                    msg.content.type === 'agent-run-update'
                    && agentId
                    && !previousCardId
                    && rawIsFallback
                    && isAgentToolOnlyUpdate(event)
                ) {
                    continue
                }

                if (msg.content.type === 'agent-run-start' && !agentId && fingerprint) {
                    const previousCardId = pendingAgentRunCardByFingerprint.get(fingerprint)
                    const previousBlock = previousCardId ? agentRunBlocksByCardId.get(previousCardId) : null
                    if (previousCardId && previousCardId !== cardId && previousBlock && isOrphanAgentRunBlock(previousBlock)) {
                        removeAgentRunBlock(previousCardId)
                    }
                    pendingAgentRunCardByFingerprint.set(fingerprint, cardId)
                }

                const block = ensureAgentRunBlock(cardId, {
                    createdAt: msg.createdAt,
                    invokedAt: msg.invokedAt,
                    model: msg.model,
                    localId: msg.localId,
                    meta: msg.meta,
                    input: event.input
                })

                if (mergeFromCardId) {
                    mergeAgentRunBlock(mergeFromCardId, cardId, block)
                }
                if (agentId) {
                    agentRunCardByAgentId.set(agentId, cardId)
                }
                let timing = agentId ? agentRunTimingByAgentId.get(agentId) : undefined
                if (timing) applyAgentRunTiming(block, timing)

                if (msg.content.type === 'agent-run-start') {
                    const status = timing?.status ?? getEventString(event, 'status') ?? 'running'
                    const startedAt = getAgentRunStartedAt(event) ?? msg.createdAt
                    patchAgentRunInput(block, {
                        agentId,
                        agentStatus: status,
                        statusText: timing ? status : getEventString(event, 'statusText') ?? getEventString(event, 'status_text') ?? 'Starting',
                        ...getAgentRunDisplayPatch(event)
                    })
                    const nextState = mapAgentRunStatusToToolState(status)
                    block.tool = { ...block.tool, state: nextState }
                    if (nextState === 'running' && !timing) {
                        setEarliestStartedAt(block, startedAt)
                    }
                    continue
                }

                if (msg.content.type === 'agent-run-update') {
                    const agentTurnId = getEventString(event, 'agentTurnId')
                    let status = timing && !agentTurnId
                        ? timing.status : getEventString(event, 'status') ?? 'running'
                    let nextState = mapAgentRunStatusToToolState(status)
                    const startedAt = getAgentRunStartedAt(event)
                    if (
                        shouldIgnoreAgentRunNonTerminalUpdateAfterTerminal(block, nextState, event)
                        || shouldIgnoreAgentRunCloseCleanupAfterTerminal(block, status, event)
                    ) {
                        continue
                    }
                    if (agentId && agentTurnId) {
                        const previous = timing?.turnId === agentTurnId ? timing : undefined
                        const previousTerminal = previous && isTerminalAgentRunState(mapAgentRunStatusToToolState(previous.status))
                        const delayedStart = previousTerminal && isNonTerminalAgentRunState(nextState)
                        if (delayedStart) { status = previous.status; nextState = mapAgentRunStatusToToolState(status) }
                        const unknownStart = event.startedAt === null || event.started_at === null
                        const unknownFinish = !delayedStart && (event.completedAt === null || event.completed_at === null)
                        const completedAt = getAgentRunCompletedAt(event)
                        let recoveredStart = startedAt
                        if (recoveredStart === null) {
                            if (previous && (!unknownStart || previous.nativeStart)) recoveredStart = previous.startedAt
                            else if (!previous && !unknownStart && nextState === 'running') recoveredStart = msg.createdAt
                        }
                        let recoveredFinish = nextState === 'running' ? null : completedAt
                        if (nextState !== 'running' && recoveredFinish === null) {
                            if (!unknownFinish || previous?.nativeFinish) recoveredFinish = previous?.completedAt ?? null
                            if (recoveredFinish === null && !unknownFinish && !previousTerminal) recoveredFinish = msg.createdAt
                        }
                        timing = { turnId: agentTurnId, status, nativeStart: startedAt !== null || previous?.nativeStart === true,
                            nativeFinish: nextState !== 'running' && (completedAt !== null || previous?.nativeFinish === true),
                            startedAt: recoveredStart, completedAt: recoveredFinish }
                        agentRunTimingByAgentId.set(agentId, timing)
                        applyAgentRunTiming(block, timing)
                    }
                    patchAgentRunInput(block, {
                        agentId,
                        agentStatus: status,
                        statusText: timing ? status
                            : getEventString(event, 'statusText') ?? getEventString(event, 'status_text') ?? status,
                        ...getAgentRunDisplayPatch(event)
                    })
                    block.tool = { ...block.tool, state: nextState }
                    if (nextState === 'running' && !timing) {
                        setEarliestStartedAt(block, startedAt ?? msg.createdAt)
                    }
                    if (!timing && (nextState === 'completed' || nextState === 'error')) {
                        setEarliestStartedAt(block, startedAt)
                        // An explicit unknown finish (history replay) restores
                        // status without turning delivery time into runtime.
                        const fallback = event.completedAt === null || event.completed_at === null
                            ? block.tool.completedAt : msg.createdAt
                        block.tool = { ...block.tool, completedAt: getAgentRunCompletedAt(event) ?? fallback }
                    }
                    if ('result' in event) {
                        block.tool = { ...block.tool, result: event.result }
                    } else if ('error' in event) {
                        block.tool = { ...block.tool, result: event.error }
                    } else if ('spawnResult' in event) {
                        block.tool = { ...block.tool, result: event.spawnResult }
                    }
                    continue
                }

                if (msg.content.type === 'agent-run-trace') {
                    const traceAgentId = agentId
                    if (!traceAgentId) continue
                    const startedAt = getAgentRunStartedAt(event)
                    const traceCardId = agentRunCardByAgentId.get(traceAgentId) ?? cardId
                    const traceBlock = ensureAgentRunBlock(traceCardId, {
                        createdAt: msg.createdAt,
                        invokedAt: msg.invokedAt,
                        model: msg.model,
                        localId: msg.localId,
                        meta: msg.meta,
                        input: agentRunBlocksByCardId.has(traceCardId) ? undefined : { agentId: traceAgentId }
                    })
                    const tracePatch: Record<string, unknown> = {
                        agentId: traceAgentId,
                        agentStatus: traceBlock.tool.state,
                        ...getAgentRunDisplayPatch(event)
                    }
                    if (!isTerminalAgentRunState(traceBlock.tool.state)) {
                        tracePatch.statusText = getEventString(event, 'statusText') ?? getEventString(event, 'status_text') ?? 'Running'
                    }
                    patchAgentRunInput(traceBlock, {
                        ...tracePatch
                    })
                    const traceMessages = agentRunTraceMessagesByCardId.get(traceCardId) ?? []
                    traceMessages.push(...normalizeTraceMessage(traceAgentId, event.message, msg))
                    agentRunTraceMessagesByCardId.set(traceCardId, traceMessages)
                    refreshAgentRunChildren(traceCardId)
                    if (traceBlock.tool.state !== 'completed' && traceBlock.tool.state !== 'error') {
                        traceBlock.tool.state = 'running'
                        if (timing) applyAgentRunTiming(traceBlock, timing)
                        else setEarliestStartedAt(traceBlock, startedAt ?? msg.createdAt)
                    }
                    continue
                }
            }

            blocks.push({
                kind: 'agent-event',
                id: msg.id,
                createdAt: msg.createdAt,
                invokedAt: msg.invokedAt,
                model: msg.model,
                event: msg.content,
                meta: msg.meta
            })
            continue
        }

        const event = parseMessageAsEvent(msg)
        if (event) {
            blocks.push({
                kind: 'agent-event',
                id: msg.id,
                createdAt: msg.createdAt,
                invokedAt: msg.invokedAt,
                model: msg.model,
                event,
                meta: msg.meta
            })
            continue
        }

        if (msg.role === 'user') {
            if (isCliOutputText(msg.content.text, msg.meta)) {
                blocks.push(createCliOutputBlock({
                    id: msg.id,
                    localId: msg.localId,
                    createdAt: msg.createdAt,
                    invokedAt: msg.invokedAt,
                    text: msg.content.text,
                    source: 'user',
                    meta: msg.meta
                }))
                continue
            }
            blocks.push({
                kind: 'user-text',
                id: msg.id,
                localId: msg.localId,
                createdAt: msg.createdAt,
                invokedAt: msg.invokedAt,
                text: msg.content.text,
                attachments: msg.content.attachments,
                status: msg.status,
                originalText: msg.originalText,
                meta: msg.meta,
                steered: msg.steered
            })
            continue
        }

        if (msg.role === 'agent') {
            // When the message contains a Task/Agent tool_use, Claude often writes
            // the prompt as a text block before the tool_use block.  We only want to
            // suppress that exact prompt text — not every text block in the message.
            const taskToolCall = msg.content.find(
                (c) => c.type === 'tool-call' && isSubagentToolName(c.name)
            )
            const taskPromptText: string | null = (() => {
                if (!taskToolCall || taskToolCall.type !== 'tool-call') return null
                const input = taskToolCall.input
                if (typeof input === 'object' && input !== null && 'prompt' in input) {
                    const p = (input as { prompt: unknown }).prompt
                    if (typeof p === 'string') return p
                }
                return null
            })()

            for (let idx = 0; idx < msg.content.length; idx += 1) {
                const c = msg.content[idx]
                if (c.type === 'text') {
                    // Skip "No response requested." — Claude's sentinel auto-response
                    // to system-injected messages (task notifications, system reminders).
                    //
                    // Structural checks to avoid false positives:
                    //   1. msg.content.length === 1 — no tool calls or reasoning alongside
                    //   2. c.parentUUID points to a known injected turn UUID (collected
                    //      in pre-scan from sidechain content blocks)
                    //   3. Exact text match on the known sentinel phrase
                    if (
                        msg.content.length === 1 &&
                        c.parentUUID !== null &&
                        injectedTurnUuids.has(c.parentUUID)
                    ) {
                        const trimmedText = c.text.trim()
                        if (trimmedText === 'No response requested.' || trimmedText === 'No response requested') {
                            continue
                        }
                    }

                    // Skip text blocks that are just the Task tool prompt (already shown in tool card)
                    if (taskPromptText && c.text.trim() === taskPromptText.trim()) continue

                    if (isCliOutputText(c.text, msg.meta)) {
                        blocks.push(createCliOutputBlock({
                            id: `${msg.id}:${idx}`,
                            localId: msg.localId,
                            createdAt: msg.createdAt,
                            invokedAt: msg.invokedAt,
                            usage: msg.usage,
                            model: msg.model,
                            text: c.text,
                            source: 'assistant',
                            meta: msg.meta
                        }))
                        continue
                    }
                    const streamId = nonBlank(c.streamId)
                    if (streamId) {
                        const existing = textBlocksByStreamId.get(streamId)
                        if (existing) {
                            existing.sourceMessageIds ??= []
                            if (!existing.sourceMessageIds.includes(msg.id)) {
                                existing.sourceMessageIds.push(msg.id)
                            }
                            existing.text = c.text
                            existing.usage = msg.usage
                            existing.model = msg.model
                            existing.meta = msg.meta
                            existing.invokedAt = msg.invokedAt
                            continue
                        }
                    }

                    const block: AgentTextBlock = {
                        kind: 'agent-text',
                        // Stream-stable identity keeps the rendered component
                        // mounted while retaining every raw message ID for
                        // content-search navigation.
                        id: streamId ?? `${msg.id}:${idx}`,
                        sourceMessageIds: [msg.id],
                        localId: msg.localId,
                        createdAt: msg.createdAt,
                        invokedAt: msg.invokedAt,
                        usage: msg.usage,
                        model: msg.model,
                        text: c.text,
                        meta: msg.meta
                    }
                    blocks.push(block)
                    if (streamId) {
                        textBlocksByStreamId.set(streamId, block)
                    }
                    continue
                }

                if (c.type === 'generated-image') {
                    blocks.push({
                        kind: 'generated-image',
                        id: `${msg.id}:${idx}`,
                        localId: msg.localId,
                        createdAt: msg.createdAt,
                        invokedAt: msg.invokedAt,
                        imageId: c.imageId,
                        fileName: c.fileName,
                        mimeType: c.mimeType,
                        source: c.source,
                        meta: msg.meta
                    })
                    continue
                }

                if (c.type === 'display-links') {
                    blocks.push({
                        kind: 'display-links',
                        id: `${msg.id}:${idx}`,
                        localId: msg.localId,
                        createdAt: msg.createdAt,
                        invokedAt: msg.invokedAt,
                        urls: c.urls,
                        meta: msg.meta
                    })
                    continue
                }

                if (c.type === 'reasoning') {
                    const streamId = nonBlank(c.streamId)
                    if (streamId) {
                        const existing = reasoningBlocksByStreamId.get(streamId)
                        if (existing) {
                            existing.sourceMessageIds ??= []
                            if (!existing.sourceMessageIds.includes(msg.id)) {
                                existing.sourceMessageIds.push(msg.id)
                            }
                            existing.text = c.text
                            existing.usage = msg.usage
                            existing.model = msg.model
                            existing.meta = msg.meta
                            existing.invokedAt = msg.invokedAt
                            continue
                        }
                    }

                    // Claude Code stores thinking with an empty body when the
                    // content is not displayed. An empty block renders nothing
                    // but still splits adjacent tool calls out of their group.
                    if (c.text.trim().length === 0) continue

                    const block: AgentReasoningBlock = {
                        kind: 'agent-reasoning',
                        // Keep the reasoning panel mounted across snapshots,
                        // while preserving every source row for search jumps.
                        id: streamId ?? `${msg.id}:${idx}`,
                        sourceMessageIds: [msg.id],
                        localId: msg.localId,
                        createdAt: msg.createdAt,
                        invokedAt: msg.invokedAt,
                        usage: msg.usage,
                        model: msg.model,
                        text: c.text,
                        meta: msg.meta
                    }
                    blocks.push(block)
                    if (streamId) {
                        reasoningBlocksByStreamId.set(streamId, block)
                    }
                    continue
                }

                if (c.type === 'codex-review') {
                    blocks.push({
                        kind: 'codex-review',
                        id: `${msg.id}:${idx}`,
                        localId: msg.localId,
                        createdAt: msg.createdAt,
                        invokedAt: msg.invokedAt,
                        usage: msg.usage,
                        model: msg.model,
                        review: c.review,
                        meta: msg.meta
                    })
                    continue
                }

                if (c.type === 'summary') {
                    blocks.push({
                        kind: 'agent-event',
                        id: `${msg.id}:${idx}`,
                        createdAt: msg.createdAt,
                        invokedAt: msg.invokedAt,
                        model: msg.model,
                        event: { type: 'message', message: c.summary },
                        meta: msg.meta
                    })
                    continue
                }

                if (c.type === 'tool-call') {
                    if (isChangeTitleToolName(c.name)) {
                        const title = context.titleChangesByToolUseId.get(c.id) ?? extractTitleFromChangeTitleInput(c.input)
                        if (title && !context.emittedTitleChangeToolUseIds.has(c.id)) {
                            context.emittedTitleChangeToolUseIds.add(c.id)
                            blocks.push({
                                kind: 'agent-event',
                                id: `${msg.id}:${idx}`,
                                createdAt: msg.createdAt,
                                invokedAt: msg.invokedAt,
                                model: msg.model,
                                event: { type: 'title-changed', title },
                                meta: msg.meta
                            })
                        }
                        continue
                    }

                    const permissionEntry = context.permissionsById.get(c.id)
                    const permission = permissionEntry?.permission

                    const block = ensureToolBlock(blocks, toolBlocksById, c.id, {
                        createdAt: msg.createdAt,
                        invokedAt: msg.invokedAt,
                        usage: msg.usage,
                        model: msg.model,
                        localId: msg.localId,
                        meta: msg.meta,
                        name: c.name,
                        input: withRequestFreeTextFlags(c.input, permissionEntry?.input),
                        description: c.description,
                        nativeTitle: c.nativeTitle,
                        nativeKind: c.nativeKind,
                        progress: c.progress,
                        permission,
                        agentTimestamp: msg.agentTimestamp
                    })

                    if (isObject(msg.meta) && typeof msg.meta.codexTurnId === 'string') {
                        if (!isObject(block.meta) || block.meta.codexTurnId !== msg.meta.codexTurnId) block.roundSummary = undefined
                        block.meta = msg.meta
                    }

                    if (block.tool.state === 'pending') {
                        block.tool = { ...block.tool, state: 'running' }
                    }
                    // Backfill both the hub-clock start and the Claude exec start
                    // regardless of state (not just the pending→running
                    // transition), so a tool_result reduced before its tool_use
                    // still lowers startedAt to the (earlier) tool_use receive
                    // time. Otherwise both hub ends equal the result time and
                    // toolDurationMs reads 0.0s. setEarliest* take the min; a
                    // null exec timestamp is a no-op, leaving exec start unset so
                    // toolDurationMs falls back to hub times on both sides.
                    setEarliestStartedAt(block, msg.createdAt)
                    if (block.tool.startUnavailable) block.tool = { ...block.tool, startUnavailable: false }
                    setEarliestExecStartedAt(block, msg.agentTimestamp ?? null)

                    if (isSubagentToolName(c.name) && !context.consumedGroupIds.has(msg.id)) {
                        const sidechain = context.groups.get(msg.id) ?? null
                        if (sidechain && sidechain.length > 0) {
                            context.consumedGroupIds.add(msg.id)
                            const child = reduceTimeline(sidechain, context)
                            hasReadyEvent = hasReadyEvent || child.hasReadyEvent
                            block.children = child.blocks
                        }
                    }
                    continue
                }

                if (c.type === 'tool-result') {
                    const title = context.titleChangesByToolUseId.get(c.tool_use_id) ?? null
                    if (title) {
                        if (!context.emittedTitleChangeToolUseIds.has(c.tool_use_id)) {
                            context.emittedTitleChangeToolUseIds.add(c.tool_use_id)
                            blocks.push({
                                kind: 'agent-event',
                                id: `${msg.id}:${idx}`,
                                createdAt: msg.createdAt,
                                invokedAt: msg.invokedAt,
                                model: msg.model,
                                event: { type: 'title-changed', title },
                                meta: msg.meta
                            })
                        }
                        continue
                    }

                    const permissionEntry = context.permissionsById.get(c.tool_use_id)
                    const permissionFromResult = c.permissions ? ({
                        id: c.tool_use_id,
                        status: c.permissions.result === 'approved' ? 'approved' : 'denied',
                        date: c.permissions.date,
                        mode: c.permissions.mode,
                        allowedTools: c.permissions.allowedTools,
                        decision: c.permissions.decision
                    } satisfies ToolPermission) : undefined

                    const permission = (() => {
                        if (permissionFromResult && permissionEntry?.permission) {
                            return {
                                ...permissionEntry.permission,
                                ...permissionFromResult,
                                allowedTools: permissionFromResult.allowedTools ?? permissionEntry.permission.allowedTools,
                                decision: permissionFromResult.decision ?? permissionEntry.permission.decision
                            } satisfies ToolPermission
                        }
                        return permissionFromResult ?? permissionEntry?.permission
                    })()

                    const existing = toolBlocksById.get(c.tool_use_id)
                    const keepsCompletedResult = c.background?.moment === 'start'
                        && existing?.tool.background?.moment === 'complete'
                    const block = ensureToolBlock(blocks, toolBlocksById, c.tool_use_id, {
                        createdAt: msg.createdAt,
                        invokedAt: msg.invokedAt,
                        usage: msg.usage,
                        model: msg.model,
                        localId: msg.localId,
                        meta: msg.meta,
                        name: permissionEntry?.toolName ?? (c.commandExecution ? 'CodexBash' : 'Tool'),
                        input: existing?.tool.input ?? permissionEntry?.input ?? c.commandExecution?.input ?? null,
                        description: null,
                        permission,
                        background: c.background
                        // NOTE: no agentTimestamp seed here. execStartedAt must
                        // only ever originate from a tool_use entry; the tool_use
                        // path backfills it via setEarliestExecStartedAt. Seeding
                        // it from the result entry would, on a reorder with a
                        // timestamp-less tool_use, leave execStartedAt ===
                        // execCompletedAt (the result stamp) → a bogus 0 duration
                        // instead of the correct hub-time fallback.
                    })

                    block.tool = {
                        ...block.tool,
                        ...(c.commandExecution ? {
                            executionDurationMs: c.commandExecution.durationMs ?? block.tool.executionDurationMs,
                            ...(!existing ? { startedAt: null, startUnavailable: true } : {})
                        } : {}),
                        result: keepsCompletedResult ? existing?.tool.result : c.content,
                        completedAt: keepsCompletedResult ? existing?.tool.completedAt ?? msg.createdAt : msg.createdAt,
                        // Only a real Claude timestamp — never the hub receive
                        // time — so toolDurationMs never subtracts two clocks.
                        // Null here leaves the tool on the hub-time fallback.
                        execCompletedAt: keepsCompletedResult ? existing?.tool.execCompletedAt ?? null : msg.agentTimestamp ?? null,
                        state: keepsCompletedResult ? existing?.tool.state ?? 'completed' : (c.is_error ? 'error' : 'completed')
                    }
                    continue
                }

                if (c.type === 'sidechain') {
                    // Extract task-notification summaries as visible events
                    const trimmedPrompt = c.prompt.trimStart()
                    if (trimmedPrompt.startsWith('<task-notification>')) {
                        const summary = trimmedPrompt.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]?.trim()
                        if (summary) {
                            blocks.push({
                                kind: 'agent-event',
                                id: `${msg.id}:${idx}`,
                                createdAt: msg.createdAt,
                                invokedAt: msg.invokedAt,
                                model: msg.model,
                                event: { type: 'message', message: summary },
                                meta: msg.meta
                            })
                        }
                    }
                    // Skip rendering prompt text (already in parent Task tool card or not user-visible)
                    continue
                }
            }
        }
    }

    // Check final snapshots, not partial updates. Only Codex uses titles as status.
    const visible = blocks.filter(block => block.kind !== 'agent-reasoning'
        || !block.id.startsWith('codex:') || !isTitlesOnly(block.text))
    return { blocks: mergeCliOutputBlocks(visible), toolBlocksById, hasReadyEvent }
}
