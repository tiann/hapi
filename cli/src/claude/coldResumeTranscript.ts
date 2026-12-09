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
    /** Hub localId → native Claude user uuid (fork/rewind controls). */
    promptIdsByLocalId?: Readonly<Record<string, string>>
    signal?: AbortSignal
}

type PendingHubUser = {
    text: string
    createdAt?: number
    invokedAt?: number | null
    localId?: string | null
}

type ClassifiedHubRow =
    | { kind: 'hub-user'; text: string; createdAt?: number; invokedAt?: number | null; localId?: string | null }
    | { kind: 'clear-boundary' }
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
        createdAt?: number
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
        // localId rows stay uninvoked until the runner consumes them — skip so we
        // do not attach prompts (or treat /clear as a boundary) that never ran.
        if (extras.localId && extras.invokedAt == null) return null
        const command = parseSpecialCommand(body.text)
        if (command.type === 'clear') return { kind: 'clear-boundary' }
        if (isLocalOnlyHubUserText(body.text)) return null
        const text = formatMessageWithAttachments(body.text, attachmentPaths(body))
        if (!text) return null
        return {
            kind: 'hub-user',
            text,
            createdAt: extras.createdAt,
            invokedAt: extras.invokedAt,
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
            originalSessionId: typeof data.sessionId === 'string' ? data.sessionId : null,
            createdAt: extras.createdAt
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

/**
 * Drop pre-clear foreign-session rows using confirmed native evidence only.
 *
 * A hub `/clear` text marker alone is not enough (consumed clear that failed to
 * rotate can still parent into pre-clear uuids). Keep the prefix only when a
 * current-session main-chain turn parents into a foreign uuid. Fork inherited
 * prefixes are out of scope for slim #2850 — see #2852.
 */
function clearBoundaryStartIndex(
    classified: Array<ClassifiedHubRow | null>,
    resumeSessionId: string
): number {
    const uuidAt = (index: number): string | null => {
        const row = classified[index]
        if (!row || row.kind !== 'raw') return null
        return leafUuid(row.data)
    }
    const mainChainParentAt = (
        from: number
    ): { index: number; parentUuid: string | null } | null => {
        for (let i = from; i < classified.length; i++) {
            const row = classified[i]
            if (!row || row.kind !== 'raw') continue
            if (row.originalSessionId !== resumeSessionId) continue
            const data = row.data
            const isMainChainTurn =
                (data.type === 'user' || data.type === 'assistant')
                && data.isSidechain !== true
            if (!isMainChainTurn) continue
            return {
                index: i,
                parentUuid: typeof data.parentUuid === 'string' ? data.parentUuid : null
            }
        }
        return null
    }

    const foreignUuids = new Set<string>()
    let hasForeign = false
    let lastForeignRaw = -1
    let lastClearBoundary = -1

    for (let i = 0; i < classified.length; i++) {
        const row = classified[i]
        if (!row) continue
        if (row.kind === 'clear-boundary') {
            lastClearBoundary = i
            continue
        }
        if (row.kind !== 'raw') continue
        if (row.originalSessionId && row.originalSessionId !== resumeSessionId) {
            hasForeign = true
            lastForeignRaw = i
            const uuid = leafUuid(row.data)
            if (uuid) foreignUuids.add(uuid)
        }
    }

    if (!hasForeign) return 0

    if (lastClearBoundary >= 0) {
        const preClearUuids = new Set<string>()
        for (let i = 0; i <= lastClearBoundary; i++) {
            const uuid = uuidAt(i)
            if (uuid) preClearUuids.add(uuid)
        }
        const after = mainChainParentAt(lastClearBoundary + 1)
        // Clear failed to rotate when the next current turn still parents into
        // pre-clear history — ignore the text marker.
        if (after?.parentUuid && preClearUuids.has(after.parentUuid)) {
            // fall through to foreign-link check
        } else {
            // Skip old-session raw rows queued before /clear but stored after it
            // (launcher flushes the prior answer before dequeuing clear).
            let start = lastClearBoundary + 1
            while (start < classified.length) {
                const row = classified[start]
                if (
                    row?.kind === 'raw'
                    && row.originalSessionId
                    && row.originalSessionId !== resumeSessionId
                ) {
                    start += 1
                    continue
                }
                break
            }
            return start
        }
    }

    const first = mainChainParentAt(0)
    if (!first) return classified.length
    if (first.parentUuid && foreignUuids.has(first.parentUuid)) return 0
    return lastForeignRaw + 1
}

function mappedUuidFor(
    pending: PendingHubUser,
    promptIdsByLocalId?: Readonly<Record<string, string>>
): string | undefined {
    if (!pending.localId || !promptIdsByLocalId) return undefined
    return promptIdsByLocalId[pending.localId]
}

function pendingOrderKey(pending: PendingHubUser): number {
    return pending.invokedAt ?? pending.createdAt ?? Number.POSITIVE_INFINITY
}

function spliceIndexes(pendingUsers: PendingHubUser[], indexes: number[]): PendingHubUser[] {
    const unique = [...new Set(indexes)].sort((a, b) => a - b)
    const batch = unique.map((index) => pendingUsers[index]!)
    for (const index of [...unique].sort((a, b) => b - a)) {
        pendingUsers.splice(index, 1)
    }
    return batch
}

/**
 * Prefer native prompt mappings; expand a mapped head to same-hub-invocation
 * unmapped siblings (MessageQueue2 records only the first localId). Otherwise
 * consume the earliest pending by hub invokedAt without cross-clock sorting.
 */
function takePendingUsers(
    pendingUsers: PendingHubUser[],
    opts: {
        promptUuid: string | null
        promptIdsByLocalId?: Readonly<Record<string, string>>
    }
): { text: string; createdAt?: number; invokedAt?: number | null; uuid: string } {
    const { promptUuid, promptIdsByLocalId } = opts

    const takeMappedBatch = (targetUuid: string): PendingHubUser[] | null => {
        const mappedIndexes: number[] = []
        for (let i = 0; i < pendingUsers.length; i++) {
            if (mappedUuidFor(pendingUsers[i]!, promptIdsByLocalId) === targetUuid) {
                mappedIndexes.push(i)
            }
        }
        if (mappedIndexes.length === 0) return null
        const stamp = pendingUsers[mappedIndexes[0]!]!.invokedAt
        const batchIndexes = [...mappedIndexes]
        if (stamp != null) {
            for (let i = 0; i < pendingUsers.length; i++) {
                if (batchIndexes.includes(i)) continue
                const candidate = pendingUsers[i]!
                const mapped = mappedUuidFor(candidate, promptIdsByLocalId)
                if (mapped && mapped !== targetUuid) continue
                if (candidate.invokedAt === stamp) batchIndexes.push(i)
            }
        }
        return spliceIndexes(pendingUsers, batchIndexes)
    }

    if (promptUuid) {
        const mapped = takeMappedBatch(promptUuid)
        if (mapped) {
            return {
                text: mapped.map((item) => item.text).join('\n'),
                createdAt: mapped[0]?.createdAt,
                invokedAt: mapped[0]?.invokedAt,
                uuid: promptUuid
            }
        }
    } else if (promptIdsByLocalId) {
        let earliestMapped: { index: number; uuid: string; order: number } | null = null
        for (let i = 0; i < pendingUsers.length; i++) {
            const mapped = mappedUuidFor(pendingUsers[i]!, promptIdsByLocalId)
            if (!mapped) continue
            const order = pendingOrderKey(pendingUsers[i]!)
            if (!earliestMapped || order < earliestMapped.order) {
                earliestMapped = { index: i, uuid: mapped, order }
            }
        }
        if (earliestMapped) {
            const mapped = takeMappedBatch(earliestMapped.uuid)
            if (mapped) {
                return {
                    text: mapped.map((item) => item.text).join('\n'),
                    createdAt: mapped[0]?.createdAt,
                    invokedAt: mapped[0]?.invokedAt,
                    uuid: earliestMapped.uuid
                }
            }
        }
    }

    if (pendingUsers.length === 0) {
        return { text: PLACEHOLDER_TEXT, uuid: promptUuid ?? randomUUID() }
    }

    let earliestIndex = 0
    for (let i = 1; i < pendingUsers.length; i++) {
        if (pendingOrderKey(pendingUsers[i]!) < pendingOrderKey(pendingUsers[earliestIndex]!)) {
            earliestIndex = i
        }
    }
    const chosen = pendingUsers.splice(earliestIndex, 1)[0]!
    return {
        text: chosen.text,
        createdAt: chosen.createdAt,
        invokedAt: chosen.invokedAt,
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
 * raw appears. Bind those texts to unclaimed `parentUuid`s using hub invocation
 * order and conversationHistoryEntryIds; MessageQueue2 siblings share the first
 * mapped uuid plus the hub's shared invokedAt stamp.
 */
export function buildClaudeTranscriptLinesFromHubMessages(
    messages: readonly HubMessageForColdResume[],
    opts: ColdResumeBuildOptions
): RawJSONLines[] {
    // Keep hub seq order so runner-stamped agent rows are not sorted against
    // hub-stamped invokedAt clocks. Prompt ordering uses invokedAt only when
    // choosing among pending hub-user rows.
    const classified = messages.map((message) => classifyHubMessage(message.content, {
        createdAt: message.createdAt,
        localId: message.localId,
        invokedAt: message.invokedAt
    }))

    const dropBefore = clearBoundaryStartIndex(classified, opts.sessionId)
    const lines: RawJSONLines[] = []
    const knownUuids = new Set<string>()
    const mainChainUuids = new Set<string>()
    let lastLeaf: string | null = null
    /** Hub invokedAt of the user turn currently open — never runner createdAt. */
    let turnInvokedAt: number | null = null
    const pendingUsers: PendingHubUser[] = []

    for (let index = dropBefore; index < classified.length; index++) {
        throwIfAborted(opts.signal)
        const row = classified[index]
        if (!row) continue

        if (row.kind === 'clear-boundary') continue
        if (row.kind === 'hub-user') {
            pendingUsers.push({
                text: row.text,
                createdAt: row.createdAt,
                invokedAt: row.invokedAt,
                localId: row.localId
            })
            continue
        }

        let data = { ...row.data }
        // Foreign-session rows retained by clearBoundaryStartIndex (linked into
        // the current conversation) are rewritten onto the resume id.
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

        if (isMainChainTurn && parentUuid && !mainChainUuids.has(parentUuid)) {
            if (knownUuids.has(parentUuid)) {
                // Parent exists only on a sidechain — reconnect to main tip.
                data.parentUuid = lastLeaf
            } else {
                const hasExactMapped = pendingUsers.some(
                    (pending) => mappedUuidFor(pending, opts.promptIdsByLocalId) === parentUuid
                )
                const unmappedPending = pendingUsers.filter(
                    (pending) => !mappedUuidFor(pending, opts.promptIdsByLocalId)
                )
                if (!hasExactMapped && unmappedPending.length === 0) {
                    // Filtered SDK init parent: restore the earliest mapped prompt
                    // for this turn and reparent. Later mapped prompts (queued
                    // mid-turn) stay deferred via turnInvokedAt.
                    const turnEligible = pendingUsers.filter((pending) => {
                        if (!mappedUuidFor(pending, opts.promptIdsByLocalId)) return false
                        if (lastLeaf == null || turnInvokedAt == null) return true
                        return pending.invokedAt == null || pending.invokedAt <= turnInvokedAt
                    })
                    if (turnEligible.length === 0) {
                        lines.push(synthesizeUser({
                            uuid: parentUuid,
                            parentUuid: lastLeaf,
                            text: PLACEHOLDER_TEXT,
                            sessionId: opts.sessionId,
                            cwd: opts.cwd,
                            timestampHint
                        }))
                        knownUuids.add(parentUuid)
                        mainChainUuids.add(parentUuid)
                        lastLeaf = parentUuid
                        turnInvokedAt = null
                    } else {
                        const held = pendingUsers.filter((pending) => !turnEligible.includes(pending))
                        pendingUsers.length = 0
                        pendingUsers.push(...turnEligible)
                        const pending = takePendingUsers(pendingUsers, {
                            promptUuid: null,
                            promptIdsByLocalId: opts.promptIdsByLocalId
                        })
                        pendingUsers.push(...held)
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
                        mainChainUuids.add(pending.uuid)
                        lastLeaf = pending.uuid
                        turnInvokedAt = pending.invokedAt ?? turnInvokedAt
                        data.parentUuid = pending.uuid
                    }
                } else {
                    // Bind pending text to the dangling parentUuid (exact map or FIFO).
                    const pending = takePendingUsers(pendingUsers, {
                        promptUuid: parentUuid,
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
                    mainChainUuids.add(pending.uuid)
                    lastLeaf = pending.uuid
                    turnInvokedAt = pending.invokedAt ?? null
                }
            }
        } else if (
            data.type === 'assistant'
            && data.isSidechain !== true
            && pendingUsers.length > 0
            && parentUuid === lastLeaf
        ) {
            // Remote converter parents the next assistant onto the previous
            // leaf. Bridge using hub invokedAt vs this turn only — never the
            // runner-stamped agent createdAt (#2852 owns deeper clock work).
            const deferred = pendingUsers.filter((pending) =>
                pending.invokedAt != null
                && turnInvokedAt != null
                && pending.invokedAt > turnInvokedAt
            )
            const eligible = pendingUsers.filter((pending) => !deferred.includes(pending))
            if (eligible.length > 0) {
                pendingUsers.length = 0
                pendingUsers.push(...eligible)
                const pending = takePendingUsers(pendingUsers, {
                    promptUuid: null,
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
                mainChainUuids.add(pending.uuid)
                lastLeaf = pending.uuid
                turnInvokedAt = pending.invokedAt ?? turnInvokedAt
                data.parentUuid = pending.uuid
                pendingUsers.push(...deferred)
            }
        }

        lines.push(data as RawJSONLines)
        const uuid = leafUuid(data)
        if (uuid) {
            knownUuids.add(uuid)
            if (isMainChainTurn) {
                mainChainUuids.add(uuid)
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
 * Publish only after the full body is on disk. Async temp write + hardlink
 * (EEXIST = someone else won) so the launch AbortSignal can land during I/O.
 * Filesystems without hardlinks return unsupported rather than replacing.
 */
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

export async function ensureClaudeTranscriptFromHub(opts: {
    agentSessionId: string
    workingDirectory: string
    fetchMessages: FetchCliMessagesPage
    signal?: AbortSignal
    /** Wall-clock deadline for launch-path soft-fail (Date.now() ms). */
    deadlineAt?: number
    promptIdsByLocalId?: Readonly<Record<string, string>>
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
    // Yield so an expired launch AbortSignal can land before the sync build.
    await new Promise<void>((resolve) => setImmediate(resolve))
    throwIfPastDeadline()

    // Another launch attempt may have reconstituted while we were fetching.
    if (claudeCheckSession(opts.agentSessionId, opts.workingDirectory)) {
        return { status: 'present' }
    }

    const lines = buildClaudeTranscriptLinesFromHubMessages(messages, {
        sessionId: opts.agentSessionId,
        cwd: opts.workingDirectory,
        promptIdsByLocalId: opts.promptIdsByLocalId,
        signal: opts.signal
    })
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
