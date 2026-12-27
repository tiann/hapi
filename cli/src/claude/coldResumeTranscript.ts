import { randomUUID } from 'node:crypto'
import {
    existsSync,
    mkdirSync,
    readFileSync
} from 'node:fs'
import { link, open, unlink } from 'node:fs/promises'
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
    signal?: AbortSignal
}

type PendingHubUser = {
    text: string
    createdAt?: number
    localId?: string | null
    /** Hub seq placed this prompt while a main-chain tool turn was still open. */
    queuedDuringOpenTool: boolean
}

type ClassifiedHubRow =
    | { kind: 'hub-user'; text: string; createdAt?: number; localId?: string | null }
    | { kind: 'clear-boundary' }
    | {
        kind: 'raw'
        data: Record<string, unknown> & {
            uuid?: string
            parentUuid?: string | null
            type?: string
            subtype?: string
            timestamp?: string
            isSidechain?: boolean
            sessionId?: string
        }
        originalSessionId: string | null
    }

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isLocalOnlyHubUserText(text: string): boolean {
    const command = parseSpecialCommand(text)
    if (command.type === 'clear') return true
    return command.type === 'plan' && !command.prompt
}

function hubUserText(content: unknown): string | null {
    if (!isRecord(content)) return null
    if (content.role !== 'user') return null
    const body = content.content
    if (!isRecord(body) || body.type !== 'text' || typeof body.text !== 'string') return null
    return body.text
}

function assistantHasToolUse(data: Record<string, unknown>): boolean {
    const message = data.message
    if (!isRecord(message) || !Array.isArray(message.content)) return false
    return message.content.some((part) => isRecord(part) && part.type === 'tool_use')
}

function isToolResultUserRow(data: Record<string, unknown>): boolean {
    if (data.type !== 'user') return false
    const message = data.message
    if (!isRecord(message) || !Array.isArray(message.content)) return false
    return message.content.some((part) => isRecord(part) && part.type === 'tool_result')
}

/** SDK / harness rows that can sit as parentUuid without being a chat turn. */
function isSdkStartupParentRow(data: Record<string, unknown>): boolean {
    if (data.type !== 'system') return false
    const subtype = data.subtype
    return subtype === 'init' || subtype === undefined || subtype === null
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

/**
 * Classify a hub message the way production stores it via sendClaudeSessionMessage:
 * external user prompts → role:user text (uuid/parentUuid discarded); agent rows →
 * role:agent output with the full raw JSONL in data.
 */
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
        // Detect /clear before dropping uninvoked queue rows (#2850 minor).
        const command = parseSpecialCommand(body.text)
        if (command.type === 'clear') return { kind: 'clear-boundary' }
        // Uninvoked queue rows are not yet part of the native chain.
        if (extras.localId && extras.invokedAt == null) return null
        if (isLocalOnlyHubUserText(body.text)) return null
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
            subtype?: string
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

const STRIPPED_IMAGE_PLACEHOLDER =
    '[hapi: image payload was stripped before hub storage and is unavailable for cold resume]'

function isStrippedImageBlock(part: unknown): boolean {
    if (!isRecord(part) || part.type !== 'image') return false
    const source = part.source
    if (!isRecord(source)) return false
    if (source.type !== 'base64') return false
    return typeof source.data !== 'string' || source.data.length === 0
}

function sanitizeStrippedImagePayloads(data: Record<string, unknown>): Record<string, unknown> {
    const message = data.message
    if (!isRecord(message) || !Array.isArray(message.content)) return data

    let changed = false
    const nextContent = message.content.map((part) => {
        if (!isRecord(part) || part.type !== 'tool_result' || !Array.isArray(part.content)) {
            return part
        }
        let partChanged = false
        const nextBlocks = part.content.map((block) => {
            if (!isStrippedImageBlock(block)) return block
            partChanged = true
            changed = true
            return { type: 'text', text: STRIPPED_IMAGE_PLACEHOLDER }
        })
        return partChanged ? { ...part, content: nextBlocks } : part
    })

    if (!changed) return data
    return {
        ...data,
        message: { ...message, content: nextContent }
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

const DEFER_BATCH = 'prompt batch / multi-pending reconstruction is deferred (see tiann/hapi#2852)'
const DEFER_AMBIGUOUS = 'ambiguous hub-user bind is deferred (see tiann/hapi#2852)'
const DEFER_TOOL_GAP =
    'hub-user bind across an open tool turn is ambiguous (see tiann/hapi#2852)'
const DEFER_SDK_PARENT =
    'SDK/system parent would absorb a dangling bind while a hub prompt is pending (see tiann/hapi#2852)'
const DEFER_FABRICATED_ID =
    'leaf-bridge without a recorded native prompt uuid is deferred (see tiann/hapi#2852)'

/**
 * Pre-flight declines that apply to the whole window. `/clear` is always out
 * (including uninvoked queued clears); hub-user rows alone are OK when each
 * bind is unambiguous (see build).
 */
export function coldResumeScopeDeclineReason(
    messages: readonly HubMessageForColdResume[]
): string | null {
    for (const message of messages) {
        const text = hubUserText(message.content)
        if (text !== null && parseSpecialCommand(text).type === 'clear') {
            return 'cold resume with /clear in hub history is deferred (see tiann/hapi#2852)'
        }
        const row = classifyHubMessage(message.content, {
            createdAt: message.createdAt,
            localId: message.localId,
            invokedAt: message.invokedAt
        })
        if (row?.kind === 'clear-boundary') {
            return 'cold resume with /clear in hub history is deferred (see tiann/hapi#2852)'
        }
    }
    return null
}

/**
 * Bind at most one pending hub-user onto a dangling parentUuid.
 * Exactly one pending → unambiguous FIFO. Zero or many → deferred (#2852).
 */
function takeUnambiguousPending(pendingUsers: PendingHubUser[]): PendingHubUser {
    if (pendingUsers.length === 0) {
        throw new Error(DEFER_AMBIGUOUS)
    }
    if (pendingUsers.length > 1) {
        throw new Error(DEFER_BATCH)
    }
    return pendingUsers.shift()!
}

/**
 * Rebuild transcript from hub history for #2850:
 * - Projected user rows admitted only when the bind is *provably* unambiguous:
 *   dangling parentUuid with exactly one pending, and no open-tool / SDK-parent
 *   alternate explanation. Leaf bridge only when the prior turn is closed and
 *   no fabricated native uuid is required.
 * - No batches, no `/clear`, no fork (fork gated in ensure).
 */
export function buildClaudeTranscriptLinesFromHubMessages(
    messages: readonly HubMessageForColdResume[],
    opts: ColdResumeBuildOptions
): RawJSONLines[] {
    const decline = coldResumeScopeDeclineReason(messages)
    if (decline) throw new Error(decline)

    const lines: RawJSONLines[] = []
    const knownUuids = new Set<string>()
    const mainChainUuids = new Set<string>()
    let lastLeaf: string | null = null
    let openToolTurn = false
    const pendingUsers: PendingHubUser[] = []

    for (const message of messages) {
        throwIfAborted(opts.signal)
        const row = classifyHubMessage(message.content, {
            createdAt: message.createdAt,
            localId: message.localId,
            invokedAt: message.invokedAt
        })
        if (!row) continue
        if (row.kind === 'clear-boundary') continue
        if (row.kind === 'hub-user') {
            pendingUsers.push({
                text: row.text,
                createdAt: row.createdAt,
                localId: row.localId,
                queuedDuringOpenTool: openToolTurn
            })
            continue
        }

        if (row.originalSessionId && row.originalSessionId !== opts.sessionId) {
            continue
        }

        let data = { ...row.data }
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

        // SDK init (and similar) can own a parentUuid without being a chat turn.
        // Track them so a later assistant parented here is not a clean dangling bind.
        if (isSdkStartupParentRow(data)) {
            const uuid = leafUuid(data)
            if (uuid) knownUuids.add(uuid)
            lines.push(data as RawJSONLines)
            continue
        }

        if (isMainChainTurn && parentUuid && !mainChainUuids.has(parentUuid)) {
            if (knownUuids.has(parentUuid)) {
                // Known but off main chain (sidechain uuid or SDK startup). With a
                // waiting hub prompt this is not an unambiguous bind — decline
                // rather than reparent and silently skip the prompt.
                if (pendingUsers.length > 0) {
                    throw new Error(DEFER_SDK_PARENT)
                }
                data.parentUuid = lastLeaf
            } else {
                const pending = takeUnambiguousPending(pendingUsers)
                lines.push(synthesizeUser({
                    uuid: parentUuid,
                    parentUuid: lastLeaf,
                    text: pending.text,
                    sessionId: opts.sessionId,
                    cwd: opts.cwd,
                    createdAt: pending.createdAt,
                    timestampHint
                }))
                knownUuids.add(parentUuid)
                mainChainUuids.add(parentUuid)
                lastLeaf = parentUuid
                openToolTurn = false
            }
        } else if (
            data.type === 'assistant'
            && data.isSidechain !== true
            && pendingUsers.length > 0
            && parentUuid === lastLeaf
        ) {
            // Remote converter parents the next assistant onto the previous leaf.
            // Only admit when that leaf cannot also be the previous turn's
            // continuation (open tool / mid-turn queue) and we are not inventing
            // a native prompt uuid for a mapped web localId.
            if (pendingUsers.length > 1) throw new Error(DEFER_BATCH)
            if (openToolTurn || pendingUsers.some((p) => p.queuedDuringOpenTool)) {
                throw new Error(DEFER_TOOL_GAP)
            }
            const pending = pendingUsers[0]!
            if (pending.localId) {
                throw new Error(DEFER_FABRICATED_ID)
            }
            pendingUsers.shift()
            const uuid = randomUUID()
            lines.push(synthesizeUser({
                uuid,
                parentUuid: lastLeaf,
                text: pending.text,
                sessionId: opts.sessionId,
                cwd: opts.cwd,
                createdAt: pending.createdAt,
                timestampHint
            }))
            knownUuids.add(uuid)
            mainChainUuids.add(uuid)
            lastLeaf = uuid
            data.parentUuid = uuid
            openToolTurn = false
        } else if (pendingUsers.length > 1) {
            throw new Error(DEFER_BATCH)
        }

        lines.push(data as RawJSONLines)
        const uuid = leafUuid(data)
        if (uuid) {
            knownUuids.add(uuid)
            if (isMainChainTurn) {
                mainChainUuids.add(uuid)
                lastLeaf = uuid
                if (data.type === 'assistant' && assistantHasToolUse(data)) {
                    openToolTurn = true
                } else if (isToolResultUserRow(data)) {
                    // Tool results continue the open turn; keep openToolTurn true
                    // until a non-tool user or a dangling/leaf bind closes it.
                    openToolTurn = true
                } else if (data.type === 'assistant') {
                    openToolTurn = false
                } else if (data.type === 'user' && !isToolResultUserRow(data)) {
                    openToolTurn = false
                }
            }
        }
    }

    if (pendingUsers.length > 0) {
        throw new Error(DEFER_AMBIGUOUS)
    }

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

async function publishTranscriptAtomically(
    targetPath: string,
    body: string,
    onProgress?: () => void
): Promise<'wrote' | 'exists' | 'unsupported'> {
    const temporaryPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`
    try {
        onProgress?.()
        const handle = await open(temporaryPath, 'wx', 0o600)
        try {
            await handle.writeFile(body, 'utf8')
        } finally {
            await handle.close()
        }
        onProgress?.()
        try {
            await link(temporaryPath, targetPath)
            return 'wrote'
        } catch (error) {
            const code = (error as NodeJS.ErrnoException)?.code
            if (code === 'EEXIST') return 'exists'
            if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'EXDEV') {
                return 'unsupported'
            }
            throw error
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') return 'exists'
        throw error
    } finally {
        try { await unlink(temporaryPath) } catch { /* ignore */ }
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

const CLAUDE_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isClaudeSessionId(value: string): boolean {
    return CLAUDE_SESSION_ID_RE.test(value)
}

export async function ensureClaudeTranscriptFromHub(opts: {
    agentSessionId: string
    workingDirectory: string
    fetchMessages: FetchCliMessagesPage
    signal?: AbortSignal
    deadlineAt?: number
}): Promise<EnsureClaudeColdResumeResult> {
    const throwIfPastDeadline = () => {
        if (opts.deadlineAt !== undefined && Date.now() >= opts.deadlineAt) {
            throw new Error('cold-resume reconstitution timed out before publish')
        }
        throwIfAborted(opts.signal)
    }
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
    throwIfPastDeadline()
    await new Promise<void>((resolve) => setImmediate(resolve))
    throwIfPastDeadline()

    if (claudeCheckSession(opts.agentSessionId, opts.workingDirectory)) {
        return { status: 'present' }
    }

    const scopeDecline = coldResumeScopeDeclineReason(messages)
    if (scopeDecline) {
        return {
            status: 'unavailable',
            reason: scopeDecline,
            hubMessageCount: messages.length
        }
    }

    let lines: RawJSONLines[]
    try {
        lines = buildClaudeTranscriptLinesFromHubMessages(messages, {
            sessionId: opts.agentSessionId,
            cwd: opts.workingDirectory,
            signal: opts.signal
        })
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message.includes('deferred (see tiann/hapi#2852)')) {
            return {
                status: 'unavailable',
                reason: message,
                hubMessageCount: messages.length
            }
        }
        throw error
    }
    throwIfPastDeadline()
    await new Promise<void>((resolve) => setImmediate(resolve))
    throwIfPastDeadline()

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

    throwIfPastDeadline()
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
    throwIfPastDeadline()
    const published = await publishTranscriptAtomically(targetPath, body, throwIfPastDeadline)
    if (published === 'unsupported') {
        return {
            status: 'unavailable',
            reason: 'filesystem cannot publish transcript without replace (no hardlink support)',
            hubMessageCount: messages.length
        }
    }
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
