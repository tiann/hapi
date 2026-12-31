import { Buffer } from 'node:buffer';
import type { RoundSegment } from '@hapi/protocol/schemas';
import type { FetchLike } from './opencodeCompactBridge';

export type OpencodeRoundSnapshot = {
    messageIds: string[];
};

export type OpencodeRoundModelUsage = {
    inputTokens: number;
    outputTokens: number;
    cacheReadInputTokens: number;
    cacheCreationInputTokens: number;
};

export type OpencodeRoundSummary = {
    usage: OpencodeRoundModelUsage;
    modelUsage: Record<string, OpencodeRoundModelUsage>;
    totalCostUsd?: number;
    numTurns: number;
    durationMs: number;
    /** Assistant output + reasoning and provider-active time, excluding tools/compaction. */
    generationMs?: number;
    generationOutputTokens?: number;
    /** Set only for a round split by a steer. */
    segments?: RoundSegment[];
};

export type OpencodeRoundSummaryResult = {
    snapshot: OpencodeRoundSnapshot;
    summary: OpencodeRoundSummary | null;
};

type OpencodeMessage = {
    info?: {
        id?: unknown;
        role?: unknown;
        providerID?: unknown;
        modelID?: unknown;
        tokens?: unknown;
        cost?: unknown;
        time?: unknown;
        isCompaction?: boolean;
    };
    parts?: unknown;
};

type RoundFetchOptions = {
    baseUrl: string;
    sessionId: string;
    signal: AbortSignal;
    fetchImpl?: FetchLike;
    timeoutMs?: number;
    api?: { version: 'v2'; password: string };
};

const ROUND_FETCH_TIMEOUT_MS = 1_000;
const ROUND_MESSAGE_LIMIT = 512;
// OpenCode v2's SessionMessagesQuery allows at most 200 messages per page.
const V2_MESSAGE_PAGE_LIMIT = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeV2Messages(payload: unknown): OpencodeMessage[] | null {
    if (!isRecord(payload) || !Array.isArray(payload.data)) return null;
    const messages: OpencodeMessage[] = [];
    for (const entry of payload.data) {
        if (!isRecord(entry)) return null;
        const hasUsage = entry.type === 'assistant'
            || (entry.type === 'compaction' && (entry.tokens !== undefined || entry.cost !== undefined));
        if (hasUsage && entry.type === 'compaction' && entry.status !== 'completed' && entry.status !== 'failed') return null;
        const model = isRecord(entry.model) ? entry.model : null;
        messages.push({
            info: {
                id: entry.id,
                role: hasUsage ? 'assistant' : entry.type === 'user' ? 'user' : undefined,
                providerID: model?.providerID,
                modelID: model?.id,
                tokens: entry.tokens,
                cost: entry.cost,
                time: entry.time,
                isCompaction: entry.type === 'compaction'
            },
            parts: entry.type === 'user' ? [{ type: 'text', text: entry.text }] : undefined
        });
    }
    return messages;
}

function safeInteger(value: unknown): number | null {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function finiteNonNegative(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function messageId(message: unknown): string | null {
    if (!isRecord(message) || !isRecord(message.info)) return null;
    return typeof message.info.id === 'string' && message.info.id.length > 0 ? message.info.id : null;
}

function messageText(message: OpencodeMessage): string | null {
    if (!Array.isArray(message.parts)) return null;
    const text = message.parts
        .filter(isRecord)
        .filter((part) => part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('');
    return text || null;
}

async function fetchMessages(options: RoundFetchOptions): Promise<OpencodeMessage[] | null> {
    const fetchFn = options.fetchImpl ?? fetch;
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (options.signal.aborted) return null;
    options.signal.addEventListener('abort', abort, { once: true });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<null>((resolve) => {
        timeout = setTimeout(() => {
            controller.abort();
            resolve(null);
        }, options.timeoutMs ?? ROUND_FETCH_TIMEOUT_MS);
    });
    try {
        const request = (async (): Promise<OpencodeMessage[] | null> => {
            const api = options.api;
            const response = await fetchFn(
                options.baseUrl + (api ? '/api/session/' : '/session/') + encodeURIComponent(options.sessionId)
                    + '/message?limit=' + (api ? V2_MESSAGE_PAGE_LIMIT : ROUND_MESSAGE_LIMIT),
                {
                    method: 'GET', signal: controller.signal,
                    ...(api ? { headers: { authorization: 'Basic ' + Buffer.from(`opencode:${api.password}`).toString('base64') } } : {})
                }
            );
            if (!response.ok) return null;
            const parsed: unknown = await response.json();
            if (api) return normalizeV2Messages(parsed);
            return Array.isArray(parsed) ? parsed as OpencodeMessage[] : null;
        })();
        return await Promise.race([request, timedOut]);
    } catch {
        return null;
    } finally {
        if (timeout) clearTimeout(timeout);
        options.signal.removeEventListener('abort', abort);
    }
}

/** Captures the persisted-message identity boundary immediately before a prompt. */
export async function captureOpencodeRoundSnapshot(options: RoundFetchOptions): Promise<OpencodeRoundSnapshot | null> {
    const messages = await fetchMessages(options);
    if (!messages) return null;
    const messageIds: string[] = [];
    const seen = new Set<string>();
    for (const message of messages) {
        const id = messageId(message);
        if (!id || seen.has(id)) return null;
        seen.add(id);
        messageIds.push(id);
    }
    return { messageIds };
}

function parseAssistantUsage(message: OpencodeMessage, allowMissingCost: boolean): { key: string; usage: OpencodeRoundModelUsage; cost: number | undefined } | null {
    if (message.info?.role !== 'assistant') return null;
    const providerID = message.info.providerID;
    const modelID = message.info.modelID;
    const tokens = message.info.tokens;
    if (typeof providerID !== 'string' || providerID.length === 0 || typeof modelID !== 'string' || modelID.length === 0 || !isRecord(tokens)) return null;

    const cache = tokens.cache;
    if (!isRecord(cache)) return null;
    const inputTokens = safeInteger(tokens.input);
    const outputTokens = safeInteger(tokens.output);
    const reasoningTokens = safeInteger(tokens.reasoning);
    const cacheReadInputTokens = safeInteger(cache.read);
    const cacheCreationInputTokens = safeInteger(cache.write);
    const cost = allowMissingCost && message.info.cost === undefined ? undefined : finiteNonNegative(message.info.cost);
    if (inputTokens === null || outputTokens === null || reasoningTokens === null || cacheReadInputTokens === null || cacheCreationInputTokens === null || cost === null) return null;

    const displayOutputTokens = outputTokens + reasoningTokens;
    if (!Number.isSafeInteger(displayOutputTokens)) return null;

    return {
        key: providerID + '/' + modelID,
        usage: {
            inputTokens,
            outputTokens: displayOutputTokens,
            cacheReadInputTokens,
            cacheCreationInputTokens
        },
        cost
    };
}

function addUsage(total: OpencodeRoundModelUsage, next: OpencodeRoundModelUsage): boolean {
    total.inputTokens += next.inputTokens;
    total.outputTokens += next.outputTokens;
    total.cacheReadInputTokens += next.cacheReadInputTokens;
    total.cacheCreationInputTokens += next.cacheCreationInputTokens;
    return Object.values(total).every(Number.isSafeInteger);
}

/**
 * Splits the round at the native rows of its steers. A step belongs to the
 * last message sent before it started. Null when the round was not steered or
 * a native timestamp is missing.
 */
function roundSegments(delta: OpencodeMessage[], promptText: string, steerLocalIds: ReadonlyMap<string, string>): RoundSegment[] | null {
    const time = (message: OpencodeMessage, key: 'created' | 'streamed' | 'completed'): number | null =>
        isRecord(message.info?.time) ? safeInteger(message.info.time[key]) : null;
    const openers: Array<{ at: number | null; steerLocalId: string | undefined }> = [];
    for (const message of delta) {
        if (message.info?.role !== 'user') continue;
        const steerLocalId = steerLocalIds.get(messageId(message) ?? '');
        if (steerLocalId === undefined && messageText(message) !== promptText) continue;
        openers.push({ at: time(message, 'created'), steerLocalId });
    }
    const starts = openers.flatMap(({ at, steerLocalId }) => at === null ? [] : [{ at, steerLocalId }]).sort((a, b) => a.at - b.at);
    if (starts.length < 2 || starts.length !== openers.length || starts[0]!.steerLocalId !== undefined) return null;
    const steps = delta.filter((message) => message.info?.role === 'assistant');
    const ends = steps.map((step) => time(step, 'completed'));
    if (ends.some((end) => end === null)) return null;
    const roundEnd = Math.max(...ends as number[]);

    const segments: RoundSegment[] = [];
    for (const [index, { at, steerLocalId }] of starts.entries()) {
        const end = starts[index + 1]?.at ?? roundEnd;
        if (end < at) return null;
        let inputTokens = 0;
        let outputTokens = 0;
        let generationMs = 0;
        let generationOutputTokens = 0;
        let measured = true;
        for (const step of steps) {
            const created = time(step, 'created');
            const parsed = parseAssistantUsage(step, true);
            if (created === null || !parsed) return null;
            if (created < at || (index + 1 < starts.length && created >= end)) continue;
            inputTokens += parsed.usage.inputTokens + parsed.usage.cacheReadInputTokens + parsed.usage.cacheCreationInputTokens;
            outputTokens += parsed.usage.outputTokens;
            if (step.info?.isCompaction) continue;
            const streamed = time(step, 'streamed');
            if (streamed === null || streamed <= created) measured = false;
            else generationMs += streamed - created;
            generationOutputTokens += parsed.usage.outputTokens;
        }
        segments.push({
            ...(steerLocalId !== undefined ? { steer_local_id: steerLocalId } : {}),
            duration_ms: end - at,
            ...(inputTokens + outputTokens > 0 ? { input_tokens: inputTokens, output_tokens: outputTokens } : {}),
            ...(measured && generationMs > 0 && generationOutputTokens > 0
                ? { generation_ms: generationMs, generation_output_tokens: generationOutputTokens } : {})
        });
    }
    return segments;
}

/**
 * Loads the post-prompt message list and aggregates every new assistant row.
 * The prompt text anchors the original user row; assistant parent IDs are
 * deliberately ignored because auto-compaction creates synthetic parents.
 */
export async function fetchOpencodeRoundSummary(options: RoundFetchOptions & {
    promptText: string;
    snapshot: OpencodeRoundSnapshot;
    durationMs: number;
    /** HAPI message per native user row steered into this round. */
    steerLocalIds?: ReadonlyMap<string, string>;
}): Promise<OpencodeRoundSummaryResult | null> {
    if (finiteNonNegative(options.durationMs) === null) return null;
    const messages = await fetchMessages(options);
    if (!messages) return null;

    const before = new Set(options.snapshot.messageIds);
    if (before.size !== options.snapshot.messageIds.length) return null;
    const seen = new Set<string>();
    const messageIds: string[] = [];
    const delta: OpencodeMessage[] = [];
    for (const message of messages) {
        const id = messageId(message);
        if (!id || seen.has(id)) return null;
        seen.add(id);
        messageIds.push(id);
        if (!before.has(id)) delta.push(message);
    }

    const hasOriginalPrompt = delta.some((message) => message.info?.role === 'user' && messageText(message) === options.promptText);
    if (!hasOriginalPrompt) return null;
    const snapshot = { messageIds };

    const usage: OpencodeRoundModelUsage = {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0
    };
    const modelUsage = new Map<string, OpencodeRoundModelUsage>();
    let totalCostUsd = 0;
    let hasCompleteCost = true;
    let numTurns = 0;
    let generationMs = 0;
    let generationOutputTokens = 0;
    let hasCompleteGeneration = options.api?.version === 'v2';
    for (const message of delta) {
        if (message.info?.role !== 'assistant') continue;
        const parsed = parseAssistantUsage(message, options.api?.version === 'v2');
        if (!parsed) return { snapshot, summary: null };
        let perModel = modelUsage.get(parsed.key);
        if (!perModel) {
            perModel = {
                inputTokens: 0,
                outputTokens: 0,
                cacheReadInputTokens: 0,
                cacheCreationInputTokens: 0
            };
            modelUsage.set(parsed.key, perModel);
        }
        if (!addUsage(perModel, parsed.usage) || !addUsage(usage, parsed.usage)) return { snapshot, summary: null };
        if (parsed.cost === undefined) hasCompleteCost = false;
        else totalCostUsd += parsed.cost;
        if (!message.info.isCompaction) {
            // Match OpenCode v2 turnTokensPerSecond: assistant steps only, with
            // the provider body boundary (before tool settlement) on every step.
            const time = message.info.time;
            const created = isRecord(time) ? safeInteger(time.created) : null;
            const streamed = isRecord(time) ? safeInteger(time.streamed) : null;
            if (created === null || streamed === null || streamed <= created) hasCompleteGeneration = false;
            else generationMs += streamed - created;
            generationOutputTokens += parsed.usage.outputTokens;
        }
        numTurns++;
    }
    if (numTurns === 0 || !Number.isSafeInteger(numTurns) || !Number.isFinite(totalCostUsd)) {
        return { snapshot, summary: null };
    }

    const segments = options.api?.version === 'v2' && options.steerLocalIds?.size
        ? roundSegments(delta, options.promptText, options.steerLocalIds) : null;

    return {
        snapshot,
        summary: {
            usage,
            modelUsage: Object.fromEntries(modelUsage),
            ...(hasCompleteCost && totalCostUsd > 0 ? { totalCostUsd } : {}),
            numTurns,
            durationMs: options.durationMs,
            ...(hasCompleteGeneration && Number.isSafeInteger(generationMs) && generationMs > 0
                && Number.isSafeInteger(generationOutputTokens) && generationOutputTokens > 0
                ? { generationMs, generationOutputTokens } : {}),
            ...(segments ? { segments } : {})
        }
    };
}
