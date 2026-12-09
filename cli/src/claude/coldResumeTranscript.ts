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

type ClassifiedHubRow =
    | { kind: 'hub-user' }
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
    }

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function classifyHubMessage(content: unknown): ClassifiedHubRow | null {
    if (!isRecord(content)) return null
    const role = content.role
    const body = content.content
    const meta = isRecord(content.meta) ? content.meta : null

    if (role === 'user' && isRecord(body) && body.type === 'text' && typeof body.text === 'string') {
        if (meta?.isTranscriptEcho === true) return null
        const command = parseSpecialCommand(body.text)
        if (command.type === 'clear') return { kind: 'clear-boundary' }
        // Any other hub-projected user text is web/hub prompt recovery — #2852.
        return { kind: 'hub-user' }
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

/**
 * #2850 scope gate: terminal-only linear raw transcript rebuild.
 * Web/hub prompt reconstruction and any `/clear` in the window are #2852.
 */
export function coldResumeScopeDeclineReason(
    messages: readonly HubMessageForColdResume[]
): string | null {
    for (const message of messages) {
        const row = classifyHubMessage(message.content)
        if (!row) continue
        if (row.kind === 'clear-boundary') {
            return 'cold resume with /clear in hub history is deferred (see tiann/hapi#2852)'
        }
        if (row.kind === 'hub-user') {
            return 'web/hub prompt reconstruction is deferred (see tiann/hapi#2852)'
        }
    }
    return null
}

/**
 * Rebuild from hub-stored **agent raw** JSONL only. Parent links must already
 * resolve within that raw stream (or reconnect from a sidechain uuid onto the
 * main-chain tip). No hub-user synthesis, batches, or `/clear` handling.
 */
export function buildClaudeTranscriptLinesFromHubMessages(
    messages: readonly HubMessageForColdResume[],
    opts: ColdResumeBuildOptions
): RawJSONLines[] {
    const decline = coldResumeScopeDeclineReason(messages)
    if (decline) {
        throw new Error(decline)
    }

    const lines: RawJSONLines[] = []
    const knownUuids = new Set<string>()
    const mainChainUuids = new Set<string>()
    let lastLeaf: string | null = null

    for (const message of messages) {
        throwIfAborted(opts.signal)
        const row = classifyHubMessage(message.content)
        if (!row || row.kind !== 'raw') continue

        // Drop foreign-session raw rows (pre-clear / other native ids).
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

        if (isMainChainTurn && parentUuid && !mainChainUuids.has(parentUuid)) {
            if (knownUuids.has(parentUuid)) {
                // Parent exists only on a sidechain — reconnect to main tip.
                data.parentUuid = lastLeaf
            } else {
                // Dangling parent would need hub-user / placeholder recovery (#2852).
                throw new Error(
                    'web/hub prompt reconstruction is deferred (see tiann/hapi#2852)'
                )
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

const CLAUDE_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isClaudeSessionId(value: string): boolean {
    return CLAUDE_SESSION_ID_RE.test(value)
}

/**
 * When the local Claude transcript is missing, rebuild it from hub **raw**
 * agent rows at the path Claude Code's `--resume <id>` expects.
 */
export async function ensureClaudeTranscriptFromHub(opts: {
    agentSessionId: string
    workingDirectory: string
    fetchMessages: FetchCliMessagesPage
    signal?: AbortSignal
    /** Wall-clock deadline for launch-path soft-fail (Date.now() ms). */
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
