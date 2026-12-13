import { logger } from '@/ui/logger'
import type { AgentMessage, PlanItem } from '@/agent/types'
import type { ZCodeSessionEventPayload, ZCodeUsage } from './types'

/**
 * stopReason values that end the whole turn rather than one model request.
 * ZCode emits a turn-end event per model request: "tool-calls" means the model
 * paused to run tools (turn continues); "stop" means the turn is finished.
 */
const NON_TERMINAL_STOP_REASONS = new Set(['tool-calls', 'tool_use', 'tool-calls-limit'])

function isTerminalStopReason(reason: string | undefined): boolean {
    return reason !== undefined && !NON_TERMINAL_STOP_REASONS.has(reason)
}

function convertUsage(usage: ZCodeUsage | undefined): AgentMessage | null {
    if (!usage) return null
    const inputTokens = usage.inputTokens ?? 0
    const outputTokens = usage.outputTokens ?? 0
    const totalTokens = usage.totalTokens ?? inputTokens + outputTokens
    if (totalTokens <= 0 && inputTokens <= 0 && outputTokens <= 0) return null
    const contextTokens = typeof usage.contextTokens === 'number' ? usage.contextTokens : undefined
    const contextWindow = typeof usage.contextWindow === 'number' ? usage.contextWindow : undefined
    return {
        type: 'usage',
        inputTokens,
        outputTokens,
        totalTokens,
        thoughtTokens: usage.reasoningTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheCreationTokens: usage.cacheCreationTokens,
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
    }
}

/**
 * ZCode's built-in TodoWrite tool carries `{todos:[{content,status,priority?,id?}]}`
 * in its input (bundle-verified). The hub derives session todos from `plan`
 * wire messages (the cursor-extension precedent: AgentMessage {type:'plan'} →
 * {type:'plan',entries} → extractTodosFromAcpMessage), so mirror every
 * TodoWrite call into a plan message alongside the tool_call itself.
 */
function extractTodoWritePlan(payload: ZCodeSessionEventPayload): AgentMessage | null {
    if (payload.toolName !== 'TodoWrite') return null
    const input = payload.input as { todos?: unknown } | null | undefined
    if (!input || typeof input !== 'object' || !Array.isArray(input.todos)) return null
    const items: PlanItem[] = []
    for (const raw of input.todos) {
        if (!raw || typeof raw !== 'object') continue
        const entry = raw as Record<string, unknown>
        const content = typeof entry.content === 'string' ? entry.content : null
        if (!content) continue
        const status = entry.status === 'in_progress' || entry.status === 'completed' || entry.status === 'cancelled'
            ? entry.status
            : 'pending'
        const priority = entry.priority === 'high' || entry.priority === 'low' ? entry.priority : 'medium'
        items.push({
            ...(typeof entry.id === 'string' ? { id: entry.id } : {}),
            content,
            priority,
            status,
        })
    }
    return { type: 'plan', items }
}

/**
 * Converts a validated `session/event` payload to HAPI chat messages.
 *
 * Payload families (see types.ts):
 *  - `kind`-discriminated: reasoning_delta / text_delta / tool_call / result / ...
 *  - kindless: turn-end (stopReason), turn-summary (response+tokenCount), title
 *
 * Tool-call lifecycle events `tool_input_start` / `tool_input_delta` /
 * `tool_input_end` / `scheduled` / `started` / `batch` / `tool_result` are
 * intentionally skipped: the `tool_call` event already carries the complete
 * input and `result` carries the output, which is all the hub renders.
 */
export function convertZCodeEvent(payload: ZCodeSessionEventPayload): AgentMessage[] {
    switch (payload.kind) {
        case 'reasoning_delta':
            return payload.delta
                ? [{ type: 'reasoning', text: payload.delta, live: payload.done !== true }]
                : []

        case 'text_delta':
            return payload.delta
                ? [{ type: 'text', text: payload.delta, live: payload.done !== true }]
                : []

        case 'tool_call': {
            if (!payload.toolCallId || !payload.toolName) return []
            const call: AgentMessage = {
                type: 'tool_call',
                id: payload.toolCallId,
                name: payload.toolName,
                input: payload.input ?? {},
                status: 'in_progress',
            }
            // TodoWrite doubles as the session todo list: emit the plan mirror
            // right after the tool_call so the hub's todos patch picks it up.
            const plan = extractTodoWritePlan(payload)
            return plan ? [call, plan] : [call]
        }

        case 'result': {
            if (!payload.toolCallId) return []
            const raw = payload.result as { success?: boolean; content?: unknown } | undefined
            const output = raw && typeof raw === 'object' && 'content' in raw ? raw.content : payload.result
            return [{
                type: 'tool_result',
                id: payload.toolCallId,
                output,
                status: raw?.success === false ? 'failed' : 'completed',
            }]
        }

        // Skipped: input streaming, scheduling, batch summaries, tool_result anchor.
        case 'tool_input_start':
        case 'tool_input_delta':
        case 'tool_input_end':
        case 'scheduled':
        case 'started':
        case 'batch':
        case 'tool_result':
            return []

        default:
            return convertKindlessEvent(payload)
    }
}

/** Kindless payloads: turn-end (stopReason), turn-summary (response+tokenCount), title. */
function convertKindlessEvent(payload: ZCodeSessionEventPayload): AgentMessage[] {
    // Turn-end: one per model request. Emit turn_complete only on the terminal one.
    if (payload.stopReason !== undefined) {
        const messages: AgentMessage[] = []
        if (isTerminalStopReason(payload.stopReason)) {
            messages.push({ type: 'turn_complete', stopReason: payload.stopReason })
        }
        return messages
    }

    // Turn-summary: the aggregate across all model requests in the turn.
    if (payload.response !== undefined && payload.tokenCount !== undefined) {
        const usage = convertUsage(payload.usage)
        return usage ? [usage] : []
    }

    // Title events are handled by the title sync, not the message stream.
    if (payload.title !== undefined && payload.previousTitle !== undefined) {
        return []
    }

    logger.debug(`[zcode] Unhandled session/event payload keys: ${Object.keys(payload).join(',')}`)
    return []
}