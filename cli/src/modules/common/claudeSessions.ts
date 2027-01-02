import { createReadStream } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { RawJSONLinesSchema, type RawJSONLines } from '@/claude/types'
import {
    extractRawUserTextContent,
    isExternalUserMessage,
    isImportableClaudeEntry,
    listClaudeSubagentFiles,
    readSubagentParentToolUseId
} from '@/claude/utils/transcriptEntry'
import { getClaudeProjectsDir } from '@/claude/utils/path'
import type { ClaudeLocalSessionSummary, ClaudeLocalSessionWithMessages } from '@hapi/protocol/apiTypes'

/**
 * Local Claude Code transcript reader for history import.
 * Conversations live in ~/.claude/projects/<encoded cwd>/<session>.jsonl with
 * per-session subagent transcripts in <session>/subagents/agent-*.jsonl.
 */

const DEFAULT_CLAUDE_SESSION_SCAN_LIMIT = 200

type ClaudeSessionFile = {
    sessionId: string
    filePath: string
    modifiedAt: number
    mtimeMs: number
}

async function listSessionFiles(): Promise<ClaudeSessionFile[]> {
    const projectsDir = getClaudeProjectsDir()
    const projectDirs = await readdir(projectsDir, { withFileTypes: true }).catch(() => [])
    const files: ClaudeSessionFile[] = []
    for (const project of projectDirs) {
        if (!project.isDirectory()) continue
        const entries = await readdir(join(projectsDir, project.name), { withFileTypes: true }).catch(() => [])
        for (const entry of entries) {
            if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
            const filePath = join(projectsDir, project.name, entry.name)
            const stats = await stat(filePath).catch(() => null)
            if (!stats) continue
            files.push({
                sessionId: basename(entry.name, '.jsonl'),
                filePath,
                modifiedAt: Math.round(stats.mtimeMs),
                mtimeMs: stats.mtimeMs
            })
        }
    }
    // Newest file wins per session id: Claude Code leaves a stale copy behind
    // when a session moves between project dirs (worktree enter/leave), and
    // both list output and import must see exactly one, newest transcript.
    // Raw mtimes order sub-millisecond writes; the path breaks exact ties so
    // every scan picks the same copy whatever the directory listing order.
    const seen = new Set<string>()
    return files
        .sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.filePath.localeCompare(b.filePath))
        .filter((file) => {
            if (seen.has(file.sessionId)) return false
            seen.add(file.sessionId)
            return true
        })
}

function parseLine(line: string): RawJSONLines | null {
    try {
        const parsed = JSON.parse(line)
        const result = RawJSONLinesSchema.safeParse(parsed)
        return result.success ? result.data : null
    } catch {
        return null
    }
}

async function readTranscriptEntries(filePath: string): Promise<RawJSONLines[]> {
    const content = await readFile(filePath, 'utf-8').catch(() => '')
    const entries: RawJSONLines[] = []
    for (const line of content.split('\n')) {
        if (!line.trim()) continue
        const parsed = parseLine(line)
        if (parsed) entries.push(parsed)
    }
    return entries
}

/** Importable entries keep the chat-visible filter the live replay uses. */
function isImportableEntry(entry: RawJSONLines): boolean {
    if (entry.type === 'summary' || entry.type === 'ai-title') return false
    return isImportableClaudeEntry(entry)
}

/**
 * Assemble one session's ordered entries: main transcript entries with each
 * subagent transcript's entries spliced in right before the main entry that
 * carries the matching tool_result. The parent tool_use id comes from the
 * sidechain rows themselves when present, falling back to the sibling
 * meta.json; batches are ordered by their first entry's timestamp so a
 * re-import stays position-stable regardless of directory listing order.
 * Subagent batches without a matching tool_result land at the end of the
 * conversation (in timestamp order): a later import that finds them a
 * matching tool_result would move them earlier, which the anchored matcher
 * deliberately rejects as diverged (matchAnchored pins insert-ahead) instead
 * of rewriting already-imported history. Unfiltered: summary/ai-title
 * bookkeeping rows stay in so the title can be derived from them.
 */
async function readAssembledEntries(sessionFile: string): Promise<RawJSONLines[]> {
    const mainEntries = await readTranscriptEntries(sessionFile)
    const subagentFiles = await listClaudeSubagentFiles(sessionFile)
    if (subagentFiles.length === 0) return mainEntries

    const parentCache = new Map<string, string>()
    const batches: Array<{ parentToolUseId: string; entries: RawJSONLines[] }> = []
    for (const subagentFile of subagentFiles) {
        const entries = await readTranscriptEntries(subagentFile)
        // Claude Code 2.x stamps the spawning tool_use id on every sidechain
        // entry; older logs only record it in the sibling meta.json.
        const nativeParentToolUseId = entries.find((entry) => typeof entry.parentToolUseId === 'string' && entry.parentToolUseId)?.parentToolUseId
        const parentToolUseId = nativeParentToolUseId ?? await readSubagentParentToolUseId(subagentFile, parentCache)
        const stamped = parentToolUseId
            ? entries.map((entry) => (
                entry.isSidechain && !entry.parentToolUseId
                    ? { ...entry, parentToolUseId } as RawJSONLines
                    : entry
            ))
            : entries
        if (stamped.length > 0) {
            batches.push({ parentToolUseId: parentToolUseId ?? '', entries: stamped })
        }
    }
    if (batches.length === 0) return mainEntries

    // Chronological batch order: the splice target fixes the position, and
    // this keeps same-target batches (and unmatched tails) deterministic
    // across directory listing orders.
    const firstTimestamp = (batch: { entries: RawJSONLines[] }): number => {
        const parsed = batch.entries[0]?.timestamp ? Date.parse(batch.entries[0].timestamp) : NaN
        return Number.isFinite(parsed) ? parsed : 0
    }
    batches.sort((a, b) => firstTimestamp(a) - firstTimestamp(b))

    const toolResultIndex = new Map<string, number>()
    mainEntries.forEach((entry, index) => {
        if (entry.type !== 'user') return
        const blocks = entry.message?.content
        if (!Array.isArray(blocks)) return
        for (const block of blocks) {
            const record = block as { type?: unknown; tool_use_id?: unknown }
            if (record?.type === 'tool_result' && typeof record.tool_use_id === 'string') {
                if (!toolResultIndex.has(record.tool_use_id)) {
                    toolResultIndex.set(record.tool_use_id, index)
                }
            }
        }
    })

    const insertions = new Map<number, RawJSONLines[]>()
    const unmatched: RawJSONLines[] = []
    for (const batch of batches) {
        const targetIndex = batch.parentToolUseId ? toolResultIndex.get(batch.parentToolUseId) : undefined
        if (targetIndex === undefined) {
            unmatched.push(...batch.entries)
            continue
        }
        const existing = insertions.get(targetIndex) ?? []
        existing.push(...batch.entries)
        insertions.set(targetIndex, existing)
    }

    const ordered: RawJSONLines[] = []
    mainEntries.forEach((entry, index) => {
        ordered.push(...(insertions.get(index) ?? []))
        ordered.push(entry)
    })
    ordered.push(...unmatched)
    return ordered
}

/** Importable entries in conversation order, chat-visible like the live replay. */
export async function readClaudeSessionEntries(sessionFile: string): Promise<RawJSONLines[]> {
    return (await readAssembledEntries(sessionFile)).filter(isImportableEntry)
}

function toImportedMessage(entry: RawJSONLines): ClaudeLocalSessionWithMessages['messages'][number] | null {
    // An empty uuid would fail the hub's anchor validation (z.string().min(1))
    // for the whole machine import: drop the row instead.
    if (typeof entry.uuid !== 'string' || entry.uuid.trim().length === 0) return null
    const createdAt = entry.timestamp ? Date.parse(entry.timestamp) : undefined
    if (entry.type !== 'assistant' && entry.type !== 'user' && entry.type !== 'system') {
        return null
    }
    if (isExternalUserMessage(entry)) {
        const text = extractRawUserTextContent(entry.message.content) ?? ''
        return {
            uuid: entry.uuid,
            ...(Number.isFinite(createdAt) ? { createdAt } : {}),
            content: {
                role: 'user',
                content: { type: 'text', text },
                meta: { sentFrom: 'cli' }
            }
        }
    }
    return {
        uuid: entry.uuid,
        ...(Number.isFinite(createdAt) ? { createdAt } : {}),
        content: {
            role: 'agent',
            content: { type: 'output', data: entry },
            meta: { sentFrom: 'cli' }
        }
    }
}

/** The messages an import of these entries stores; summaries count the same rows. */
function toImportedMessages(rawEntries: RawJSONLines[]): ClaudeLocalSessionWithMessages['messages'] {
    return rawEntries
        .filter(isImportableEntry)
        .map(toImportedMessage)
        .filter((message): message is NonNullable<typeof message> => message !== null)
}

/** The fields a list summary needs, accumulated one entry at a time. */
type SummaryScan = {
    aiTitle?: string
    summaryTitle?: string
    cwd?: string
    firstUserText?: string
    lastUserText?: string
    messageCount: number
}

function createSummaryScan(): SummaryScan {
    return { messageCount: 0 }
}

/** True for the rows `toImportedMessages` turns into stored messages. */
function isImportedMessageEntry(entry: RawJSONLines): boolean {
    if (entry.type !== 'assistant' && entry.type !== 'user' && entry.type !== 'system') return false
    if (typeof entry.uuid !== 'string' || entry.uuid.trim().length === 0) return false
    return isImportableEntry(entry)
}

function scanSummaryEntry(scan: SummaryScan, entry: RawJSONLines): void {
    if (!scan.cwd && typeof entry.cwd === 'string' && entry.cwd.trim()) scan.cwd = entry.cwd
    if (entry.type === 'ai-title') {
        scan.aiTitle ??= entry.aiTitle
    } else if (entry.type === 'summary') {
        scan.summaryTitle ??= entry.summary
    } else if (isExternalUserMessage(entry)) {
        const text = extractRawUserTextContent(entry.message.content) ?? ''
        scan.firstUserText ??= text
        scan.lastUserText = text
    }
    if (isImportedMessageEntry(entry)) scan.messageCount += 1
}

/** First 80 UTF-16 units of the first user message, never ending on half an emoji. */
function titleFromUserText(text: string | undefined): string | undefined {
    const trimmed = text?.trim()
    if (!trimmed || trimmed.length <= 80) return trimmed
    const end = trimmed.codePointAt(79)! > 0xffff ? 79 : 80
    return trimmed.slice(0, end)
}

function toSummary(sessionFile: ClaudeSessionFile, scan: SummaryScan, messageCount: number): ClaudeLocalSessionSummary {
    // The native interactive-CLI title beats the compaction summary line
    // (summaries narrate a continuation, they do not name the conversation).
    const title = scan.aiTitle ?? scan.summaryTitle ?? ''
    return {
        id: sessionFile.sessionId,
        title: title || titleFromUserText(scan.firstUserText) || `Claude session ${sessionFile.sessionId.slice(0, 8)}`,
        lastUserMessage: scan.lastUserText ?? null,
        cwd: scan.cwd ?? null,
        file: sessionFile.filePath,
        modifiedAt: sessionFile.modifiedAt,
        messageCount
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Cheap stand-in for `parseLine` on the list path: JSON.parse plus the
 * shallow checks `RawJSONLinesSchema` makes on the fields a summary reads,
 * without Zod walking every message body. Full validation stays on the
 * import path, which reads the transcripts of the selected sessions only.
 */
function parseSummaryLine(line: string): RawJSONLines | null {
    let parsed: unknown
    try {
        parsed = JSON.parse(line)
    } catch {
        return null
    }
    if (!isRecord(parsed)) return null
    switch (parsed.type) {
        case 'user':
            return typeof parsed.uuid === 'string' && isRecord(parsed.message) ? parsed as RawJSONLines : null
        case 'assistant':
        case 'system':
            return typeof parsed.uuid === 'string' ? parsed as RawJSONLines : null
        case 'summary':
            return typeof parsed.summary === 'string' && typeof parsed.leafUuid === 'string' ? parsed as RawJSONLines : null
        case 'ai-title':
            return typeof parsed.aiTitle === 'string' ? parsed as RawJSONLines : null
        default:
            return null
    }
}

/**
 * Stream one transcript into `scan` line by line. Reading chunk by chunk hands
 * the event loop back between chunks, so the runner keeps answering socket
 * heartbeats while a multi-hundred-MB history is scanned; only one line is
 * held in memory at a time.
 */
async function scanTranscriptFile(filePath: string, scan: SummaryScan): Promise<void> {
    let pending: string[] = []
    const visit = (line: string): void => {
        if (!line.trim()) return
        const entry = parseSummaryLine(line)
        if (entry) scanSummaryEntry(scan, entry)
    }
    try {
        for await (const chunk of createReadStream(filePath, { encoding: 'utf-8' })) {
            const text = chunk as string
            let start = 0
            for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
                pending.push(text.slice(start, end))
                visit(pending.join(''))
                pending = []
                start = end + 1
            }
            if (start < text.length) pending.push(text.slice(start))
        }
    } catch {
        // An unreadable transcript counts as empty, like the import path.
    }
    visit(pending.join(''))
}

/** Scan a session's main transcript and its subagent transcripts, no assembly. */
async function scanSessionFile(sessionFile: ClaudeSessionFile): Promise<SummaryScan> {
    const scan = createSummaryScan()
    await scanTranscriptFile(sessionFile.filePath, scan)
    for (const subagentFile of await listClaudeSubagentFiles(sessionFile.filePath)) {
        await scanTranscriptFile(subagentFile, scan)
    }
    return scan
}

/**
 * Summaries of the most recent local Claude conversations, newest first.
 * Bounded like the Pi, OpenCode and Codex lists: a "Select all" over the
 * list must stay within the hub's per-request import limit (200).
 * Each file is streamed once instead of parsed and assembled whole: on a large
 * history that full read blocked the runner past its heartbeat window.
 */
export async function listLocalClaudeSessionSummaries(limit = DEFAULT_CLAUDE_SESSION_SCAN_LIMIT): Promise<ClaudeLocalSessionSummary[]> {
    if (limit <= 0) return []
    const files = await listSessionFiles()
    const summaries: ClaudeLocalSessionSummary[] = []
    for (const sessionFile of files) {
        const scan = await scanSessionFile(sessionFile)
        if (scan.messageCount === 0) continue
        summaries.push(toSummary(sessionFile, scan, scan.messageCount))
        if (summaries.length >= limit) break
    }
    return summaries
}

/** Full transcripts for exactly the requested session ids. */
export async function listLocalClaudeSessionsWithMessagesByIds(sessionIds: Set<string>): Promise<ClaudeLocalSessionWithMessages[]> {
    const files = (await listSessionFiles()).filter((sessionFile) => sessionIds.has(sessionFile.sessionId))
    const sessions: ClaudeLocalSessionWithMessages[] = []
    for (const sessionFile of files) {
        const rawEntries = await readAssembledEntries(sessionFile.filePath)
        const messages = toImportedMessages(rawEntries)
        if (messages.length === 0) continue
        const scan = createSummaryScan()
        for (const entry of rawEntries) scanSummaryEntry(scan, entry)
        sessions.push({
            ...toSummary(sessionFile, scan, messages.length),
            messages
        })
    }
    return sessions
}