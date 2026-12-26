import type { RoundSegment } from '@hapi/protocol/schemas'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { generationTimeMs, type GenerationIdleWindow } from '@/agent/generationClock'
import type { SDKAssistantMessage, SDKMessage, SDKUserMessage } from '../sdk/types'

/** Only the current round is needed, so the end of a long transcript is enough. */
const TRANSCRIPT_TAIL_BYTES = 8 * 1024 * 1024

/**
 * Output tokens per API message id. Streamed assistant messages carry only the
 * count known when the message started; the transcript has the final one.
 */
export function readTranscriptOutputTokens(transcriptPath: string): Map<string, number> {
    const tokens = new Map<string, number>()
    let content: string
    try {
        const fd = openSync(transcriptPath, 'r')
        try {
            const size = fstatSync(fd).size
            const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES)
            const buffer = Buffer.alloc(size - start)
            content = buffer.toString('utf8', 0, readSync(fd, buffer, 0, buffer.length, start))
        } finally {
            closeSync(fd)
        }
    } catch {
        return tokens
    }
    for (const line of content.split('\n')) {
        if (!line.includes('"output_tokens"')) continue
        try {
            const row = JSON.parse(line) as { type?: unknown; message?: { id?: unknown; usage?: { output_tokens?: unknown } } }
            const id = row.message?.id
            const output = row.message?.usage?.output_tokens
            if (row.type === 'assistant' && typeof id === 'string' && typeof output === 'number' && Number.isSafeInteger(output)) {
                tokens.set(id, Math.max(output, tokens.get(id) ?? 0))
            }
        } catch {
            // A row cut by the tail boundary or still being written.
        }
    }
    return tokens
}

type OpenSegment = {
    steerLocalId: string | null
    startedAt: number | null
    /** Prompt tokens per API message id, cache included. */
    inputTokens: Map<string, number>
}

/**
 * Splits one Claude round at its steers. Claude reports totals only for the
 * whole round, so a segment's generation time is its wall time minus tool
 * runs, and its output tokens come from the transcript.
 */
export class ClaudeRoundSegments {
    private segments: OpenSegment[] = []
    private readonly toolWindows = new Map<string, GenerationIdleWindow>()

    observe(message: SDKMessage, at: number): void {
        if (message.parent_tool_use_id) return
        if (message.type === 'assistant') {
            const { id, usage, content } = (message as SDKAssistantMessage).message as {
                id?: string
                usage?: Record<string, unknown>
                content?: unknown
            }
            if (this.segments.length === 0) this.segments.push({ steerLocalId: null, startedAt: null, inputTokens: new Map() })
            if (id) {
                const count = (key: string) => typeof usage?.[key] === 'number' ? usage[key] as number : 0
                this.segments.at(-1)!.inputTokens.set(id,
                    count('input_tokens') + count('cache_creation_input_tokens') + count('cache_read_input_tokens'))
            }
            for (const block of Array.isArray(content) ? content : []) {
                if (block?.type === 'tool_use' && typeof block.id === 'string') this.toolWindows.set(block.id, { start: at, end: null })
            }
        } else if (message.type === 'user') {
            const content = (message as SDKUserMessage).message.content
            for (const block of Array.isArray(content) ? content : []) {
                const window = block.type === 'tool_result' && block.tool_use_id ? this.toolWindows.get(block.tool_use_id) : undefined
                if (window) window.end ??= at
            }
        } else if (message.type === 'tool_result') {
            // A result can also arrive as a top-level message of its own.
            const toolUseId = (message as { tool_use_id?: unknown }).tool_use_id
            const window = typeof toolUseId === 'string' ? this.toolWindows.get(toolUseId) : undefined
            if (window) window.end ??= at
        }
    }

    /** A steer picked up before any reply opens the round instead of splitting it. */
    noteSteer(localId: string, at: number): void {
        if (this.segments.length === 0) return
        this.segments.push({ steerLocalId: localId, startedAt: at, inputTokens: new Map() })
    }

    /** Forgets a round that will get no result. */
    reset(): void {
        this.segments = []
        this.toolWindows.clear()
    }

    /** Closes the round. Null when it was not steered. */
    settle(round: { endedAt: number; durationMs: number; outputTokens: number | null }, transcriptPath: string): RoundSegment[] | null {
        const segments = this.segments
        const windows = [...this.toolWindows.values()]
        this.reset()
        if (segments.length < 2) return null

        const outputTokens = round.outputTokens === null ? null
            : this.outputTokens(segments, round.outputTokens, readTranscriptOutputTokens(transcriptPath))
        const starts = segments.map((segment) => segment.startedAt ?? round.endedAt - round.durationMs)
        if (starts.some((start, index) => start > (starts[index + 1] ?? round.endedAt))) return null
        return segments.map(({ steerLocalId, inputTokens }, index) => {
            const start = starts[index]!
            const end = starts[index + 1] ?? round.endedAt
            const output = outputTokens?.[index] ?? 0
            const generationMs = generationTimeMs(start, end, windows)
            const input = [...inputTokens.values()].reduce((sum, value) => sum + value, 0)
            return {
                ...(steerLocalId !== null ? { steer_local_id: steerLocalId } : {}),
                duration_ms: end - start,
                ...(input > 0 ? { input_tokens: input } : {}),
                ...(output > 0 ? { output_tokens: output } : {}),
                ...(output > 0 && generationMs !== null && generationMs > 0
                    ? { generation_ms: generationMs, generation_output_tokens: output } : {})
            }
        })
    }

    /**
     * The newest message may not be in the transcript yet, so the last segment
     * is what the round total leaves. Null unless the counts add up.
     */
    private outputTokens(segments: OpenSegment[], total: number, byMessage: Map<string, number>): number[] | null {
        const sums: number[] = []
        for (const { inputTokens } of segments.slice(0, -1)) {
            let sum = 0
            for (const id of inputTokens.keys()) {
                const output = byMessage.get(id)
                if (output === undefined) return null
                sum += output
            }
            sums.push(sum)
        }
        const last = total - sums.reduce((sum, value) => sum + value, 0)
        const lastIds = [...segments.at(-1)!.inputTokens.keys()]
        if (last < 0) return null
        if (lastIds.every((id) => byMessage.has(id))
            && lastIds.reduce((sum, id) => sum + byMessage.get(id)!, 0) !== last) return null
        return [...sums, last]
    }
}
