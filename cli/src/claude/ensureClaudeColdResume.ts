import type { ApiClient } from '@/api/api'
import { logger } from '@/ui/logger'
import { claudeCheckSession } from './utils/claudeCheckSession'
import {
    ensureClaudeTranscriptFromHub,
    type EnsureClaudeColdResumeResult
} from './coldResumeTranscript'

/** Reconstitute a missing Claude transcript from hub messages via the CLI API. */
export async function ensureClaudeColdResumeFromApi(
    api: Pick<ApiClient, 'listCliSessionMessages'>,
    opts: {
        hapiSessionId: string
        agentSessionId: string
        workingDirectory: string
    }
): Promise<EnsureClaudeColdResumeResult> {
    return ensureClaudeTranscriptFromHub({
        agentSessionId: opts.agentSessionId,
        workingDirectory: opts.workingDirectory,
        fetchMessages: async (afterSeq, limit) => {
            const page = await api.listCliSessionMessages(opts.hapiSessionId, { afterSeq, limit })
            return page.map((message) => ({
                seq: message.seq,
                createdAt: message.createdAt,
                content: message.content
            }))
        }
    })
}

/**
 * Runner/web reopen path: if the Claude transcript rotated off disk but the
 * hub still has conversation rows, print them back before `--resume` runs.
 *
 * When the hub has rows and reconstitution still fails, throw — silently
 * dropping `--resume` would open a fresh Claude conversation under the same
 * HAPI id (the #2824 failure mode). An empty hub stays soft so brand-new
 * sessions can start without a transcript.
 */
export async function maybeReconstituteClaudeTranscriptBeforeLaunch(opts: {
    api: Pick<ApiClient, 'listCliSessionMessages'>
    hapiSessionId: string
    agentSessionId: string | null
    workingDirectory: string
}): Promise<EnsureClaudeColdResumeResult | null> {
    if (!opts.agentSessionId) return null
    if (claudeCheckSession(opts.agentSessionId, opts.workingDirectory)) {
        return { status: 'present' }
    }
    const result = await ensureClaudeColdResumeFromApi(opts.api, {
        hapiSessionId: opts.hapiSessionId,
        agentSessionId: opts.agentSessionId,
        workingDirectory: opts.workingDirectory
    })
    if (result.status === 'reconstituted') {
        logger.debug(
            `[cold-resume] reconstituted ${result.lineCount} lines before launch at ${result.path}`
        )
        return result
    }
    if (result.status === 'unavailable' && (result.hubMessageCount ?? 0) > 0) {
        throw new Error(
            `Claude conversation ${opts.agentSessionId} is missing its local transcript and `
            + `could not be reconstituted from hub messages (${result.reason})`
        )
    }
    if (result.status === 'unavailable') {
        logger.debug(`[cold-resume] could not reconstitute before launch: ${result.reason}`)
    }
    return result
}
