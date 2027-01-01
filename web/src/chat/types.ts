import type { AttachmentMetadata, MessageStatus } from '@/types/api'
import type { ThreadGoal } from '@/types/api'
import type { BackgroundWorkRef } from '@hapi/protocol/backgroundWork'
import type { RoundSegment } from '@hapi/protocol/schemas'
import type { InlineMediaSource } from '@/chat/inlineMediaSource'

export type UsageData = {
    input_tokens: number
    output_tokens: number
    cache_creation_input_tokens?: number
    cache_read_input_tokens?: number
    context_tokens?: number
    context_window?: number
    thread_id?: string
    scope_role?: string
    service_tier?: string
}

export type RoundModelUsage = {
    inputTokens?: number
    outputTokens?: number
    cacheReadInputTokens?: number
    cacheCreationInputTokens?: number
}

export type AgyUsage = Partial<Record<
    'input_tokens' | 'output_tokens' | 'thinking_tokens' | 'cache_read_tokens' | 'total_tokens', number
>>

export type RoundSummary = {
    provider?: 'codex' | 'agy'
    agyUsage?: AgyUsage
    turnId?: string
    usage?: UsageData
    modelUsage: Record<string, RoundModelUsage>
    totalCostUsd?: number
    numTurns?: number
    durationMs?: number
    generationMs?: number
    generationOutputTokens?: number
    /** Every segment of a turn split by a steer, as reported at its end. */
    segments?: RoundSegment[]
    /** The segment this response group shows; the other totals are the turn's. */
    segment?: RoundSegment & { last: boolean }
}

export type AgentEvent =
    | { type: 'switch'; mode: 'local' | 'remote' }
    | { type: 'message'; message: string; /** Pi extension custom message label */ customType?: string }
    | { type: 'error'; message: string }
    | { type: 'title-changed'; title: string }
    | { type: 'limit-reached'; endsAt: number; limitType: string }
    | { type: 'limit-warning'; /** 0–1 ratio (e.g. 0.9 = 90%), integer-precision via CLI pipe format */ utilization: number; endsAt: number; limitType: string }
    | { type: 'ready' }
    | { type: 'api-error'; retryAttempt: number; maxRetries: number; error: unknown }
    | { type: 'turn-duration'; durationMs: number; targetMessageId?: string; provider?: 'codex'; turnId?: string; generationMs?: number; generationOutputTokens?: number; segments?: RoundSegment[] }
    | { type: 'turn-summary'; summary: RoundSummary }
    | { type: 'token-count'; info: unknown; provider?: 'codex'; turnId?: string; model?: string | null }
    | { type: 'microcompact'; trigger: string; preTokens: number; tokensSaved: number }
    | { type: 'compact'; trigger: string; preTokens: number }
    // Structured compaction outcome with optional native identity and token facts.
    | { type: 'compact-summary'; summary: string; compactionId?: string; tokensBefore?: number; tokensAfter?: number; estimatedTokensAfter?: number }
    // Claude Code's automatic away-summary recap (TUI window blur 5min+, then focus).
    | { type: 'recap'; text: string }
    | { type: 'thread-goal-updated'; goal: ThreadGoal; threadId?: string; turnId?: string }
    | { type: 'thread-goal-cleared'; threadId?: string }
    | { type: 'abort-restore'; text: string }
    | ({ type: string } & Record<string, unknown>)

export type ToolResultPermission = {
    date: number
    result: 'approved' | 'denied'
    mode?: string
    allowedTools?: string[]
    decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
}

export type ToolUse = {
    type: 'tool-call'
    id: string
    name: string
    input: unknown
    description: string | null
    nativeTitle?: string | null
    nativeKind?: string | null
    progress?: unknown
    uuid: string
    parentUUID: string | null
}

export type ToolResult = {
    type: 'tool-result'
    tool_use_id: string
    content: unknown
    is_error: boolean
    commandExecution?: { input: Record<string, unknown>; durationMs?: number }
    uuid: string
    parentUUID: string | null
    permissions?: ToolResultPermission
    background?: BackgroundWorkRef
}

export type GeneratedImageContent = {
    type: 'generated-image'
    imageId: string
    fileName: string
    mimeType: string | null
    /** Set when the file is streamed from the session's machine instead of fetched by `imageId`. */
    stream?: { path: string; version: string }
    uuid: string
    parentUUID: string | null
    source?: InlineMediaSource
}

export type DisplayLinkItem = {
    href: string
    title?: string
}

export type DisplayLinksContent = {
    type: 'display-links'
    urls: DisplayLinkItem[]
    uuid: string
    parentUUID: string | null
}

export type CodexReviewFinding = {
    title: string
    body: string
    priority: number | null
    confidenceScore: number | null
    filePath: string | null
    lineStart: number | null
    lineEnd: number | null
}

export type CodexReview = {
    findings: CodexReviewFinding[]
    overallCorrectness: string | null
    overallExplanation: string | null
    overallConfidenceScore: number | null
}

export type NormalizedAgentContent =
    | {
        type: 'text'
        text: string
        uuid: string
        streamId?: string
        parentUUID: string | null
    }
    | {
        type: 'reasoning'
        text: string
        uuid: string
        streamId?: string
        parentUUID: string | null
    }
    | ToolUse
    | ToolResult
    | GeneratedImageContent
    | DisplayLinksContent
    | {
        type: 'codex-review'
        review: CodexReview
        uuid: string
        parentUUID: string | null
    }
    | { type: 'summary'; summary: string }
    | { type: 'sidechain'; uuid: string; parentUUID: string | null; prompt: string }

export type NormalizedMessage = ({
    role: 'user'
    content: { type: 'text'; text: string; attachments?: AttachmentMetadata[] }
} | {
    role: 'agent'
    content: NormalizedAgentContent[]
} | {
    role: 'event'
    content: AgentEvent
}) & {
    id: string
    localId: string | null
    createdAt: number
    isSidechain: boolean
    // The tool_use id of the Agent/Task tool_use that spawned this sidechain
    // message (SDK's parent_tool_use_id, preserved end-to-end). The tracer
    // groups sidechain messages under their parent Agent card by this id
    // directly, falling back to prompt exact-match only for older stored
    // messages that predate this field.
    parentToolUseId?: string | null
    meta?: unknown
    usage?: UsageData
    status?: MessageStatus
    originalText?: string
    invokedAt?: number | null
    model?: string | null
    /**
     * Execution-machine wall clock (epoch ms) parsed from the Claude entry's
     * own `timestamp` field (see `parseAgentTimestampMs`), as opposed to
     * `createdAt` which is when the hub received the message. Null when the
     * source entry has no parseable timestamp (e.g. non-Claude agent
     * flavors) — consumers should fall back to `createdAt` in that case.
     */
    agentTimestamp?: number | null
    /** True when a user message was steered into an active turn (mid-turn). */
    steered?: boolean
}

export type ToolPermission = {
    id: string
    instanceId?: string
    status: 'pending' | 'approved' | 'denied' | 'canceled' | 'resolved'
    reason?: string
    mode?: string
    allowedTools?: string[]
    decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
    answerSubmitted?: boolean
    answers?: Record<string, string[]> | Record<string, { answers: string[] }>
    date?: number
    createdAt?: number | null
    completedAt?: number | null
}

export type ChatToolCall = {
    id: string
    name: string
    state: 'pending' | 'running' | 'completed' | 'error'
    input: unknown
    createdAt: number
    startedAt: number | null
    completedAt: number | null
    /** Native command duration, independent of message delivery timing. */
    executionDurationMs?: number
    /** A result-only command has no observed invocation timestamp. */
    startUnavailable?: boolean
    /**
     * Execution-machine timestamps (from `NormalizedMessage.agentTimestamp`)
     * for the tool_use/tool_result entries, when available. Kept separate
     * from `startedAt`/`completedAt` (rather than replacing them) because the
     * running-state live timer (`ElapsedView`) reads `startedAt` directly —
     * swapping that to the execution machine's clock would expose it to
     * viewer/execution-machine clock skew. `toolDurationMs` prefers these
     * fields for *completed* tool duration only; null when the source Claude
     * entry had no parseable timestamp (e.g. non-Claude agent flavors).
     */
    execStartedAt: number | null
    execCompletedAt: number | null
    description: string | null
    nativeTitle?: string | null
    nativeKind?: string | null
    result?: unknown
    permission?: ToolPermission
    background?: BackgroundWorkRef
}

export type UserTextBlock = {
    kind: 'user-text'
    id: string
    localId: string | null
    createdAt: number
    invokedAt?: number | null
    text: string
    attachments?: AttachmentMetadata[]
    status?: MessageStatus
    originalText?: string
    meta?: unknown
    /** True when this message was steered into an active turn (mid-turn). */
    steered?: boolean
}

export type AgentTextBlock = {
    kind: 'agent-text'
    id: string
    /** Raw HAPI message ids represented by a coalesced streaming block. */
    sourceMessageIds?: string[]
    localId: string | null
    createdAt: number
    invokedAt?: number | null
    durationMs?: number
    usage?: UsageData
    model?: string | null
    roundSummary?: RoundSummary
    text: string
    meta?: unknown
}

export type AgentReasoningBlock = {
    kind: 'agent-reasoning'
    id: string
    /** Raw HAPI message ids represented by a coalesced streaming block. */
    sourceMessageIds?: string[]
    localId: string | null
    createdAt: number
    invokedAt?: number | null
    durationMs?: number
    usage?: UsageData
    model?: string | null
    roundSummary?: RoundSummary
    text: string
    meta?: unknown
}

export type CodexReviewBlock = {
    kind: 'codex-review'
    id: string
    localId: string | null
    createdAt: number
    invokedAt?: number | null
    durationMs?: number
    usage?: UsageData
    model?: string | null
    roundSummary?: RoundSummary
    review: CodexReview
    meta?: unknown
}

export type CliOutputBlock = {
    kind: 'cli-output'
    id: string
    localId: string | null
    createdAt: number
    invokedAt?: number | null
    durationMs?: number
    usage?: UsageData
    model?: string | null
    roundSummary?: RoundSummary
    text: string
    source: 'user' | 'assistant'
    meta?: unknown
}

export type GeneratedImageBlock = {
    kind: 'generated-image'
    id: string
    localId: string | null
    createdAt: number
    invokedAt?: number | null
    imageId: string
    fileName: string
    mimeType: string | null
    stream?: GeneratedImageContent['stream']
    source?: InlineMediaSource
    roundSummary?: RoundSummary
    meta?: unknown
}

export type DisplayLinksBlock = {
    kind: 'display-links'
    id: string
    localId: string | null
    createdAt: number
    invokedAt?: number | null
    urls: DisplayLinkItem[]
    roundSummary?: RoundSummary
    meta?: unknown
}

export type AgentEventBlock = {
    kind: 'agent-event'
    id: string
    createdAt: number
    invokedAt?: number | null
    model?: string | null
    event: AgentEvent
    meta?: unknown
}

export type ToolCallBlock = {
    kind: 'tool-call'
    id: string
    localId: string | null
    createdAt: number
    invokedAt?: number | null
    durationMs?: number
    usage?: UsageData
    model?: string | null
    roundSummary?: RoundSummary
    tool: ChatToolCall
    children: ChatBlock[]
    meta?: unknown
}

export type ChatBlock = UserTextBlock | AgentTextBlock | AgentReasoningBlock | CodexReviewBlock | CliOutputBlock | ToolCallBlock | GeneratedImageBlock | DisplayLinksBlock | AgentEventBlock
