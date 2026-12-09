import axios from 'axios'
import type { ApiClient } from '@/api/api'
import { logger } from '@/ui/logger'
import { claudeCheckSession } from './utils/claudeCheckSession'
import { parseClaudeResumeArgs } from './resumeIdentity'
import {
    ensureClaudeTranscriptFromHub,
    isClaudeSessionId,
    type EnsureClaudeColdResumeResult
} from './coldResumeTranscript'

/** Cap hub round-trips on the launch path so a slow/unreachable hub cannot
 *  hold agent spawn. Explicit `hapi claude --resume` uses the unbounded helper. */
export const COLD_RESUME_LAUNCH_TIMEOUT_MS = 8_000

/** Prefer the live session id; fall back to a UUID `--resume` arg (runner path). */
export function resolveColdResumeAgentSessionId(
    sessionId: string | null | undefined,
    claudeArgs?: readonly string[] | null
): string | null {
    if (typeof sessionId === 'string' && isClaudeSessionId(sessionId)) {
        return sessionId
    }
    if (!claudeArgs?.length) return null
    const parsed = parseClaudeResumeArgs(claudeArgs)
    if (parsed.request?.kind === 'explicit') {
        return parsed.request.agentSessionId
    }
    return null
}

/** Drop Axios request config/headers so bearer tokens never reach logs or CLI output. */
export function summarizeColdResumeError(
    error: unknown
): string | { message: string; code?: string; status?: number } {
    if (axios.isAxiosError(error)) {
        return {
            message: error.message,
            ...(typeof error.code === 'string' ? { code: error.code } : {}),
            ...(error.response?.status !== undefined ? { status: error.response.status } : {})
        }
    }
    return error instanceof Error ? error.message : 'unknown error'
}

async function loadColdResumeSessionHints(
    api: Pick<ApiClient, 'getSession'>,
    hapiSessionId: string,
    signal?: AbortSignal
): Promise<{
    promptIdsByLocalId?: Readonly<Record<string, string>>
    forkedFrom: boolean
}> {
    // Metadata failures must not soft-default to "no fork": a later attempt
    // would skip recovery after a truncated publish. Propagate so launch soft-
    // fail / explicit resume can retry. Fork reconstruction is #2852.
    const session = await api.getSession(hapiSessionId, { signal })
    const ids = session.metadata?.conversationHistoryEntryIds
    return {
        promptIdsByLocalId: ids && Object.keys(ids).length > 0 ? ids : undefined,
        forkedFrom: typeof session.metadata?.forkedFrom === 'string'
            && session.metadata.forkedFrom.length > 0
    }
}

/** Reconstitute a missing Claude transcript from hub messages via the CLI API. */
export async function ensureClaudeColdResumeFromApi(
    api: Pick<ApiClient, 'listCliSessionMessages' | 'getSession'>,
    opts: {
        hapiSessionId: string
        agentSessionId: string
        workingDirectory: string
        signal?: AbortSignal
        deadlineAt?: number
    }
): Promise<EnsureClaudeColdResumeResult> {
    const hints = await loadColdResumeSessionHints(api, opts.hapiSessionId, opts.signal)
    if (hints.forkedFrom) {
        // Slim #2850: fork inherited-prefix reconstruction is #2852.
        return {
            status: 'unavailable',
            reason: 'fork cold-resume reconstruction is deferred (see tiann/hapi#2852)'
        }
    }
    return ensureClaudeTranscriptFromHub({
        agentSessionId: opts.agentSessionId,
        workingDirectory: opts.workingDirectory,
        signal: opts.signal,
        deadlineAt: opts.deadlineAt,
        promptIdsByLocalId: hints.promptIdsByLocalId,
        fetchMessages: async (afterSeq, limit) => {
            const page = await api.listCliSessionMessages(opts.hapiSessionId, {
                afterSeq,
                limit,
                signal: opts.signal
            })
            return page.map((message) => ({
                seq: message.seq,
                createdAt: message.createdAt,
                invokedAt: message.invokedAt,
                localId: message.localId,
                content: message.content
            }))
        }
    })
}

function rejectWhenAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
        const reason = signal.reason
        return Promise.reject(reason instanceof Error ? reason : new Error('cold-resume reconstitution aborted'))
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => {
            const reason = signal.reason
            reject(reason instanceof Error ? reason : new Error('cold-resume reconstitution aborted'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
        promise.then(
            (value) => {
                signal.removeEventListener('abort', onAbort)
                resolve(value)
            },
            (error) => {
                signal.removeEventListener('abort', onAbort)
                reject(error)
            }
        )
    })
}

/**
 * Runner/web reopen path: if the Claude transcript rotated off disk but the
 * hub still has conversation rows, print them back before `--resume` runs.
 *
 * Failures are soft: a slow or unreachable hub must never block launch. The
 * explicit `hapi claude --resume` path calls `ensureClaudeColdResumeFromApi`
 * directly and can still hard-fail when reconstitution is required.
 *
 * Timed-out fetches are aborted so a late write cannot overwrite a transcript
 * that a later launch attempt already reconstituted and Claude is appending to.
 */
export async function maybeReconstituteClaudeTranscriptBeforeLaunch(opts: {
    api: Pick<ApiClient, 'listCliSessionMessages' | 'getSession'>
    hapiSessionId: string
    agentSessionId: string | null
    workingDirectory: string
    claudeArgs?: readonly string[] | null
    timeoutMs?: number
}): Promise<EnsureClaudeColdResumeResult | null> {
    const agentSessionId = resolveColdResumeAgentSessionId(opts.agentSessionId, opts.claudeArgs)
    if (!agentSessionId) return null
    if (claudeCheckSession(agentSessionId, opts.workingDirectory)) {
        return { status: 'present' }
    }
    const timeoutMs = opts.timeoutMs ?? COLD_RESUME_LAUNCH_TIMEOUT_MS
    const deadlineAt = Date.now() + timeoutMs
    const controller = new AbortController()
    const timer = setTimeout(() => {
        controller.abort(new Error(`cold-resume reconstitution timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    try {
        const result = await rejectWhenAborted(
            ensureClaudeColdResumeFromApi(opts.api, {
                hapiSessionId: opts.hapiSessionId,
                agentSessionId,
                workingDirectory: opts.workingDirectory,
                signal: controller.signal,
                deadlineAt
            }),
            controller.signal
        )
        if (result.status === 'reconstituted') {
            logger.debug(
                `[cold-resume] reconstituted ${result.lineCount} lines before launch at ${result.path}`
            )
        } else if (result.status === 'unavailable') {
            logger.debug(`[cold-resume] could not reconstitute before launch: ${result.reason}`)
        }
        return result
    } catch (error) {
        const safe = summarizeColdResumeError(error)
        logger.debug('[cold-resume] reconstitution before launch failed; continuing without it', safe)
        return {
            status: 'unavailable',
            reason: typeof safe === 'string' ? safe : safe.message
        }
    } finally {
        clearTimeout(timer)
    }
}
