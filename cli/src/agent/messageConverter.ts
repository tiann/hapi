import { randomUUID } from 'node:crypto';
import type { BackgroundWorkRef } from '@hapi/protocol/backgroundWork';
import { INCLUSIVE_INPUT_TOKEN_USAGE_MARKER, type InclusiveInputTokenUsageMarker } from '@hapi/protocol/usage';
import { redactDisplayLinksToolInput, shouldRedactDisplayLinksToolInput } from '@hapi/protocol';
import type { AgentMessage, PlanItem } from './types';
import type { InlineMediaSource } from '@/modules/common/inlineMediaSource';

export type CodexMessage =
    | { type: 'message'; message: string; id?: string; live?: boolean; streamSnapshot?: boolean }
    | { type: 'reasoning'; message: string; id: string; live?: boolean }
    | {
        type: 'token_count';
        model: string | null;
        usageSchema: InclusiveInputTokenUsageMarker['usageSchema'];
        inputTokenSemantics: InclusiveInputTokenUsageMarker['inputTokenSemantics'];
        info: {
            total: {
                inputTokens: number;
                outputTokens: number;
                totalTokens?: number;
                thoughtTokens?: number;
                cachedInputTokens?: number;
                cacheWriteInputTokens?: number;
            };
            contextTokens?: number;
            modelContextWindow?: number;
        };
    }
    | {
        type: 'tool-call';
        name: string;
        callId: string;
        input: unknown;
        status?: 'pending' | 'in_progress' | 'completed' | 'failed';
        nativeTitle?: string;
        nativeKind?: string;
        progress?: unknown;
    }
    | {
        type: 'tool-call-result';
        callId: string;
        output: unknown;
        is_error?: boolean;
        background?: BackgroundWorkRef;
    }
    | { type: 'plan'; entries: PlanItem[] }
    | { type: 'error'; message: string }
    | {
        type: 'round-summary';
        summary: {
            usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number };
            modelUsage: Record<string, { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number }>;
            total_cost_usd?: number;
            num_turns: number;
            duration_ms: number;
            generation_ms?: number;
            generation_output_tokens?: number;
        };
    }
    | {
        type: 'generated-image';
        imageId: string;
        fileName: string;
        mimeType: string;
        id: string;
        source?: InlineMediaSource;
    };

export function convertAgentMessage(message: AgentMessage, model?: string | null): CodexMessage | null {
    switch (message.type) {
        case 'text':
            return {
                type: 'message',
                message: message.text,
                ...(message.id !== undefined ? { id: message.id } : {}),
                ...(message.live === true ? { live: true } : {}),
                ...(message.streamSnapshot === true ? { streamSnapshot: true } : {})
            };
        case 'reasoning':
            // AgentMessage uses `text` (consistent with the `text` variant);
            // the wire-level CodexMessage uses `message` to match the
            // existing reasoning format emitted by the Codex path.
            //
            // `live` marks a throttled snapshot of a still-growing buffer, so
            // the hub can keep just the newest one per stream instead of
            // storing every intermediate. The settled message that closes a
            // stream carries no marker, which is what makes it the survivor.
            return {
                type: 'reasoning',
                message: message.text,
                id: message.id ?? randomUUID(),
                ...(message.live === true ? { live: true } : {})
            };
        case 'usage':
            return {
                type: 'token_count',
                model: typeof model === 'string' && model.trim() ? model.trim() : null,
                ...INCLUSIVE_INPUT_TOKEN_USAGE_MARKER,
                info: {
                    total: {
                        inputTokens: message.inputTokens
                            + (message.cacheReadTokens ?? 0)
                            + (message.cacheCreationTokens ?? 0),
                        outputTokens: message.outputTokens,
                        totalTokens: message.totalTokens,
                        thoughtTokens: message.thoughtTokens,
                        cachedInputTokens: message.cacheReadTokens,
                        ...(message.cacheCreationTokens !== undefined
                            ? { cacheWriteInputTokens: message.cacheCreationTokens }
                            : {})
                    },
                    contextTokens: message.contextTokens,
                    modelContextWindow: message.contextWindow
                }
            };
        case 'tool_call':
            return {
                type: 'tool-call',
                name: message.name,
                callId: message.id,
                input: shouldRedactDisplayLinksToolInput(message.name)
                    ? redactDisplayLinksToolInput(message.input)
                    : message.input,
                status: message.status,
                ...(message.title ? { nativeTitle: message.title } : {}),
                ...(message.kind ? { nativeKind: message.kind } : {}),
                ...(message.progress !== undefined ? { progress: message.progress } : {})
            };
        case 'tool_result':
            return {
                type: 'tool-call-result',
                callId: message.id,
                output: message.output,
                is_error: message.status === 'failed',
                ...(message.background !== undefined ? { background: message.background } : {})
            };
        case 'plan':
            return {
                type: 'plan',
                entries: message.items
            };
        case 'round_summary':
            return {
                type: 'round-summary',
                summary: {
                    usage: {
                        input_tokens: message.summary.usage.inputTokens,
                        output_tokens: message.summary.usage.outputTokens,
                        cache_read_input_tokens: message.summary.usage.cacheReadInputTokens,
                        cache_creation_input_tokens: message.summary.usage.cacheCreationInputTokens
                    },
                    modelUsage: message.summary.modelUsage,
                    ...(message.summary.totalCostUsd !== undefined ? { total_cost_usd: message.summary.totalCostUsd } : {}),
                    num_turns: message.summary.numTurns,
                    duration_ms: message.summary.durationMs,
                    ...(message.summary.generationMs !== undefined && message.summary.generationOutputTokens !== undefined
                        ? { generation_ms: message.summary.generationMs, generation_output_tokens: message.summary.generationOutputTokens } : {}),
                    ...(message.summary.segments ? { segments: message.summary.segments } : {})
                }
            };
        case 'generated_image':
            return {
                type: 'generated-image',
                imageId: message.imageId,
                fileName: message.fileName,
                mimeType: message.mimeType,
                id: randomUUID(),
                source: message.source,
            };
        case 'error':
            return { type: 'error', message: message.message };
        case 'turn_complete':
            return null;
        default: {
            // Unreachable while every AgentMessage variant is handled above —
            // the `never` binding is what enforces that at compile time. The
            // runtime return is deliberately `null` rather than the message
            // itself: callers forward a non-null result straight into the chat
            // stream, so echoing an unrecognized shape here would put a raw
            // object on screen instead of failing closed.
            const _exhaustive: never = message;
            void _exhaustive;
            return null;
        }
    }
}
