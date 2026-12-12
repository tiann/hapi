import type { AgentState } from '@/types/api'
import type { ChatBlock, ChatToolCall, NormalizedMessage, ToolCallBlock, ToolPermission, UsageData } from '@/chat/types'
import { isObject } from '@hapi/protocol'

export type PermissionEntry = {
    toolName: string
    input: unknown
    permission: ToolPermission
}

export function bridgeDecisionEntry(id: string, output: unknown, current?: PermissionEntry): PermissionEntry | undefined {
    if (!id.startsWith('hapi-mcp-') || !isObject(output)) return
    const { tool, approval } = output
    if (typeof tool !== 'string' || !tool.startsWith('mcp__hapi__')) return
    if (approval !== 'approved' && approval !== 'approved_for_session' && approval !== 'denied' && approval !== 'abort') return
    if (current && (current.permission.id !== id || current.toolName !== tool)) return
    if (current && current.permission.status !== 'pending') return current
    return {
        toolName: tool,
        input: current?.input ?? null,
        permission: {
            ...current?.permission, id, decision: approval,
            status: approval === 'approved' || approval === 'approved_for_session' ? 'approved' : 'denied'
        }
    }
}

export function getPermissions(agentState: AgentState | null | undefined): Map<string, PermissionEntry> {
    const map = new Map<string, PermissionEntry>()

    const completed = agentState?.completedRequests ?? null
    if (completed) {
        for (const [id, entry] of Object.entries(completed)) {
            map.set(entry.toolCallId ?? id, {
                toolName: entry.tool,
                input: entry.arguments,
                permission: {
                    id,
                    status: entry.status,
                    reason: entry.reason ?? undefined,
                    mode: entry.mode ?? undefined,
                    decision: entry.decision ?? undefined,
                    allowedTools: entry.allowTools,
                    answers: entry.answers,
                    createdAt: entry.createdAt ?? null,
                    completedAt: entry.completedAt ?? null
                }
            })
        }
    }

    const requests = agentState?.requests ?? null
    if (requests) {
        for (const [id, request] of Object.entries(requests)) {
            if (completed?.[id]) continue
            map.set(request.toolCallId ?? id, {
                toolName: request.tool,
                input: request.arguments,
                permission: {
                    id,
                    status: 'pending',
                    createdAt: request.createdAt ?? null
                }
            })
        }
    }

    return map
}

export function ensureToolBlock(
    blocks: ChatBlock[],
    toolBlocksById: Map<string, ToolCallBlock>,
    id: string,
    seed: {
        createdAt: number
        invokedAt?: number | null
        durationMs?: number
        usage?: UsageData
        model?: string | null
        localId: string | null
        meta?: unknown
        name: string
        input: unknown
        description: string | null
        nativeTitle?: string | null
        nativeKind?: string | null
        progress?: unknown
        permission?: ToolPermission
        /** Claude entry execution-machine timestamp for the tool_use, if known (see `ChatToolCall.execStartedAt`). */
        agentTimestamp?: number | null
    }
): ToolCallBlock {
    const existing = toolBlocksById.get(id)
    if (existing) {
        const isPlaceholderToolName = (name: string): boolean => {
            const normalized = name.trim().toLowerCase()
            // 'generic' is agy's non-specific result wrapper (e.g. manage_subagents
            // surfaces its result as GENERIC); don't let it overwrite the specific
            // tool name the permission request already set when the two merge.
            return normalized === '' || normalized === 'tool' || normalized === 'unknown' || normalized === 'generic'
        }

        // Preserve earliest createdAt for stable ordering.
        if (seed.createdAt < existing.createdAt) {
            existing.createdAt = seed.createdAt
            existing.tool = { ...existing.tool, createdAt: seed.createdAt }
        }
        if (seed.permission) {
            const nextPermission = { ...existing.tool.permission, ...seed.permission }
            let nextState = existing.tool.state
            if (existing.tool.state === 'running' && seed.permission.status === 'pending') {
                nextState = 'pending'
            }
            existing.tool = { ...existing.tool, permission: nextPermission, state: nextState }
        }
        if (seed.name && (!isPlaceholderToolName(seed.name) || isPlaceholderToolName(existing.tool.name))) {
            existing.tool = { ...existing.tool, name: seed.name }
        }
        if (seed.input !== null && seed.input !== undefined) {
            existing.tool = { ...existing.tool, input: seed.input }
        }
        if (seed.description !== null) {
            existing.tool = { ...existing.tool, description: seed.description }
        }
        if (seed.nativeTitle != null) {
            existing.tool = { ...existing.tool, nativeTitle: seed.nativeTitle }
        }
        if (seed.nativeKind != null) {
            existing.tool = { ...existing.tool, nativeKind: seed.nativeKind }
        }
        if (seed.progress !== undefined && existing.tool.state === 'running') {
            existing.tool = { ...existing.tool, result: seed.progress }
        }
        // The first call (tool_use) records when the tool was invoked. The
        // second call (tool_result) carries the result message's invokedAt,
        // which is when the result was processed — not when the tool was
        // invoked. Preserve the original timestamp so the metadata footer
        // still answers "when was this tool invoked?" correctly.
        if (seed.invokedAt !== undefined && existing.invokedAt == null) {
            existing.invokedAt = seed.invokedAt
        }
        if (seed.durationMs !== undefined) {
            existing.durationMs = seed.durationMs
        }
        if (seed.usage !== undefined) {
            existing.usage = seed.usage
        }
        if (seed.model !== undefined) {
            existing.model = seed.model
        }
        return existing
    }

    const initialState: ChatToolCall['state'] = seed.permission?.status === 'pending'
        ? 'pending'
        : seed.permission?.status === 'denied' || seed.permission?.status === 'canceled'
            ? 'error'
            : 'running'

    const tool: ChatToolCall = {
        id,
        name: seed.name,
        state: initialState,
        input: seed.input,
        createdAt: seed.createdAt,
        startedAt: initialState === 'running' ? seed.createdAt : null,
        completedAt: null,
        // Exec start is only ever a real Claude entry timestamp (never the hub
        // receive time). Null keeps the tool on the hub-time fallback in
        // toolDurationMs; the tool_use path backfills the real value.
        execStartedAt: initialState === 'running' ? (seed.agentTimestamp ?? null) : null,
        execCompletedAt: null,
        description: seed.description,
        nativeTitle: seed.nativeTitle ?? null,
        nativeKind: seed.nativeKind ?? null,
        ...(seed.progress !== undefined ? { result: seed.progress } : {}),
        permission: seed.permission
    }

    const block: ToolCallBlock = {
        kind: 'tool-call',
        id,
        localId: seed.localId,
        createdAt: seed.createdAt,
        invokedAt: seed.invokedAt,
        durationMs: seed.durationMs,
        usage: seed.usage,
        model: seed.model,
        tool,
        children: [],
        meta: seed.meta
    }

    toolBlocksById.set(id, block)
    blocks.push(block)
    return block
}

export function isChangeTitleToolName(name: string): boolean {
    return name === 'mcp__hapi__change_title' || name === 'hapi__change_title'
}

export function extractTitleFromChangeTitleInput(input: unknown): string | null {
    if (!input || typeof input !== 'object') return null
    const title = (input as { title?: unknown }).title
    return typeof title === 'string' && title.trim().length > 0 ? title.trim() : null
}

export function collectTitleChanges(messages: NormalizedMessage[]): Map<string, string> {
    const map = new Map<string, string>()
    for (const msg of messages) {
        if (msg.role !== 'agent') continue
        for (const content of msg.content) {
            if (content.type !== 'tool-call') continue
            if (!isChangeTitleToolName(content.name)) continue
            const title = extractTitleFromChangeTitleInput(content.input)
            if (!title) continue
            map.set(content.id, title)
        }
    }
    return map
}
