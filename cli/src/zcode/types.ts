/**
 * ZCode Protocol type definitions.
 *
 * `zcode app-server` speaks a bidirectional JSON-RPC-like protocol over stdio:
 * newline-delimited JSON, one message per line, WITHOUT the `jsonrpc` field.
 *
 *   client → server request:  { id: number,  method, params }
 *   server → client request:  { id: string,  method, params }   (id like "server-1")
 *   response:                 { id, result } | { id, error: { code, message, data } }
 *   notification (event):     { method, params }                (no id)
 *
 * Verified against ZCode 0.18.4 (protocol version 1). See ZCODE_FLAVOR_PLAN.md
 * appendix A for the full method/event catalog and probe transcripts.
 */

import { z } from 'zod'
import type { PermissionModeOf, Flavors } from '@hapi/protocol/types'

// ============================================================================
// Flavor mode types (MessageQueue2 keying + permission mode)
// ============================================================================

export type PermissionMode = PermissionModeOf<typeof Flavors.zcode>

export interface ZcodeMode {
    permissionMode: PermissionMode
    model?: string
    effort?: string | null
}

// ============================================================================
// Framing
// ============================================================================

export interface ZCodeErrorBody {
    code: number
    message: string
    data?: unknown
}

/** A parsed stdout line: request, response, or notification. */
export type ZCodeMessage =
    | { id: number | string; method: string; params?: Record<string, unknown> }
    | { id: number | string; result?: unknown; error?: ZCodeErrorBody }
    | { method: string; params?: Record<string, unknown> }

// ============================================================================
// Permission (server → client request: interaction/requestPermission)
// ============================================================================

/**
 * One approval option. ZCode embeds the exact response body the client must
 * send back — `respondToPermission` looks the option up by optionId and echoes
 * `option.response` verbatim. Replying with `{ optionId }` instead fails with
 * "Permission request failed" (verified by probe).
 */
export const ZCodePermissionOptionSchema = z.object({
    kind: z.string(), // allow_once | allow_always | deny (hapi-compatible)
    name: z.string(),
    optionId: z.string(), // allow_once | allow_project | deny
    description: z.string().optional(),
    response: z.record(z.string(), z.unknown()),
})

export const ZCodePermissionRequestParamsSchema = z.object({
    requestId: z.string(),
    sessionId: z.string(),
    toolCallId: z.string(),
    toolName: z.string(),
    input: z.unknown(),
    reason: z.string().optional(),
    riskLevel: z.string().optional(), // low | medium | high
    turnId: z.string().optional(),
    options: z.array(ZCodePermissionOptionSchema),
    sensitive: z.boolean().optional(),
})

export type ZCodePermissionOption = z.infer<typeof ZCodePermissionOptionSchema>
export type ZCodePermissionRequestParams = z.infer<typeof ZCodePermissionRequestParamsSchema>

/** The `response` body echoed back to the server when approving/denying. */
export interface ZCodePermissionResponse {
    decision: 'allow' | 'deny'
    reason?: string
    permissionUpdates?: Array<{
        type: string
        behavior?: string
        rules?: Array<{ toolName: string; ruleContent?: string }>
    }>
}

// ============================================================================
// Runtime preferences (server → client request: session/requestRuntimePreferences)
// ============================================================================

/**
 * Response body for `session/requestRuntimePreferences`. Only
 * `nativeSearchEnhancementsEnabled` is required; the rest have server defaults.
 * Sent twice per session: scope "runtime-materialization" (at create) and
 * "user-execution" (at first prompt).
 */
export const ZCodeRuntimePreferencesSchema = z.object({
    nativeSearchEnhancementsEnabled: z.boolean(),
    toolSearchMode: z.string().optional(),
    totalTokensReminderEnabled: z.boolean().optional(),
    agentAlwaysBackgroundEnabled: z.boolean().optional(),
    memoryEnabled: z.boolean().optional(),
    replyLanguage: z.string().optional(),
})

export type ZCodeRuntimePreferences = z.infer<typeof ZCodeRuntimePreferencesSchema>

// ============================================================================
// Session events (notification: session/event)
// ============================================================================

/**
 * `session/event` payload. Two families:
 *  - discriminated by `kind`: reasoning_delta / text_delta / tool_* / result / ...
 *  - kindless: title, turn-start, turn-end (stopReason), turn-summary (response),
 *    context info, model-request telemetry.
 * The converter narrows on `kind` first, then on field presence.
 */
export interface ZCodeSessionEventPayload {
    kind?: string
    // deltas
    delta?: string
    done?: boolean
    assistantMessageId?: string
    // tool lifecycle
    toolCallId?: string
    toolName?: string
    input?: unknown
    result?: unknown
    startedAt?: number
    toolCallIds?: string[]
    successCount?: number
    errorCount?: number
    // turn-end / summary
    content?: string
    stopReason?: string
    response?: string
    tokenCount?: number
    usage?: ZCodeUsage
    // title
    title?: string
    previousTitle?: string
    source?: string
    // context info
    messageCount?: number
    providerId?: string
    modelId?: string
    toolCount?: number
    iteration?: number
    [key: string]: unknown
}

export interface ZCodeUsage {
    inputTokens?: number
    outputTokens?: number
    totalTokens?: number
    cacheReadTokens?: number
    cacheCreationTokens?: number
    reasoningTokens?: number
    [key: string]: unknown
}

export interface ZCodeSessionEvent {
    deliveryKind?: string
    eventId?: string
    seq?: number
    sessionId?: string
    payload: ZCodeSessionEventPayload
}

// ============================================================================
// state.updated (notification) — config snapshot
// ============================================================================

export interface ZCodeModelDescriptor {
    ref?: { providerId: string; modelId: string }
    label?: string
    providerLabel?: string
    contextWindow?: number
    maxOutputTokens?: number
    [key: string]: unknown
}

export interface ZCodeStatePatch {
    status?: 'running' | 'idle' | string
    mode?: { current?: string; [key: string]: unknown }
    model?: { available?: ZCodeModelDescriptor[]; current?: string; [key: string]: unknown }
    permission?: { [key: string]: unknown }
    thoughtLevel?: { [key: string]: unknown }
    [key: string]: unknown
}

// ============================================================================
// Result shapes (client → server request responses)
// ============================================================================

export interface ZCodeSessionInfo {
    sessionId: string
    createdAt?: number
    mode?: string
    status?: string
    title?: string
    titleSource?: string
    sessionKind?: string
    workspace?: { workspaceKey?: string; workspacePath?: string }
    [key: string]: unknown
}

export interface ZCodeCreateSessionResult {
    messages?: unknown[]
    projection?: {
        mode?: string
        status?: string
        contextWindow?: number
        [key: string]: unknown
    }
    protocol?: { name: string; version: number }
    runtime?: { eventSeq?: number; stateRevision?: number; [key: string]: unknown }
    session: ZCodeSessionInfo
    [key: string]: unknown
}

export interface ZCodeSendResult {
    accepted: boolean
    sessionId: string
    stateRevision?: number
}

export interface ZCodeSubscribeResult {
    eventSeq: number
    events: unknown[]
    sessionId: string
}

export interface ZCodeUsageResult {
    sessionId: string
    totalTokens?: number
    inputTokens?: number
    outputTokens?: number
    reasoningTokens?: number
    cacheCreationTokens?: number
    cacheReadTokens?: number
    modelRequestCount?: number
    modelErrorCount?: number
    [key: string]: unknown
}

// ============================================================================
// Lifecycle event (notification: session/lifecycle/changed)
// ============================================================================

export type ZCodeLifecycleState = 'starting' | 'ready' | 'stopping' | 'unloaded'

export interface ZCodeLifecycleEvent {
    sessionId: string
    state: ZCodeLifecycleState
    generation?: number
    revision?: number
    lastError?: { operation?: string; code?: string; message?: string } | null
}

// ============================================================================
// P6: steering / fork / compact / subagents
//
// Ground truth: `zcode.cjs` bundle forensics + live protocol probe (2026-12-11).
// The wire protocol (ZCode Protocol v1) has NO dedicated steer request — the
// runtime's `steerTurn` is host-IPC-only, and `session/send` mid-turn is
// rejected with -32010 ("A prompt is already running", probe-verified). The
// steer envelopes below are observability events: they fire when another
// surface (desktop/TUI) steers the shared session, or on compact/goal
// command paths.
// ============================================================================

/** `turn.steerQueued` envelope: a steer input was queued into the active turn. */
export interface ZCodeSteerQueuedPayload {
    pendingInputId?: string
    inputId?: string
    input?: string
    inputPreview?: string
    inputSize?: number
    commandKind?: string
    delivery?: 'queue' | 'guide'
    targetTurnId?: string
    queueLength?: number
    [key: string]: unknown
}

/** `turn.steerDrained` envelope: queued steer inputs were injected into the turn. */
export interface ZCodeSteerDrainedPayload {
    pendingInputIds?: string[]
    targetTurnId?: string
    injectedMessageIds?: string[]
    drainedInputs?: Array<{ pendingInputId?: string; messageId?: string; text?: string }>
    [key: string]: unknown
}

/**
 * `session/fork` target selector (discriminated union `aFr` in the bundle;
 * server defaults to `{kind:"latestCheckpoint"}`).
 */
export type ZCodeForkTarget =
    | { kind: 'turn'; turnIndex: number }
    | { kind: 'message'; messageId: string }
    | { kind: 'checkpoint'; checkpointId: string }
    | { kind: 'latestCheckpoint' }

/** `session/fork` result (probe-verified shape). */
export interface ZCodeForkResult {
    forkedSessionId: string
    parentSessionId?: string
    targetMessageId?: string
    targetCheckpointId?: string
    response?: string
    snapshot?: unknown
    [key: string]: unknown
}

/** `session/compact` result (probe-verified shape). */
export interface ZCodeCompactResult {
    response?: string
    snapshot?: unknown
    compact?: { state?: 'accepted' | 'already_running'; inputId?: string; operationId?: string }
    [key: string]: unknown
}

/** `session/subagents` result: live + ended subagent state for a session. */
export interface ZCodeSubagentsResult {
    childSessionIds?: string[]
    running?: unknown[]
    ended?: { total?: number; items?: unknown[] }
    revision?: number
    [key: string]: unknown
}

// ============================================================================
// G1: session/goal (probe-verified 2026-12-11)
//
// `session/goal {sessionId, action: show|set|replace|pause|resume|clear,
// objective?}` → `{response, snapshot, startedTurn?}`. The structured goal
// lives at `snapshot.projection.target` (mirrored at `snapshot.session.target`);
// `set` starts a control turn (goal verification, executionKind controlOnly)
// during which further goal calls are rejected -32010.
// ============================================================================

export interface ZCodeGoalTarget {
    targetId?: string
    objective?: string
    sessionId?: string
    status?: string
    summaryTitle?: string
    tokenBudget?: number | null
    tokensUsed?: number
    timeUsedSeconds?: number
    createdAt?: number
    updatedAt?: number
    [key: string]: unknown
}

export interface ZCodeGoalResult {
    response?: string
    startedTurn?: boolean
    snapshot?: {
        projection?: { target?: ZCodeGoalTarget | null; [key: string]: unknown }
        session?: { target?: ZCodeGoalTarget | null; [key: string]: unknown }
        [key: string]: unknown
    }
    [key: string]: unknown
}

/** getGoal view: target + busy flag (show is -32010-guarded mid-turn). */
export interface ZCodeGoalView {
    target: ZCodeGoalTarget | null
    response?: string
    busy: boolean
}

// ============================================================================
// P6: message records (session/messages) + boundary mapping
//
// Probe-verified: a message record's `info` carries messageId/role/semantics
// but NOT the send-time inputId — hub localId → ZCode messageId mapping is
// built client-side: each send notes its batch localIds, and after the turn
// the newest unindexed `real_user` prompt is mapped to them.
// ============================================================================

export interface ZCodeMessageInfo {
    messageId?: string
    role?: string
    semantics?: { origin?: string; kind?: string; uiVisibility?: string; [key: string]: unknown }
    synthetic?: boolean
    /** `model-only` marks runtime injections (todo/system reminders) — probe. */
    visibility?: string
    /** Epoch-ms creation time — replayed rows ride it as the hub `createdAt`. */
    time?: { created?: number; [key: string]: unknown }
    [key: string]: unknown
}

/** One message record as returned by `session/messages` / `session/resume`. */
export interface ZCodeMessageRecord {
    info?: ZCodeMessageInfo
    /** Content parts: step-start | reasoning | text | tool | step-finish | timeline | compaction (probe census). */
    parts?: Array<{ type?: string; text?: string; [key: string]: unknown }>
    [key: string]: unknown
}

export interface ZCodeMessagesResult {
    messages?: ZCodeMessageRecord[]
    [key: string]: unknown
}

/**
 * One user-visible message replayed into the hub transcript when a session
 * is resumed (title sync + recent-message backfill).
 */
export interface ZCodeBackfillMessage {
    messageId: string
    role: 'user' | 'assistant'
    text: string
}

// ============================================================================
// computer-use operation event (notification) — turn lifecycle
// ============================================================================

export interface ZCodeOperationEvent {
    eventId?: string
    sequenceNumber?: number
    sessionId?: string
    timestamp?: number
    kind: 'turn-started' | 'turn-completed' | 'tool-scheduled' | 'tool-started' | string
    turnId?: string
}