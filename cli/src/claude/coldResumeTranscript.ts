import { randomUUID } from 'node:crypto'
import {
    closeSync,
    existsSync,
    linkSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    unlinkSync,
    writeSync
} from 'node:fs'
import { dirname, resolve } from 'node:path'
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
    invokedAt?: number | null
    localId?: string | null
    content: unknown
}

export type ColdResumeBuildOptions = {
    sessionId: string
    cwd: string
    /** Hub localId → native Claude user uuid (fork/rewind controls). */
    promptIdsByLocalId?: Readonly<Record<string, string>>
}

type PendingHubUser = { text: string; createdAt?: number; localId?: string | null }

type ClassifiedHubRow =
    | { kind: 'hub-user'; text: string; createdAt?: number; localId?: string | null }
    | {
        kind: 'raw'
        data: Record<string, unknown> & {
            uuid?: string
            parentUuid?: string | null
            type?: string
            timestamp?: string
            isSidechain?: boolean
            sessionId?: string
        }
        originalSessionId: string | null
    }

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

function classifyHubMessage(
    content: unknown,
    extras: { createdAt?: number; localId?: string | null; invokedAt?: number | null }
): ClassifiedHubRow | null {
    if (!isRecord(content)) return null
    const role = content.role
    const body = content.content
    const meta = isRecord(content.meta) ? content.meta : null

    if (role === 'user' && isRecord(body) && body.type === 'text' && typeof body.text === 'string') {
        if (meta?.isTranscriptEcho === true) return null
        if (isLocalOnlyHubUserText(body.text)) return null
        // localId rows stay uninvoked until the runner consumes them — skip so we
        // do not attach prompts that never reached Claude.
        if (extras.localId && extras.invokedAt == null) return null
        const text = formatMessageWithAttachments(body.text, attachmentPaths(body))
        if (!text) return null
        return {
            kind: 'hub-user',
            text,
            createdAt: extras.createdAt,
            localId: extras.localId
        }
    }

    if (role === 'agent' && isRecord(body) && body.type === 'output' && isRecord(body.data)) {
        const data = body.data as Record<string, unknown> & {
            uuid?: string
            parentUuid?: string | null
            type?: string
            timestamp?: string
            isSidechain?: boolean
            sessionId?: string
        }
        return {
            kind: 'raw',
            data,
            originalSessionId: typeof data.sessionId === 'string' ? data.sessionId : null
        }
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

function orderKey(message: HubMessageForColdResume): [number, number] {
    return [message.invokedAt ?? message.createdAt ?? 0, message.seq]
}

/** Drop pre-clear foreign-session rows; keep fork inheritance when the first
 *  current-session turn still parents into the inherited uuid set. */
function clearBoundaryStartIndex(
    classified: Array<ClassifiedHubRow | null>,
    resumeSessionId: string
): number {
    const foreignUuids = new Set<string>()
    let firstCurrent = -1
    let hasForeign = false

    for (let i = 0; i < classified.length; i++) {
        const row = classified[i]
        if (!row || row.kind !== 'raw') continue
        if (row.originalSessionId === resumeSessionId) {
            firstCurrent = i
            break
        }
        if (row.originalSessionId && row.originalSessionId !== resumeSessionId) {
            hasForeign = true
            const uuid = leafUuid(row.data)
            if (uuid) foreignUuids.add(uuid)
        }
    }

    if (!hasForeign || firstCurrent <= 0) return 0

    for (let i = firstCurrent; i < classified.length; i++) {
        const row = classified[i]
        if (!row || row.kind !== 'raw') continue
        if (row.originalSessionId !== resumeSessionId) continue
        const data = row.data
        const isMainChainTurn =
            (data.type === 'user' || data.type === 'assistant')
            && data.isSidechain !== true
        if (!isMainChainTurn) continue
        const parentUuid = typeof data.parentUuid === 'string' ? data.parentUuid : null
        if (parentUuid && foreignUuids.has(parentUuid)) {
            return 0
        }
        // Drop foreign raw rows (and their prompts) but keep hub-users that
        // arrived after the last foreign raw — those belong to the new id.
        let lastForeignRaw = -1
        for (let j = 0; j < firstCurrent; j++) {
            const prior = classified[j]
            if (
                prior?.kind === 'raw'
                && prior.originalSessionId
                && prior.originalSessionId !== resumeSessionId
            ) {
                lastForeignRaw = j
            }
        }
        return lastForeignRaw + 1
    }

    return 0
}

/** How many pending-consuming slots remain until the next hub-user row. */
function countPendingSlotsAhead(
    classified: Array<ClassifiedHubRow | null>,
    startIndex: number,
    knownUuids: Set<string>
): number {
    let slots = 0
    const known = new Set(knownUuids)
    for (let i = startIndex; i < classified.length; i++) {
        const row = classified[i]
        if (!row) continue
        if (row.kind === 'hub-user') break

        const data = row.data
        const isMainChainTurn =
            (data.type === 'user' || data.type === 'assistant')
            && data.isSidechain !== true
        if (!isMainChainTurn) {
            const uuid = leafUuid(data)
            if (uuid) known.add(uuid)
            continue
        }

        const parentUuid = typeof data.parentUuid === 'string' ? data.parentUuid : null
        if (parentUuid && !known.has(parentUuid)) {
            slots += 1
            known.add(parentUuid)
        } else if (data.type === 'assistant') {
            slots += 1
        }

        const uuid = leafUuid(data)
        if (uuid) known.add(uuid)
    }
    return Math.max(1, slots)
}

function takePendingUsers(
    pendingUsers: PendingHubUser[],
    opts: {
        promptUuid: string | null
        slotsAhead: number
        promptIdsByLocalId?: Readonly<Record<string, string>>
    }
): { text: string; createdAt?: number; uuid: string } {
    const { promptUuid, slotsAhead, promptIdsByLocalId } = opts

    if (promptUuid && promptIdsByLocalId) {
        const batchIndexes: number[] = []
        for (let i = 0; i < pendingUsers.length; i++) {
            const localId = pendingUsers[i]?.localId
            if (localId && promptIdsByLocalId[localId] === promptUuid) {
                batchIndexes.push(i)
            }
        }
        if (batchIndexes.length > 0) {
            const batch = batchIndexes.map((index) => pendingUsers[index]!)
            for (const index of [...batchIndexes].sort((a, b) => b - a)) {
                pendingUsers.splice(index, 1)
            }
            return {
                text: batch.map((item) => item.text).join('\n'),
                createdAt: batch[0]?.createdAt,
                uuid: promptUuid
            }
        }
    }

    if (!promptUuid && promptIdsByLocalId && pendingUsers[0]?.localId) {
        const mapped = promptIdsByLocalId[pendingUsers[0].localId]
        if (mapped) {
            const batch: PendingHubUser[] = []
            while (
                pendingUsers.length > 0
                && pendingUsers[0]?.localId
                && promptIdsByLocalId[pendingUsers[0].localId] === mapped
            ) {
                batch.push(pendingUsers.shift()!)
            }
            return {
                text: batch.map((item) => item.text).join('\n'),
                createdAt: batch[0]?.createdAt,
                uuid: mapped
            }
        }
    }

    const take = Math.max(1, Math.min(pendingUsers.length, pendingUsers.length - slotsAhead + 1))
    const batch = pendingUsers.splice(0, take)
    if (batch.length === 0) {
        return { text: PLACEHOLDER_TEXT, uuid: promptUuid ?? randomUUID() }
    }
    return {
        text: batch.map((item) => item.text).join('\n'),
        createdAt: batch[0]?.createdAt,
        uuid: promptUuid ?? randomUUID()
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
 * stored matching prompt text. Same-mode MessageQueue2 batches are joined when
 * `conversationHistoryEntryIds` maps them to one native uuid, or when lookahead
 * shows a single consume slot for multiple pending prompts.
 */
export function buildClaudeTranscriptLinesFromHubMessages(
    messages: readonly HubMessageForColdResume[],
    opts: ColdResumeBuildOptions
): RawJSONLines[] {
    const ordered = [...messages].sort((left, right) => {
        const [leftAt, leftSeq] = orderKey(left)
        const [rightAt, rightSeq] = orderKey(right)
        return leftAt - rightAt || leftSeq - rightSeq
    })

    const classified = ordered.map((message) => classifyHubMessage(message.content, {
        createdAt: message.createdAt,
        localId: message.localId,
        invokedAt: message.invokedAt
    }))

    const dropBefore = clearBoundaryStartIndex(classified, opts.sessionId)
    const lines: RawJSONLines[] = []
    const knownUuids = new Set<string>()
    let lastLeaf: string | null = null
    const pendingUsers: PendingHubUser[] = []

    for (let index = dropBefore; index < classified.length; index++) {
        const row = classified[index]
        if (!row) continue

        if (row.kind === 'hub-user') {
            pendingUsers.push({
                text: row.text,
                createdAt: row.createdAt,
                localId: row.localId
            })
            continue
        }

        let data = { ...row.data }
        // Forked HAPI sessions copy the parent's raw transcript rows into the
        // child hub history, still carrying the source Claude sessionId. Keep
        // those inherited turns (when clearBoundaryStartIndex retained them)
        // and rewrite them onto the resume id.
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
        const slotsAhead = countPendingSlotsAhead(classified, index, knownUuids)

        if (isMainChainTurn && parentUuid && !knownUuids.has(parentUuid)) {
            const pending = takePendingUsers(pendingUsers, {
                promptUuid: parentUuid,
                slotsAhead,
                promptIdsByLocalId: opts.promptIdsByLocalId
            })
            lines.push(synthesizeUser({
                uuid: pending.uuid,
                parentUuid: lastLeaf,
                text: pending.text,
                sessionId: opts.sessionId,
                cwd: opts.cwd,
                createdAt: pending.createdAt,
                timestampHint
            }))
            knownUuids.add(pending.uuid)
            lastLeaf = pending.uuid
        } else if (
            data.type === 'assistant'
            && data.isSidechain !== true
            && pendingUsers.length > 0
        ) {
            // Later remote turns: converter parents assistants onto the previous
            // assistant (parent already known), so dangling-parent recovery never
            // fires. Bridge each pending hub prompt and reparent this assistant.
            const pending = takePendingUsers(pendingUsers, {
                promptUuid: null,
                slotsAhead,
                promptIdsByLocalId: opts.promptIdsByLocalId
            })
            lines.push(synthesizeUser({
                uuid: pending.uuid,
                parentUuid: lastLeaf,
                text: pending.text,
                sessionId: opts.sessionId,
                cwd: opts.cwd,
                createdAt: pending.createdAt,
                timestampHint
            }))
            knownUuids.add(pending.uuid)
            lastLeaf = pending.uuid
            data.parentUuid = pending.uuid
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

/**
 * Publish only after the full body is on disk. Temp file + hardlink (EEXIST =
 * someone else won) avoids a partial wx target; rename is the Windows fallback
 * when hardlink is unavailable, still refusing to replace an existing target.
 */
function publishTranscriptAtomically(targetPath: string, body: string): 'wrote' | 'exists' {
    const temporaryPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`
    let fd: number | undefined
    try {
        fd = openSync(temporaryPath, 'wx')
        writeSync(fd, body)
        closeSync(fd)
        fd = undefined
        try {
            linkSync(temporaryPath, targetPath)
            return 'wrote'
        } catch (error) {
            const code = (error as NodeJS.ErrnoException)?.code
            if (code === 'EEXIST') return 'exists'
            // Some platforms reject file hardlinks; publish only if absent.
            if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'EXDEV') {
                if (existsSync(targetPath)) return 'exists'
                renameSync(temporaryPath, targetPath)
                return 'wrote'
            }
            throw error
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') return 'exists'
        throw error
    } finally {
        if (fd !== undefined) {
            try { closeSync(fd) } catch { /* ignore */ }
        }
        try { unlinkSync(temporaryPath) } catch { /* ignore */ }
    }
}

function transcriptPathHasUuid(targetPath: string): boolean {
    try {
        if (!existsSync(targetPath)) return false
        return readFileSync(targetPath, 'utf8').split('\n').some((line) => {
            try {
                return typeof JSON.parse(line).uuid === 'string'
            } catch {
                return false
            }
        })
    } catch {
        return false
    }
}

export async function ensureClaudeTranscriptFromHub(opts: {
    agentSessionId: string
    workingDirectory: string
    fetchMessages: FetchCliMessagesPage
    signal?: AbortSignal
    promptIdsByLocalId?: Readonly<Record<string, string>>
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
        cwd: opts.workingDirectory,
        promptIdsByLocalId: opts.promptIdsByLocalId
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
    if (dirname(targetPath) !== projectDir) {
        return {
            status: 'unavailable',
            reason: 'resolved transcript path escaped the Claude project directory'
        }
    }
    const body = lines.map((line) => JSON.stringify(line)).join('\n') + '\n'
    const published = publishTranscriptAtomically(targetPath, body)
    if (published === 'exists') {
        if (
            claudeCheckSession(opts.agentSessionId, opts.workingDirectory)
            || transcriptPathHasUuid(targetPath)
        ) {
            return { status: 'present' }
        }
        return {
            status: 'unavailable',
            reason: 'transcript path exists but is not a usable Claude session file',
            hubMessageCount: messages.length
        }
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
