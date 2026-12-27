/**
 * Type definitions for Claude Code SDK integration
 * Provides type-safe interfaces for all SDK communication
 */

import type { Readable } from 'node:stream'
import type { PermissionModeOf, Flavors } from '@hapi/protocol/types'
import type { AddAllowRules } from '../utils/localPermissionProtocol'

/**
 * SDK message types
 */
export interface SDKMessage {
    type: string
    [key: string]: unknown
}

export interface SDKUserMessage extends SDKMessage {
    type: 'user'
    parent_tool_use_id?: string
    /**
     * Set by Claude Code on user-role messages it injects itself (skill bodies,
     * compact continuation summaries) rather than relaying from the human. The
     * on-disk transcript spells the same thing `isMeta`.
     */
    isSynthetic?: boolean
    isMeta?: boolean
    /** Stdin messages may set it; `--replay-user-messages` echoes it back. */
    uuid?: string
    /** Set on the `--replay-user-messages` echo of a stdin message. */
    isReplay?: boolean
    /** Structured result of the tool call; the transcript file calls it `toolUseResult`. */
    tool_use_result?: unknown
    message: {
        role: 'user'
        content: string | Array<{
            type: string
            text?: string
            tool_use_id?: string
            content?: unknown
            [key: string]: unknown
        }>
    }
}

export interface SDKAssistantMessage extends SDKMessage {
    type: 'assistant'
    parent_tool_use_id?: string
    message: {
        role: 'assistant'
        content: Array<{
            type: string
            text?: string
            id?: string
            name?: string
            input?: unknown
            [key: string]: unknown
        }>
    }
}

export interface SDKSystemMessage extends SDKMessage {
    type: 'system'
    subtype: string
    session_id?: string
    model?: string
    cwd?: string
    tools?: string[]
    skills?: string[]
    slash_commands?: string[]
    permissionMode?: string
    /**
     * Present on `subtype: 'status'` messages that report a /compact outcome.
     * Claude emits a `status: 'compacting'` message first, then a second one
     * carrying the result.
     */
    compact_result?: string
    compact_error?: string
}

export interface SDKResultMessage extends SDKMessage {
    type: 'result'
    subtype: 'success' | 'error_max_turns' | 'error_during_execution'
    result?: string
    num_turns: number
    usage?: {
        input_tokens: number
        output_tokens: number
        cache_read_input_tokens?: number
        cache_creation_input_tokens?: number
    }
    modelUsage?: Record<string, {
        inputTokens?: number
        outputTokens?: number
        cacheReadInputTokens?: number
        cacheCreationInputTokens?: number
        webSearchRequests?: number
        costUSD?: number
        contextWindow?: number
        maxOutputTokens?: number
    }>
    total_cost_usd: number
    duration_ms: number
    duration_api_ms: number
    is_error: boolean
    session_id: string
    /**
     * Set in-process by claudeRemote on the result of a manual /compact turn,
     * so the log converter can skip tok/s fields for it: a compaction call is
     * not an assistant round. Never present on the wire from Claude itself.
     */
    hapi_compact_turn?: boolean
    /**
     * Set in-process on a result forwarded for display whose cumulative
     * counters belong to another session than the active one, so the log
     * converter must not diff or rebase usage with it.
     */
    hapi_skip_usage?: boolean
    /**
     * Set in-process on a command result forwarded on its input echo after
     * usage counted it on arrival, so the log converter neither counts it
     * again nor writes a summary that would land on a reply shown meanwhile.
     */
    hapi_held_result?: boolean
}

export interface SDKControlResponse extends SDKMessage {
    type: 'control_response'
    response: {
        request_id: string
        subtype: 'success' | 'error'
        error?: string
    }
}

export interface SDKLog extends SDKMessage {
    type: 'log'
    log: {
        level: 'debug' | 'info' | 'warn' | 'error'
        message: string
    }
}

/**
 * Control request types
 */
export interface ControlRequest {
    subtype: string
}

export interface InterruptRequest extends ControlRequest {
    subtype: 'interrupt'
}

export interface SetPermissionModeRequest extends ControlRequest {
    subtype: 'set_permission_mode'
    mode: PermissionModeOf<typeof Flavors.claude>
}

export interface ApplyFlagSettingsRequest extends ControlRequest {
    subtype: 'apply_flag_settings'
    settings: Record<string, unknown>
}

export interface CanUseToolRequest extends ControlRequest {
    subtype: 'can_use_tool'
    tool_name: string
    input: unknown
    /** Id of the tool_use block this request is for. Absent on older Claude Code builds. */
    tool_use_id?: string
    /** Permission updates that Claude would offer in its own dialog. */
    permission_suggestions?: unknown
}

export interface CanUseToolControlRequest {
    type: 'control_request'
    request_id: string
    request: CanUseToolRequest
}

export interface CanUseToolControlResponse {
    type: 'control_response'
    response: {
        subtype: 'success' | 'error'
        request_id: string
        response?: PermissionResult
        error?: string
    }
}

export interface ControlCancelRequest {
    type: 'control_cancel_request'
    request_id: string
}

export interface SDKControlRequest {
    request_id: string
    type: 'control_request'
    request: ControlRequest
}

/**
 * Permission result type for tool calls
 */
export type PermissionResult = {
    behavior: 'allow'
    updatedInput: Record<string, unknown>
    updatedPermissions?: AddAllowRules[]
} | {
    behavior: 'deny'
    message: string
}

/**
 * Callback function for tool permission checks
 */
export interface CanCallToolCallback {
    (toolName: string, input: unknown, options: { signal: AbortSignal; toolUseId?: string; permissionSuggestions?: unknown }): Promise<PermissionResult>
}

/**
 * Query options
 */
export interface QueryOptions {
    abort?: AbortSignal
    additionalArgs?: string[]
    additionalDirectories?: string[]
    allowedTools?: string[]
    appendSystemPrompt?: string
    customSystemPrompt?: string
    cwd?: string
    disallowedTools?: string[]
    maxTurns?: number
    mcpServers?: Record<string, unknown>
    pathToClaudeCodeExecutable?: string
    permissionMode?: PermissionModeOf<typeof Flavors.claude>
    continue?: boolean
    resume?: string
    /**
     * When resuming, branch with `--fork-session` instead of taking over the
     * existing Claude session id.
     */
    forkSession?: boolean
    /**
     * Resume the session truncated to the entry with this uuid (everything
     * after it is discarded, no drops guard). Requires Claude Code v2.1.223+.
     */
    resumeSessionAt?: string
    model?: string
    effort?: string
    fallbackModel?: string
    settingsPath?: string
    strictMcpConfig?: boolean
    /**
     * Echo every stdin user message back (`isReplay: true`, same uuid) when
     * Claude starts processing it. Requires a streaming prompt.
     */
    replayUserMessages?: boolean
    canCallTool?: CanCallToolCallback
    promptFailureCleanupTimeoutMs?: number
}

/**
 * Query prompt types
 */
export type QueryPrompt = string | AsyncIterable<SDKMessage>

/**
 * Control response handlers
 */
export type ControlResponseHandler = (response: SDKControlResponse['response']) => void

/**
 * Error types
 */
export class AbortError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'AbortError'
    }
}
