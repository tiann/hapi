import type { ApiClient } from '@/api/api'
import { logger } from '@/ui/logger'
import { claudeCheckSession } from './utils/claudeCheckSession'
import {
    ensureClaudeTranscriptFromHub,
    type EnsureClaudeColdResumeResult
} from './coldResumeTranscript'

/** Cap hub round-trips on the launch path so a slow/unreachable hub cannot
 *  hold agent spawn. Explicit `hapi claude --resume` uses the unbounded helper. */
export const COLD_RESUME_LAUNCH_TIMEOUT_MS = 8_000

/** Reconstitute a missing Claude transcript from hub messages via the CLI API. */
export async function ensureClaudeColdResumeFromApi(
    api: Pick<ApiClient, 'listCliSessionMessages'>,
    opts: {
        hapiSessionId: string
        agentSessionId: string
        workingDirectory: string
        signal?: AbortSignal
    }
): Promise<EnsureClaudeColdResumeResult> {
    return ensureClaudeTranscriptFromHub({
        agentSessionId: opts.agentSessionId,
        workingDirectory: opts.workingDirectory,
        signal: opts.signal,
        fetchMessages: async (afterSeq, limit) => {
            const page = await api.listCliSessionMessages(opts.hapiSessionId, {
                afterSeq,
                limit,
                signal: opts.signal
            })
            return page.map((message) => ({
                seq: message.seq,
                createdAt: message.createdAt,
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
    api: Pick<ApiClient, 'listCliSessionMessages'>
    hapiSessionId: string
    agentSessionId: string | null
    workingDirectory: string
    timeoutMs?: number
}): Promise<EnsureClaudeColdResumeResult | null> {
    if (!opts.agentSessionId) return null
    if (claudeCheckSession(opts.agentSessionId, opts.workingDirectory)) {
        return { status: 'present' }
    }
    const timeoutMs = opts.timeoutMs ?? COLD_RESUME_LAUNCH_TIMEOUT_MS
    const controller = new AbortController()
    const timer = setTimeout(() => {
        controller.abort(new Error(`cold-resume reconstitution timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    try {
        const result = await rejectWhenAborted(
            ensureClaudeColdResumeFromApi(opts.api, {
                hapiSessionId: opts.hapiSessionId,
                agentSessionId: opts.agentSessionId,
                workingDirectory: opts.workingDirectory,
                signal: controller.signal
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
        logger.debug('[cold-resume] reconstitution before launch failed; continuing without it', error)
        return {
            status: 'unavailable',
            reason: error instanceof Error ? error.message : 'unknown error'
        }
    } finally {
        clearTimeout(timer)
    }
}
