import { asQuestionCard } from '@/agy/agyQuestion'
import { existsSync, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@hapi/protocol'
import type {
    AgyImportedMessage,
    AgyImportedMessageContent,
    AgyLocalSessionSummary,
    AgyLocalSessionWithMessages
} from '@hapi/protocol/apiTypes'
import type { AgentMessage } from '@/agent/types'
import { convertAgentMessage } from '@/agent/messageConverter'
import {
    AGY_WAKEUP_CONTINUE_PROMPT,
    type AgyOpenBackgroundCommand,
    type AgyTranscriptStep,
    type AgyTranscriptToolCall,
    agyTranscriptPaths,
    buildAgyBackgroundKilledToolResult,
    consumeKilledAgyBackgroundCommand,
    convertAgyReactiveSteps,
    decodeAgyTranscriptArgs,
    extractAgyBackgroundTaskId,
    readAgyTranscriptForImport,
    readAgyTranscriptStepsAfter
} from '@/agy/agyReactiveWakeup'
import { AGY_BACKGROUND_COMMAND_RESULT, mapAgyToolCall, mapAgyToolResult } from '@/agy/agyToolCards'

const DEFAULT_AGY_SESSION_SCAN_LIMIT = 200
const LAST_USER_MESSAGE_MAX_LENGTH = 140
const FALLBACK_TITLE_MAX_LENGTH = 80

type SqlParams = unknown[]

type StatementLike = {
    all: (...params: SqlParams) => unknown[]
}

type DatabaseLike = {
    query: (sql: string) => StatementLike
    close: () => void
    exec?: (sql: string) => void
}

export type AgyDatabaseOpener = (dbPath: string) => Promise<DatabaseLike | null>

export type AgySessionStoreOptions = {
    appDataDir?: string
    brainDir?: string
    limit?: number
    opener?: AgyDatabaseOpener
    isWithinWorkspaceRoots?: (session: { cwd?: string | null }) => Promise<boolean>
}

type ConversationSummaryRow = {
    conversation_id: string
    title: string | null
    preview: string | null
    step_count: number | null
    last_modified_time: string | number | null
    workspace_uris: string | null
}

let cachedOpener: AgyDatabaseOpener | null = null

async function getDefaultOpener(): Promise<AgyDatabaseOpener> {
    if (!cachedOpener) {
        cachedOpener = async (dbPath: string) => {
            if (!existsSync(dbPath)) return null
            try {
                const { Database } = await import('bun:sqlite')
                const db = new Database(dbPath, { readonly: true }) as unknown as DatabaseLike & { exec?: (sql: string) => void }
                try { db.exec?.('PRAGMA busy_timeout = 5000') } catch {}
                return db
            } catch {
                // Non-Bun runtimes (such as unit tests under Node Vitest) cannot
                // resolve `bun:sqlite`; callers fall back to transcript scanning.
                return null
            }
        }
    }
    return cachedOpener
}

export function getAgyAppDataDir(overrideRoot?: string): string {
    const direct = overrideRoot?.trim() || process.env.AGY_APP_DATA_DIR?.trim()
    return direct || join(homedir(), '.gemini', 'antigravity-cli')
}

export function getAgyDbPath(overrideRoot?: string): string {
    return join(getAgyAppDataDir(overrideRoot), 'conversation_summaries.db')
}

export function getAgyBrainDir(overrideRoot?: string, overrideBrainDir?: string): string {
    return overrideBrainDir?.trim() || join(getAgyAppDataDir(overrideRoot), 'brain')
}

function truncateText(value: string, maxLength: number): string {
    return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value
}

function singleLine(value: string): string {
    return value.replace(/\s+/g, ' ').trim()
}

export function parseAgyTimestampMs(raw: unknown): number | null {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        return raw > 1e12 ? Math.round(raw) : Math.round(raw * 1000)
    }
    if (typeof raw !== 'string') return null
    const trimmed = raw.trim()
    if (!trimmed) return null

    // SQLite timestamps in conversation_summaries look like
    // "2026-11-22 09:19:08.9810408+00:00" (space separator + 7 fractional digits).
    let normalized = trimmed
        .replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/, '$1T$2')
        .replace(/(\.\d{3})\d+/, '$1')
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(normalized)) {
        normalized += 'Z'
    }
    const parsed = Date.parse(normalized)
    return Number.isFinite(parsed) ? parsed : null
}

function parseFileUri(uri: string): string | null {
    const trimmed = uri.trim()
    if (!trimmed) return null
    if (!trimmed.startsWith('file://')) return trimmed
    try {
        return fileURLToPath(trimmed)
    } catch {
        try {
            const url = new URL(trimmed)
            const decoded = decodeURIComponent(url.pathname)
            return /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded
        } catch {
            return null
        }
    }
}

export function parseAgyWorkspaceCwd(rawWorkspaceUris: unknown): string | null {
    if (typeof rawWorkspaceUris !== 'string') return null
    const trimmed = rawWorkspaceUris.trim()
    if (!trimmed) return null
    try {
        const parsed = JSON.parse(trimmed) as unknown
        if (Array.isArray(parsed)) {
            for (const entry of parsed) {
                if (typeof entry !== 'string') continue
                const resolved = parseFileUri(entry)
                if (resolved) return resolved
            }
            return null
        }
    } catch {
        // Fall through to plain string / single URI handling.
    }
    return parseFileUri(trimmed)
}

export function extractAgyUserInputText(rawContent: string | undefined): string {
    if (typeof rawContent !== 'string') return ''
    const requestMatch = rawContent.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/)
    const extracted = requestMatch
        ? requestMatch[1]!
        : rawContent
            .replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '')
            .replace(/<USER_SETTINGS_CHANGE>[\s\S]*$/i, '')
    const trimmed = extracted.trim()
    if (!trimmed || trimmed === AGY_WAKEUP_CONTINUE_PROMPT) return ''
    return trimmed
}

function buildSummaryTitle(options: {
    dbTitle?: string | null
    preview?: string | null
    fallbackText?: string | null
    sessionId: string
}): string {
    const directTitle = options.dbTitle?.trim()
    if (directTitle) return directTitle

    const rawPreview = options.preview ? singleLine(options.preview) : ''
    if (rawPreview) return truncateText(rawPreview, FALLBACK_TITLE_MAX_LENGTH)

    const fallback = options.fallbackText ? singleLine(options.fallbackText) : ''
    if (fallback) return truncateText(fallback, FALLBACK_TITLE_MAX_LENGTH)

    return options.sessionId
}

function formatSummaryPreview(rawPreview: string | null | undefined): string | null {
    if (typeof rawPreview !== 'string') return null
    const clean = singleLine(rawPreview)
    if (!clean || clean === AGY_WAKEUP_CONTINUE_PROMPT) return null
    return truncateText(clean, LAST_USER_MESSAGE_MAX_LENGTH)
}

function toAgyAgentContent(
    sessionId: string,
    stepIndex: number,
    suffix: string | number,
    canonical: AgentMessage,
    toolNativeNames: Map<string, string>
): AgyImportedMessageContent | null {
    let normalized: AgentMessage = canonical
    if (canonical.type === 'tool_call') {
        const mapped = mapAgyToolCall(canonical)
        toolNativeNames.set(mapped.id, canonical.nativeName ?? canonical.name)
        normalized = asQuestionCard(mapped).message
    } else if (canonical.type === 'tool_result') {
        normalized = mapAgyToolResult(canonical, toolNativeNames.get(canonical.id))
    } else if (canonical.type === 'reasoning') {
        // convertAgentMessage generates randomUUID() when `id` is undefined,
        // which would break anchored re-import content equality checks.
        normalized = {
            ...canonical,
            id: canonical.id ?? `agy:${sessionId}:step:${stepIndex}:${suffix}`
        }
    }

    const converted = convertAgentMessage(normalized)
    if (!converted) return null
    return {
        role: 'agent',
        content: {
            type: AGENT_MESSAGE_PAYLOAD_TYPE,
            data: converted
        },
        meta: { sentFrom: 'cli' }
    }
}

function stripAgyStepTimestamps(content: string): string {
    return content.replace(/^(?:Created At: [^\n]*\n(?:Completed At: [^\n]*\n)?)+/, '')
}

function buildActionStepToolResult(
    pending: { callId: string; nativeName: string },
    step: AgyTranscriptStep,
    openBackgroundCommands: AgyOpenBackgroundCommand[]
): AgentMessage {
    const raw = stripAgyStepTimestamps(step.content ?? '')
    const backgroundTaskId = pending.nativeName === 'run_command' ? extractAgyBackgroundTaskId(raw) : undefined
    if (pending.nativeName === 'run_command' && (step.status === 'RUNNING'
        || (step.status === 'DONE' && backgroundTaskId && !raw.startsWith('Command exited with code ')))) {
        if (!backgroundTaskId || !openBackgroundCommands.some((entry) => entry.taskId === backgroundTaskId)) {
            openBackgroundCommands.push({
                callId: pending.callId,
                stepIndex: step.step_index,
                synthetic: true,
                ...(backgroundTaskId ? { taskId: backgroundTaskId } : {})
            })
        }
        return {
            type: 'tool_result',
            id: pending.callId,
            output: AGY_BACKGROUND_COMMAND_RESULT,
            status: 'completed'
        }
    }
    if (pending.nativeName === 'run_command') {
        const exitMatch = raw.match(/^Command exited with code (-?\d+)\./)
        const exitCode = exitMatch ? Number(exitMatch[1]) : undefined
        const failed = step.status === 'ERROR' || (exitCode !== undefined && exitCode !== 0)
        return {
            type: 'tool_result',
            id: pending.callId,
            output: {
                output: raw,
                ...(exitCode !== undefined ? { exit_code: exitCode } : {})
            },
            status: failed ? 'failed' : 'completed'
        }
    }
    return {
        type: 'tool_result',
        id: pending.callId,
        output: raw,
        status: step.status === 'ERROR' ? 'failed' : 'completed'
    }
}

export function isAgyTranscriptStepSettled(step: AgyTranscriptStep): boolean {
    if (Array.isArray(step.truncated_fields) && step.truncated_fields.length > 0) {
        return false
    }
    if (step.status === 'PENDING' || step.status === 'WAITING') {
        return false
    }
    if (step.status === 'RUNNING') {
        // Non-background RUNNING steps (or foreground run_command steps that have not
        // yet moved into a tracked background task) still mutate in place as AGY finishes
        // them. Once a model action step carries a background task id, both RUNNING and
        // its settled background DONE representation map to AGY_BACKGROUND_COMMAND_RESULT.
        return (
            step.source === 'MODEL'
            && step.type !== 'PLANNER_RESPONSE'
            && Boolean(extractAgyBackgroundTaskId(stripAgyStepTimestamps(step.content ?? '')))
        )
    }
    return true
}

export function convertAgyTranscriptStepsToMessages(
    sessionId: string,
    steps: AgyTranscriptStep[],
    fallbackTimestampMs: number
): {
    messages: AgyImportedMessage[]
    firstUserMessage: string | null
    lastUserMessage: string | null
    hasPendingTrailingActions: boolean
} {
    const messages: AgyImportedMessage[] = []
    const openBackgroundCommands: AgyOpenBackgroundCommand[] = []
    const toolNativeNames = new Map<string, string>()
    const pendingActionCalls: Array<{ callId: string; nativeName: string; call: AgyTranscriptToolCall }> = []
    let firstUserMessage: string | null = null
    let lastUserMessage: string | null = null

    for (const step of steps) {
        const createdAt = parseAgyTimestampMs(step.created_at) ?? fallbackTimestampMs

        if (step.type === 'USER_INPUT' && step.source !== 'SYSTEM') {
            pendingActionCalls.length = 0
            const text = extractAgyUserInputText(step.content)
            if (!text) continue
            if (firstUserMessage === null) firstUserMessage = text
            lastUserMessage = truncateText(singleLine(text), LAST_USER_MESSAGE_MAX_LENGTH)
            messages.push({
                localId: `agy:${sessionId}:step:${step.step_index}:0`,
                anchor: `step:${step.step_index}:0`,
                createdAt,
                content: {
                    role: 'user',
                    content: { type: 'text', text },
                    meta: { sentFrom: 'cli' }
                }
            })
            continue
        }

        if (step.source === 'SYSTEM' && step.type === 'SYSTEM_MESSAGE') {
            const { messages: convertedSlice } = convertAgyReactiveSteps(sessionId, [step], openBackgroundCommands)
            let subIdx = 0
            for (const item of convertedSlice) {
                const payload = toAgyAgentContent(sessionId, step.step_index, subIdx, item, toolNativeNames)
                if (!payload) continue
                messages.push({
                    localId: `agy:${sessionId}:step:${step.step_index}:${subIdx}`,
                    anchor: `step:${step.step_index}:${subIdx}`,
                    createdAt,
                    content: payload
                })
                subIdx += 1
            }
            continue
        }

        if (step.source === 'MODEL' && step.type === 'PLANNER_RESPONSE') {
            // Emit planner outputs with step-local IDs independent of future
            // action rows so late-flushed results only append at their own step.
            pendingActionCalls.length = 0

            const thinking = step.thinking?.trim()
            if (thinking) {
                const payload = toAgyAgentContent(
                    sessionId,
                    step.step_index,
                    'reasoning',
                    { type: 'reasoning', text: thinking },
                    toolNativeNames
                )
                if (payload) {
                    messages.push({
                        localId: `agy:${sessionId}:step:${step.step_index}:reasoning`,
                        anchor: `step:${step.step_index}:reasoning`,
                        createdAt,
                        content: payload
                    })
                }
            }

            const text = step.content?.trim()
            if (text) {
                const payload = toAgyAgentContent(
                    sessionId,
                    step.step_index,
                    'text',
                    { type: 'text', text: step.content! },
                    toolNativeNames
                )
                if (payload) {
                    messages.push({
                        localId: `agy:${sessionId}:step:${step.step_index}:text`,
                        anchor: `step:${step.step_index}:text`,
                        createdAt,
                        content: payload
                    })
                }
            }

            const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : []
            for (let callIdx = 0; callIdx < toolCalls.length; callIdx += 1) {
                const call = toolCalls[callIdx]!
                const callId = `agy-wakeup-${sessionId}-${step.step_index}-${callIdx}`
                const decodedArgs = decodeAgyTranscriptArgs(call.args)
                const payload = toAgyAgentContent(
                    sessionId,
                    step.step_index,
                    `call:${callIdx}`,
                    {
                        type: 'tool_call',
                        id: callId,
                        name: call.name,
                        input: decodedArgs,
                        status: 'completed',
                        title: call.name,
                        nativeName: call.name,
                        nativeArgs: decodedArgs
                    },
                    toolNativeNames
                )
                if (payload) {
                    messages.push({
                        localId: `agy:${sessionId}:step:${step.step_index}:call:${callIdx}`,
                        anchor: `step:${step.step_index}:call:${callIdx}`,
                        createdAt,
                        content: payload
                    })
                }
                pendingActionCalls.push({ callId, nativeName: call.name, call })
            }
            continue
        }

        if (step.source === 'MODEL') {
            const pending = pendingActionCalls.shift()
            if (!pending) continue
            const payload = toAgyAgentContent(
                sessionId,
                step.step_index,
                0,
                buildActionStepToolResult(pending, step, openBackgroundCommands),
                toolNativeNames
            )
            if (payload) {
                messages.push({
                    localId: `agy:${sessionId}:step:${step.step_index}:0`,
                    anchor: `step:${step.step_index}:0`,
                    createdAt,
                    content: payload
                })
            }
            const killed = consumeKilledAgyBackgroundCommand(pending.call, step, openBackgroundCommands)
            if (killed) {
                const killedPayload = toAgyAgentContent(
                    sessionId,
                    step.step_index,
                    'killed',
                    buildAgyBackgroundKilledToolResult(killed.callId),
                    toolNativeNames
                )
                if (killedPayload) {
                    messages.push({
                        localId: `agy:${sessionId}:step:${step.step_index}:killed`,
                        anchor: `step:${step.step_index}:killed`,
                        createdAt,
                        content: killedPayload
                    })
                }
            }
        }
    }

    return {
        messages,
        firstUserMessage,
        lastUserMessage,
        hasPendingTrailingActions: pendingActionCalls.length > 0
    }
}

function hasTable(db: DatabaseLike, tableName: string): boolean {
    try {
        const rows = db.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).all(tableName)
        return rows.length > 0
    } catch {
        return false
    }
}

async function openDb(dbPath: string, opener?: AgyDatabaseOpener): Promise<DatabaseLike | null> {
    const resolveOpener = opener ?? await getDefaultOpener()
    return await resolveOpener(dbPath)
}

function safeFileStat(filePath: string): { mtimeMs: number } | null {
    try {
        const stats = statSync(filePath)
        return stats.isFile() ? { mtimeMs: Math.round(stats.mtimeMs) } : null
    } catch {
        return null
    }
}

async function listTranscriptFallbackSummaries(
    brainDir: string,
    limit: number,
    isWithinWorkspaceRoots?: (session: { cwd?: string | null }) => Promise<boolean>
): Promise<AgyLocalSessionSummary[]> {
    const entries = await readdir(brainDir, { withFileTypes: true }).catch(() => [])
    const candidates: Array<{ sessionId: string; compactPath: string; mtimeMs: number }> = []

    for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const sessionId = entry.name
        const paths = agyTranscriptPaths(brainDir, sessionId)
        if (!paths) continue
        const stats = safeFileStat(paths.compactPath)
        if (!stats) continue
        candidates.push({ sessionId, compactPath: paths.compactPath, mtimeMs: stats.mtimeMs })
    }

    candidates.sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.sessionId.localeCompare(b.sessionId))

    const summaries: AgyLocalSessionSummary[] = []
    for (const candidate of candidates) {
        if (isWithinWorkspaceRoots && !(await isWithinWorkspaceRoots({ cwd: null }))) {
            continue
        }
        const steps = readAgyTranscriptStepsAfter(brainDir, candidate.sessionId, -1)
        const parsed = convertAgyTranscriptStepsToMessages(candidate.sessionId, steps, candidate.mtimeMs)
        if (parsed.messages.length === 0) continue

        summaries.push({
            id: candidate.sessionId,
            title: buildSummaryTitle({ fallbackText: parsed.firstUserMessage, sessionId: candidate.sessionId }),
            lastUserMessage: parsed.lastUserMessage,
            cwd: null,
            file: candidate.compactPath,
            modifiedAt: candidate.mtimeMs,
            messageCount: parsed.messages.length
        })
        if (summaries.length >= limit) break
    }

    return summaries
}

export async function listLocalAgySessionSummaries(
    options: AgySessionStoreOptions = {}
): Promise<AgyLocalSessionSummary[]> {
    const limit = options.limit ?? DEFAULT_AGY_SESSION_SCAN_LIMIT
    const dbPath = getAgyDbPath(options.appDataDir)
    const brainDir = getAgyBrainDir(options.appDataDir, options.brainDir)
    const db = await openDb(dbPath, options.opener)

    if (!db) {
        return await listTranscriptFallbackSummaries(brainDir, limit, options.isWithinWorkspaceRoots)
    }

    try {
        if (!hasTable(db, 'conversation_summaries')) {
            return await listTranscriptFallbackSummaries(brainDir, limit, options.isWithinWorkspaceRoots)
        }

        const rows = db.query(`
            SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris
            FROM conversation_summaries
            WHERE (nesting_depth IS NULL OR nesting_depth = 0)
              AND (parent_conversation_id IS NULL OR parent_conversation_id = '')
            ORDER BY last_modified_time DESC, conversation_id ASC
        `).all() as ConversationSummaryRow[]

        const summaries: AgyLocalSessionSummary[] = []
        for (const row of rows) {
            if (typeof row.conversation_id !== 'string' || !row.conversation_id) continue
            if (typeof row.step_count === 'number' && row.step_count <= 0) continue
            const paths = agyTranscriptPaths(brainDir, row.conversation_id)
            if (!paths) continue
            const stats = safeFileStat(paths.compactPath)
            if (!stats) continue

            const cwd = parseAgyWorkspaceCwd(row.workspace_uris)
            if (options.isWithinWorkspaceRoots && !(await options.isWithinWorkspaceRoots({ cwd }))) {
                continue
            }

            const modifiedAt = parseAgyTimestampMs(row.last_modified_time) ?? stats.mtimeMs
            summaries.push({
                id: row.conversation_id,
                title: buildSummaryTitle({
                    dbTitle: row.title,
                    preview: row.preview,
                    sessionId: row.conversation_id
                }),
                lastUserMessage: formatSummaryPreview(row.preview),
                cwd,
                file: paths.compactPath,
                modifiedAt
            })
            if (summaries.length >= limit) break
        }

        summaries.sort((a, b) => (b.modifiedAt - a.modifiedAt) || a.id.localeCompare(b.id))
        return summaries
    } finally {
        db.close()
    }
}

export function selectStableCompleteAgySteps(steps: AgyTranscriptStep[]): {
    steps: AgyTranscriptStep[]
    hadMissingFullRows: boolean
    hadUnsettledSteps: boolean
} {
    for (let i = 0; i < steps.length; i += 1) {
        const step = steps[i]!
        const isTruncated = Array.isArray(step.truncated_fields) && step.truncated_fields.length > 0
        if (isTruncated || !isAgyTranscriptStepSettled(step)) {
            return {
                steps: steps.slice(0, i),
                hadMissingFullRows: isTruncated,
                hadUnsettledSteps: !isTruncated
            }
        }
    }
    return { steps, hadMissingFullRows: false, hadUnsettledSteps: false }
}

export async function listLocalAgySessionsWithMessagesByIds(
    sessionIds: Set<string>,
    options: AgySessionStoreOptions = {}
): Promise<AgyLocalSessionWithMessages[]> {
    if (sessionIds.size === 0) return []

    const dbPath = getAgyDbPath(options.appDataDir)
    const brainDir = getAgyBrainDir(options.appDataDir, options.brainDir)
    const rowsById = new Map<string, ConversationSummaryRow>()
    const knownSubagentIds = new Set<string>()
    const db = await openDb(dbPath, options.opener)

    if (db) {
        try {
            if (hasTable(db, 'conversation_summaries')) {
                const requested = [...sessionIds]
                const placeholders = requested.map(() => '?').join(', ')
                const rows = db.query(`
                    SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
                           nesting_depth, parent_conversation_id
                    FROM conversation_summaries
                    WHERE conversation_id IN (${placeholders})
                `).all(...requested) as Array<ConversationSummaryRow & {
                    nesting_depth?: number | null
                    parent_conversation_id?: string | null
                }>
                for (const row of rows) {
                    if (typeof row.conversation_id !== 'string' || !row.conversation_id) continue
                    const isSubagent = (typeof row.nesting_depth === 'number' && row.nesting_depth > 0)
                        || (typeof row.parent_conversation_id === 'string' && row.parent_conversation_id.trim() !== '')
                    if (isSubagent) {
                        knownSubagentIds.add(row.conversation_id)
                        continue
                    }
                    rowsById.set(row.conversation_id, row)
                }
            }
        } finally {
            db.close()
        }
    }

    const sessions: AgyLocalSessionWithMessages[] = []
    for (const sessionId of sessionIds) {
        if (knownSubagentIds.has(sessionId)) continue
        const paths = agyTranscriptPaths(brainDir, sessionId)
        if (!paths) continue
        const stats = safeFileStat(paths.compactPath)
        if (!stats) continue

        const row = rowsById.get(sessionId)
        const modifiedAt = parseAgyTimestampMs(row?.last_modified_time) ?? stats.mtimeMs
        const { steps: allSteps, incompleteTail, malformedRow } = readAgyTranscriptForImport(brainDir, sessionId)
        const { steps, hadMissingFullRows, hadUnsettledSteps } = selectStableCompleteAgySteps(allSteps)
        const converted = convertAgyTranscriptStepsToMessages(sessionId, steps, modifiedAt)
        let importError: string | undefined
        if (malformedRow) {
            importError = 'Antigravity transcript contains a malformed step row; wait for flush or repair before importing'
        } else if (
            incompleteTail
            || hadMissingFullRows
            || hadUnsettledSteps
            || converted.hasPendingTrailingActions
            || allSteps.length === 0
        ) {
            importError = 'Antigravity full transcript is still flushing; please retry import shortly'
        } else if (converted.messages.length === 0) {
            importError = 'Antigravity session transcript contains no importable messages'
        }
        const lastUserMessage = converted.lastUserMessage ?? formatSummaryPreview(row?.preview)
        const nativeCwd = parseAgyWorkspaceCwd(row?.workspace_uris)

        sessions.push({
            id: sessionId,
            title: buildSummaryTitle({
                dbTitle: row?.title,
                preview: row?.preview,
                fallbackText: converted.firstUserMessage,
                sessionId
            }),
            lastUserMessage,
            cwd: nativeCwd,
            file: paths.compactPath,
            modifiedAt,
            messageCount: converted.messages.length,
            messages: converted.messages,
            ...(importError ? { importError } : {})
        })
    }

    sessions.sort((a, b) => (b.modifiedAt - a.modifiedAt) || a.id.localeCompare(b.id))
    return sessions
}
