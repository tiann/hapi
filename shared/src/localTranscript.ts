import { z } from 'zod'
import {
    CliImportedMessageMetaSchema,
    CodexImportedMessageSchema,
    CodexLocalSessionSummarySchema,
    CodexLocalSessionWithMessagesSchema,
    type AgyLocalSessionSummary,
    type AgyLocalSessionWithMessages,
    type ClaudeLocalSessionSummary,
    type ClaudeLocalSessionWithMessages,
    type OpencodeLocalSessionSummary,
    type OpencodeLocalSessionWithMessages,
    type PiLocalSessionSummary,
    type PiLocalSessionWithMessages
} from './apiTypes'

/**
 * Normalized local-session transcript contract (import registry).
 *
 * Sources (Codex, Pi, OpenCode, Claude, Cursor, Antigravity) only convert their
 * native history into this shape; the generic hub importer owns target lookup,
 * delta computation, persistence and lifecycle. CLI readers and the hub's
 * legacy runner fallbacks both produce these transcripts so both paths converge
 * on the same result. Cursor attaches an ACP store (often with an empty message
 * array here); scrollback comes from ACP resume after prepare/verify.
 */

export const LOCAL_SESSION_FLAVORS = ['codex', 'pi', 'opencode', 'claude', 'cursor', 'agy'] as const

export type LocalSessionFlavor = typeof LOCAL_SESSION_FLAVORS[number]

export const MAX_LOCAL_SESSION_IMPORTS = 200

/**
 * Default target and hard ceiling for encoded Socket.IO RPC acknowledgment frames
 * carrying local transcripts (must stay comfortably below Hub's 48 MiB socket cap).
 */
export const DEFAULT_LOCAL_TRANSCRIPT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024
export const HARD_LOCAL_TRANSCRIPT_MAX_RESPONSE_BYTES = 40 * 1024 * 1024

/** Per-string cap inside agent message content. Tool results above this are
 *  head+tail truncated at ingest — a single file read or build log can otherwise
 *  persist megabytes that no client ever renders in full. */
export const TRUNCATE_STRING_LIMIT = 64 * 1024
export const TRUNCATE_MARKER = '[hapi: truncated '
const TRUNCATE_HEAD = 48 * 1024
const TRUNCATE_TAIL = 12 * 1024

function truncateOversizedString(value: string): string {
    const removed = value.length - TRUNCATE_HEAD - TRUNCATE_TAIL
    return `${value.slice(0, TRUNCATE_HEAD)}\n…${TRUNCATE_MARKER}${removed} chars]…\n${value.slice(value.length - TRUNCATE_TAIL)}`
}

function truncateOversizedDeep(value: unknown): unknown {
    if (typeof value === 'string') {
        return value.length > TRUNCATE_STRING_LIMIT ? truncateOversizedString(value) : value
    }
    if (Array.isArray(value)) {
        let copy: unknown[] | null = null
        for (let i = 0; i < value.length; i++) {
            const item = truncateOversizedDeep(value[i])
            if (item !== value[i]) {
                copy ??= value.slice()
                copy[i] = item
            }
        }
        return copy ?? value
    }
    if (value !== null && typeof value === 'object') {
        const record = value as Record<string, unknown>
        let copy: Record<string, unknown> | null = null
        for (const key of Object.keys(record)) {
            const item = truncateOversizedDeep(record[key])
            if (item !== record[key]) {
                copy ??= { ...record }
                copy[key] = item
            }
        }
        return copy ?? value
    }
    return value
}

/** Truncate oversized strings inside agent-role message content.
 *
 *  Only role === 'agent' envelopes are touched: user messages are queued in the
 *  DB and later delivered to the CLI verbatim, so truncating them would corrupt
 *  real prompts, not just display history. Idempotent: re-applying to
 *  already-truncated content returns the same reference. */
export function truncateOversizedMessageContent(content: unknown): unknown {
    if (content === null || typeof content !== 'object') return content
    if ((content as Record<string, unknown>).role !== 'agent') return content
    return truncateOversizedDeep(content)
}

export const LocalImportedMessageContentSchema = z.union([
    CodexImportedMessageSchema,
    // Claude agent turns arrive as their own payload envelope; the web chat
    // normalizer renders the 'output' flavor like the live Claude replay does.
    z.object({
        role: z.literal('agent'),
        content: z.object({ type: z.literal('output'), data: z.unknown() }),
        meta: CliImportedMessageMetaSchema
    })
])

export type LocalImportedMessageContent = z.infer<typeof LocalImportedMessageContentSchema>

export const LocalTranscriptMessageSchema = z.object({
    /** Stable per-message id; doubles as the hub-side stored localId. */
    id: z.string().min(1),
    /** Absent -> the import stamps the import time (Codex records carry none). */
    createdAt: z.number().optional(),
    content: LocalImportedMessageContentSchema,
    /** Native position marker (Pi entry id, Claude uuid, Antigravity step anchor). */
    anchor: z.string().min(1).optional(),
    /** Native fork boundary recorded for user messages (Pi user entries). */
    historyPoint: z.string().min(1).optional()
})

export type LocalTranscriptMessage = z.infer<typeof LocalTranscriptMessageSchema>

export const LocalTranscriptSummarySchema = z.object({
    flavor: z.enum(LOCAL_SESSION_FLAVORS),
    id: z.string().min(1),
    title: z.string(),
    lastUserMessage: z.string().nullable().optional(),
    cwd: z.string().nullable().optional(),
    file: z.string().min(1),
    modifiedAt: z.number(),
    messageCount: z.number().int().nonnegative().optional(),
    /** Launch hints carried by the source (Pi model/thinkingLevel, OpenCode v2 model). */
    launch: z.object({
        model: z.string().nullable().optional(),
        effort: z.string().nullable().optional()
    }).optional(),
    /** Flavor-only display fields, flattened into list responses unchanged. */
    extra: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional()
})

export type LocalTranscriptSummary = z.infer<typeof LocalTranscriptSummarySchema>

export const LocalTranscriptSchema = LocalTranscriptSummarySchema.extend({
    messages: z.array(LocalTranscriptMessageSchema),
    /** Ordered native anchors of the active branch (Pi activeEntryIds). */
    anchorOrder: z.array(z.string().min(1)).optional(),
    /** Native fork cursor (Pi leafEntryId). */
    cursor: z.string().nullable().optional(),
    /** Next message index when returning byte-bounded pages of a single transcript. */
    nextMessageOffset: z.number().int().nonnegative().optional(),
    /** Total messages in the full snapshot when paging. */
    totalMessages: z.number().int().nonnegative().optional(),
    /** Content hash of the full snapshot so multi-page transfers detect concurrent rewrites. */
    transcriptRevision: z.string().min(1).optional()
})

export type LocalTranscript = z.infer<typeof LocalTranscriptSchema>

export const ListLocalSessionsRpcRequestSchema = z.object({
    flavor: z.enum(LOCAL_SESSION_FLAVORS),
    cwd: z.string().nullable().optional(),
    sessionIds: z.array(z.string().min(1)).max(MAX_LOCAL_SESSION_IMPORTS).optional(),
    messageOffset: z.number().int().nonnegative().optional(),
    maxResponseBytes: z.number().int().positive().max(HARD_LOCAL_TRANSCRIPT_MAX_RESPONSE_BYTES).optional()
})

export const ListLocalSessionsRpcResponseSchema = z.union([
    z.object({
        success: z.literal(true),
        sessions: z.array(z.union([LocalTranscriptSchema, LocalTranscriptSummarySchema]))
    }),
    z.object({ success: z.literal(false), error: z.string() })
])

export type ListLocalSessionsRpcRequest = z.infer<typeof ListLocalSessionsRpcRequestSchema>
export type ListLocalSessionsRpcResponse = z.infer<typeof ListLocalSessionsRpcResponseSchema>

/** Codex source shapes (apiTypes exports the schemas only). */
export type CodexLocalSessionSummary = z.infer<typeof CodexLocalSessionSummarySchema>
export type CodexLocalSessionWithMessages = z.infer<typeof CodexLocalSessionWithMessagesSchema>

// ---------------------------------------------------------------------------
// Pure mappers: source shapes -> normalized transcripts.
// ---------------------------------------------------------------------------

function transcriptSummaryBase(parts: {
    flavor: LocalSessionFlavor
    id: string
    title: string
    lastUserMessage?: string | null
    cwd?: string | null
    file: string
    modifiedAt: number
    messageCount?: number
    launch?: LocalTranscriptSummary['launch']
    extra?: LocalTranscriptSummary['extra']
}): LocalTranscriptSummary {
    return {
        flavor: parts.flavor,
        id: parts.id,
        title: parts.title,
        lastUserMessage: parts.lastUserMessage ?? null,
        cwd: parts.cwd ?? null,
        file: parts.file,
        modifiedAt: parts.modifiedAt,
        ...(parts.messageCount !== undefined ? { messageCount: parts.messageCount } : {}),
        ...(parts.launch ? { launch: parts.launch } : {}),
        ...(parts.extra ? { extra: parts.extra } : {})
    }
}

// -- Codex ------------------------------------------------------------------

export function codexToTranscriptSummary(session: CodexLocalSessionSummary): LocalTranscriptSummary {
    return transcriptSummaryBase({
        flavor: 'codex',
        id: session.id,
        title: session.title,
        lastUserMessage: session.lastUserMessage ?? null,
        cwd: session.cwd ?? null,
        file: session.file,
        modifiedAt: session.modifiedAt,
        extra: {
            originator: session.originator ?? null,
            cliVersion: session.cliVersion ?? null,
            source: session.source ?? null,
            threadSource: session.threadSource ?? null,
            forkedFromId: session.forkedFromId ?? null
        }
    })
}

export function codexToTranscript(session: CodexLocalSessionWithMessages): LocalTranscript {
    return {
        ...codexToTranscriptSummary(session),
        // No createdAt: Codex transcripts carry no per-record timestamps, so
        // the importer stamps the import time (existing hub behavior).
        messages: session.messages.map((content, index) => ({
            id: `codex-desktop:${session.id}:${index}`,
            content
        }))
    }
}

// -- Claude -------------------------------------------------------------------

export function claudeToTranscriptSummary(session: ClaudeLocalSessionSummary): LocalTranscriptSummary {
    return transcriptSummaryBase({
        flavor: 'claude',
        id: session.id,
        title: session.title,
        lastUserMessage: session.lastUserMessage ?? null,
        cwd: session.cwd ?? null,
        file: session.file,
        modifiedAt: session.modifiedAt,
        messageCount: session.messageCount
    })
}

/**
 * Claude transcript entries keep their native uuid as the local id suffix; the
 * session id is deliberately excluded so a resumed (rotated) session id still
 * lines up with the previously imported rows.
 */
export function claudeToTranscript(session: ClaudeLocalSessionWithMessages): LocalTranscript {
    return {
        ...claudeToTranscriptSummary(session),
        messages: session.messages.map((message) => ({
            id: `claude:${message.uuid}`,
            ...(message.createdAt !== undefined ? { createdAt: message.createdAt } : {}),
            content: message.content,
            anchor: message.uuid
        }))
    }
}

// -- Pi ---------------------------------------------------------------------

export function piToTranscriptSummary(session: PiLocalSessionSummary): LocalTranscriptSummary {
    return transcriptSummaryBase({
        flavor: 'pi',
        id: session.id,
        title: session.title,
        lastUserMessage: session.lastUserMessage ?? null,
        cwd: session.cwd ?? null,
        file: session.file,
        modifiedAt: session.modifiedAt,
        messageCount: session.messageCount,
        launch: { model: session.model ?? null, effort: session.thinkingLevel ?? null },
        extra: {
            model: session.model ?? null,
            thinkingLevel: session.thinkingLevel ?? null,
            leafEntryId: session.leafEntryId ?? null
        }
    })
}

export function piToTranscript(session: PiLocalSessionWithMessages): LocalTranscript {
    return {
        ...piToTranscriptSummary(session),
        messages: session.messages.map((message) => ({
            id: message.localId,
            createdAt: message.createdAt,
            content: message.content,
            anchor: message.entryId,
            ...(message.content.role === 'user' ? { historyPoint: message.entryId } : {})
        })),
        anchorOrder: [...session.activeEntryIds],
        cursor: session.leafEntryId ?? null
    }
}

// -- OpenCode ---------------------------------------------------------------

export function opencodeToTranscriptSummary(session: OpencodeLocalSessionSummary): LocalTranscriptSummary {
    return transcriptSummaryBase({
        flavor: 'opencode',
        id: session.id,
        title: session.title,
        lastUserMessage: session.lastUserMessage ?? null,
        cwd: session.cwd ?? null,
        file: session.file,
        modifiedAt: session.modifiedAt,
        // v2 sessions carry the model they ran with (D8); only a real value
        // becomes a launch hint so an absent column stays launchless.
        ...(session.model ? { launch: { model: session.model } } : {})
    })
}

export function opencodeToTranscript(session: OpencodeLocalSessionWithMessages): LocalTranscript {
    return {
        ...opencodeToTranscriptSummary(session),
        messages: session.messages.map((message) => ({
            id: message.localId,
            createdAt: message.createdAt,
            content: message.content
        }))
    }
}

// -- Antigravity ------------------------------------------------------------

/** Shown for a command agy moved to the background until its real result arrives. */
export const AGY_BACKGROUND_COMMAND_RESULT = {
    stdout: 'Running in the background. The result appears when agy reports it.'
} as const

export function agyToTranscriptSummary(session: AgyLocalSessionSummary): LocalTranscriptSummary {
    const extra: Record<string, string | number | boolean | null> = {}
    if (session.savedCwd !== undefined) extra.savedCwd = session.savedCwd ?? null
    if (session.acpResumeSupported !== undefined) extra.acpResumeSupported = session.acpResumeSupported
    return transcriptSummaryBase({
        flavor: 'agy',
        id: session.id,
        title: session.title,
        lastUserMessage: session.lastUserMessage ?? null,
        cwd: session.cwd ?? null,
        file: session.file,
        modifiedAt: session.modifiedAt,
        messageCount: session.messageCount,
        ...(Object.keys(extra).length > 0 ? { extra } : {})
    })
}

export function agyToTranscript(session: AgyLocalSessionWithMessages): LocalTranscript {
    const summary = agyToTranscriptSummary(session)
    const extra: Record<string, string | number | boolean | null> = {
        ...(summary.extra ?? {}),
        ...(session.importError ? { importError: session.importError } : {})
    }
    return {
        ...summary,
        ...(Object.keys(extra).length > 0 ? { extra } : {}),
        messages: session.messages.map((message) => ({
            id: message.localId,
            createdAt: message.createdAt,
            content: message.content,
            anchor: message.anchor
        }))
    }
}
