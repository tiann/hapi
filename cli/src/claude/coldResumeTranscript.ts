import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { resolve } from 'node:path'
import type { RawJSONLines } from './types'
import { claudeCheckSession } from './utils/claudeCheckSession'
import { getProjectPath } from './utils/path'
import { logger } from '@/ui/logger'
import { parseSpecialCommand } from '@/parsers/specialCommands'
import type { AttachmentMetadata } from '@/api/types'
import { formatMessageWithAttachments } from '@/utils/attachmentFormatter'

export type HubMessageForColdResume = {
    seq: number
    createdAt?: number
    content: unknown
}

export type ColdResumeBuildOptions = {
    sessionId: string
    cwd: string
}

type ClassifiedHubRow =
    | { kind: 'hub-user'; text: string; createdAt?: number }
    | { kind: 'raw'; data: Record<string, unknown> & { uuid?: string; parentUuid?: string | null; type?: string; timestamp?: string; isSidechain?: boolean } }

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Hub-user rows that never became a Claude user turn (mode / session control). */
function isLocalOnlyHubUserText(text: string): boolean {
    const command = parseSpecialCommand(text)
    if (command.type === 'clear') return true
    return command.type === 'plan' && !command.prompt
}

function attachmentPaths(body: Record<string, unknown>): AttachmentMetadata[] {
    if (!Array.isArray(body.attachments)) return []
    return body.attachments.flatMap((attachment) => {
        if (!isRecord(attachment) || typeof attachment.path !== 'string' || !attachment.path) {
            return []
        }
        return [{
            id: typeof attachment.id === 'string' ? attachment.id : attachment.path,
            filename: typeof attachment.filename === 'string' ? attachment.filename : attachment.path,
            mimeType: typeof attachment.mimeType === 'string' ? attachment.mimeType : 'application/octet-stream',
            size: typeof attachment.size === 'number' ? attachment.size : 0,
            path: attachment.path
        }]
    })
}

function classifyHubMessage(content: unknown): ClassifiedHubRow | null {
    if (!isRecord(content)) return null
    const role = content.role
    const body = content.content
    const meta = isRecord(content.meta) ? content.meta : null

    if (role === 'user' && isRecord(body) && body.type === 'text' && typeof body.text === 'string') {
        if (meta?.isTranscriptEcho === true) return null
        if (isLocalOnlyHubUserText(body.text)) return null
        const text = formatMessageWithAttachments(body.text, attachmentPaths(body))
        if (!text) return null
        return { kind: 'hub-user', text, createdAt: undefined }
    }

    if (role === 'agent' && isRecord(body) && body.type === 'output' && isRecord(body.data)) {
        return { kind: 'raw', data: body.data as ClassifiedHubRow extends { kind: 'raw'; data: infer D } ? D : never }
    }

    return null
}

function leafUuid(entry: Record<string, unknown>): string | null {
    return typeof entry.uuid === 'string' ? entry.uuid : null
}

const PLACEHOLDER_TEXT =
    '[hapi: reconstituted placeholder — original user turn was not stored in the hub]'

const STRIPPED_IMAGE_PLACEHOLDER =
    '[hapi: image payload was stripped before hub storage and is unavailable for cold resume]'

function isStrippedImageBlock(part: unknown): boolean {
    if (!isRecord(part) || part.type !== 'image') return false
    const source = part.source
    if (!isRecord(source)) return false
    if (source.type !== 'base64') return false
    return typeof source.data !== 'string' || source.data.length === 0
}

/** Hub-stored tool results keep image shape after stripImageBlock removes bytes. */
function sanitizeStrippedImagePayloads(data: Record<string, unknown>): Record<string, unknown> {
    const message = data.message
    if (!isRecord(message) || !Array.isArray(message.content)) return data

    let changed = false
    const content = message.content.map((part) => {
        if (!isRecord(part) || part.type !== 'tool_result' || !Array.isArray(part.content)) {
            return part
        }
        const nextContent = part.content.map((block) => {
            if (!isStrippedImageBlock(block)) return block
            changed = true
            return { type: 'text', text: STRIPPED_IMAGE_PLACEHOLDER }
        })
        return changed ? { ...part, content: nextContent } : part
    })

    if (!changed) return data
    return {
        ...data,
        message: { ...message, content }
    }
}

function synthesizeUser(opts: {
    uuid: string
    parentUuid: string | null
    text: string
    sessionId: string
    cwd: string
    createdAt?: number
    timestampHint?: string
}): RawJSONLines {
    const timestamp = opts.createdAt !== undefined
        ? new Date(opts.createdAt).toISOString()
        : opts.timestampHint
    return {
        type: 'user',
        uuid: opts.uuid,
        parentUuid: opts.parentUuid,
        isSidechain: false,
        userType: 'external',
        cwd: opts.cwd,
        sessionId: opts.sessionId,
        message: { role: 'user', content: opts.text },
        ...(timestamp ? { timestamp } : {})
    }
}

/**
 * Build Claude Code JSONL entries from hub-stored messages.
 *
 * External user prompts are projected to HAPI `{role:'user', content:{type:'text'}}`
 * rows (uuid/parentUuid dropped). Agent rows keep the raw JSONL in
 * `{role:'agent', content:{type:'output', data}}`.
 *
 * Queued web prompts can land as several hub-user rows before any assistant
 * raw appears. Bind those texts FIFO to the next unclaimed `parentUuid`s on
 * raw user/assistant entries; only invent a placeholder when the hub never
 * stored matching prompt text.
 */
export function buildClaudeTranscriptLinesFromHubMessages(
    messages: readonly HubMessageForColdResume[],
    opts: ColdResumeBuildOptions
): RawJSONLines[] {
    const classified = messages.map((message) => {
        const row = classifyHubMessage(message.content)
        if (!row) return null
        if (row.kind === 'hub-user') {
            return { ...row, createdAt: message.createdAt }
        }
        return row
    })

    const lines: RawJSONLines[] = []
    const knownUuids = new Set<string>()
    let lastLeaf: string | null = null
    const pendingUsers: Array<{ text: string; createdAt?: number }> = []

    for (const row of classified) {
        if (!row) continue

        if (row.kind === 'hub-user') {
            pendingUsers.push({ text: row.text, createdAt: row.createdAt })
            continue
        }

        let data = { ...row.data }
        // Forked HAPI sessions copy the parent's raw transcript rows into the
        // child hub history, still carrying the source Claude sessionId. Keep
        // those inherited turns and rewrite them onto the resume id. Partitioning
        // /clear boundaries still needs lineage metadata (deferred).
        if (typeof data.sessionId !== 'string' || data.sessionId !== opts.sessionId) {
            data.sessionId = opts.sessionId
        }
        if (typeof data.cwd !== 'string') data.cwd = opts.cwd
        data = sanitizeStrippedImagePayloads(data)

        const parentUuid = typeof data.parentUuid === 'string' ? data.parentUuid : null
        const isMainChainTurn =
            (data.type === 'user' || data.type === 'assistant')
            && data.isSidechain !== true
        const timestampHint = typeof data.timestamp === 'string' ? data.timestamp : undefined

        if (isMainChainTurn && parentUuid && !knownUuids.has(parentUuid)) {
            // Local / first-turn remote: recover the missing user uuid from parentUuid.
            const pending = pendingUsers.shift()
            lines.push(synthesizeUser({
                uuid: parentUuid,
                parentUuid: lastLeaf,
                text: pending?.text ?? PLACEHOLDER_TEXT,
                sessionId: opts.sessionId,
                cwd: opts.cwd,
                createdAt: pending?.createdAt,
                timestampHint
            }))
            knownUuids.add(parentUuid)
            lastLeaf = parentUuid
        } else if (
            data.type === 'assistant'
            && data.isSidechain !== true
            && pendingUsers.length > 0
        ) {
            // Later remote turns: converter parents assistants onto the previous
            // assistant (parent already known), so dangling-parent recovery never
            // fires. Bridge each pending hub prompt and reparent this assistant.
            const pending = pendingUsers.shift()!
            const userUuid = randomUUID()
            lines.push(synthesizeUser({
                uuid: userUuid,
                parentUuid: lastLeaf,
                text: pending.text,
                sessionId: opts.sessionId,
                cwd: opts.cwd,
                createdAt: pending.createdAt,
                timestampHint
            }))
            knownUuids.add(userUuid)
            lastLeaf = userUuid
            data.parentUuid = userUuid
        }

        lines.push(data as RawJSONLines)
        const uuid = leafUuid(data)
        if (uuid) {
            knownUuids.add(uuid)
            if (isMainChainTurn) {
                lastLeaf = uuid
            }
        }
    }

    // Trailing unanswered hub prompts have no native parentUuid to recover.
    // Emitting random uuids would not attach to Claude's chain, so leave them
    // out rather than invent a dead branch.

    return lines
}

export type FetchCliMessagesPage = (afterSeq: number, limit: number) => Promise<HubMessageForColdResume[]>

function throwIfAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
        const reason = signal.reason
        throw reason instanceof Error ? reason : new Error('cold-resume reconstitution aborted')
    }
}

export async function fetchAllHubMessagesForColdResume(
    fetchPage: FetchCliMessagesPage,
    pageSize = 200,
    signal?: AbortSignal
): Promise<HubMessageForColdResume[]> {
    const all: HubMessageForColdResume[] = []
    let afterSeq = 0
    while (true) {
        throwIfAborted(signal)
        const page = await fetchPage(afterSeq, pageSize)
        throwIfAborted(signal)
        if (page.length === 0) break
        all.push(...page)
        afterSeq = page[page.length - 1]!.seq
        if (page.length < pageSize) break
    }
    return all
}

export type EnsureClaudeColdResumeResult =
    | { status: 'present' }
    | { status: 'reconstituted'; path: string; lineCount: number }
    | { status: 'unavailable'; reason: string; hubMessageCount?: number }

/**
 * When the local Claude transcript is missing, rebuild it from hub messages at
 * the path Claude Code's `--resume <id>` expects, then leave the existing
 * resume path untouched.
 */
const CLAUDE_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isClaudeSessionId(value: string): boolean {
    return CLAUDE_SESSION_ID_RE.test(value)
}

/** Create the transcript only if absent so a late writer cannot truncate a live file. */
function publishTranscriptAtomically(targetPath: string, body: string): 'wrote' | 'exists' {
    try {
        const fd = openSync(targetPath, 'wx')
        try {
            writeSync(fd, body)
            return 'wrote'
        } finally {
            closeSync(fd)
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') return 'exists'
        throw error
    }
}

export async function ensureClaudeTranscriptFromHub(opts: {
    agentSessionId: string
    workingDirectory: string
    fetchMessages: FetchCliMessagesPage
    signal?: AbortSignal
}): Promise<EnsureClaudeColdResumeResult> {
    if (!isClaudeSessionId(opts.agentSessionId)) {
        return {
            status: 'unavailable',
            reason: 'agent session id is not a Claude UUID; refusing transcript path write'
        }
    }
    if (claudeCheckSession(opts.agentSessionId, opts.workingDirectory)) {
        return { status: 'present' }
    }

    const messages = await fetchAllHubMessagesForColdResume(opts.fetchMessages, 200, opts.signal)
    throwIfAborted(opts.signal)

    // Another launch attempt may have reconstituted while we were fetching.
    if (claudeCheckSession(opts.agentSessionId, opts.workingDirectory)) {
        return { status: 'present' }
    }

    const lines = buildClaudeTranscriptLinesFromHubMessages(messages, {
        sessionId: opts.agentSessionId,
        cwd: opts.workingDirectory
    })

    if (lines.length === 0) {
        return {
            status: 'unavailable',
            reason: 'hub has no reconstitutable Claude transcript rows for this session',
            hubMessageCount: messages.length
        }
    }

    const hasUuid = lines.some((line) => typeof (line as { uuid?: unknown }).uuid === 'string')
    if (!hasUuid) {
        return {
            status: 'unavailable',
            reason: 'reconstituted transcript has no uuid-bearing rows',
            hubMessageCount: messages.length
        }
    }

    throwIfAborted(opts.signal)
    // Final race check immediately before mutating disk.
    if (claudeCheckSession(opts.agentSessionId, opts.workingDirectory)) {
        return { status: 'present' }
    }

    const projectDir = resolve(getProjectPath(opts.workingDirectory))
    mkdirSync(projectDir, { recursive: true })
    const targetPath = resolve(projectDir, `${opts.agentSessionId}.jsonl`)
    if (!targetPath.startsWith(projectDir + '/') ) {
        return {
            status: 'unavailable',
            reason: 'resolved transcript path escaped the Claude project directory'
        }
    }
    const body = lines.map((line) => JSON.stringify(line)).join('\n') + '\n'
    const published = publishTranscriptAtomically(targetPath, body)
    if (published === 'exists') {
        return { status: 'present' }
    }

    if (!claudeCheckSession(opts.agentSessionId, opts.workingDirectory)) {
        return {
            status: 'unavailable',
            reason: 'wrote transcript but Claude session check still fails',
            hubMessageCount: messages.length
        }
    }

    logger.debug(`[cold-resume] reconstituted ${lines.length} lines at ${targetPath}`)
    return { status: 'reconstituted', path: targetPath, lineCount: lines.length }
}
