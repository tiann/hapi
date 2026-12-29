/**
 * Decide whether a Claude `sessionFound` id should update durable metadata.
 *
 * When HAPI asked Claude to `--resume A` and Claude reports B≠A without an
 * explicit fork, overwriting `metadata.claudeSessionId` burns the last good
 * resume pointer (tiann/hapi#1933). Keep A and treat the mismatch as failure.
 */

export type ClaudeSessionFoundDecision =
    | { action: 'accept'; sessionId: string; extras?: { forkedFrom: string } }
    | {
        action: 'reject'
        requestedId: string
        reportedId: string
        reason: 'resume_mismatch'
    }

const CLAUDE_RESUME_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** True when args request a Claude resume, including `-r` / `--resume=` aliases. */
export function claudeArgsHaveResumeFlag(claudeArgs: string[] | undefined): boolean {
    if (!claudeArgs) return false
    for (const arg of claudeArgs) {
        if (arg === '--') return false
        if (arg === '--resume' || arg === '-r' || arg.startsWith('--resume=')) return true
    }
    return false
}

/** Drop one-shot `--resume` / `-r` / `--resume=` / `--fork-session` flags and their values. */
export function stripClaudeOneTimeResumeFlags(claudeArgs: string[] | undefined): string[] | undefined {
    if (!claudeArgs) return undefined
    const filtered: string[] = []
    for (let i = 0; i < claudeArgs.length; i++) {
        const arg = claudeArgs[i]!
        if (arg === '--fork-session') continue
        if (arg.startsWith('--resume=')) continue
        if (arg === '--resume' || arg === '-r') {
            if (i + 1 < claudeArgs.length) {
                const nextArg = claudeArgs[i + 1]!
                if (!nextArg.startsWith('-')) {
                    i++
                }
            }
            continue
        }
        filtered.push(arg)
    }
    return filtered.length > 0 ? filtered : undefined
}

/** Pull a UUID `--resume` / `-r` / `--resume=` value from Claude CLI args, if present. */
export function extractResumeIdFromClaudeArgs(claudeArgs: string[] | undefined): string | null {
    if (!claudeArgs) return null
    for (let i = 0; i < claudeArgs.length; i++) {
        const arg = claudeArgs[i]
        if (arg === '--') break
        let value: string | undefined
        if (arg.startsWith('--resume=')) {
            value = arg.slice('--resume='.length)
        } else if (arg === '--resume' || arg === '-r') {
            if (i + 1 >= claudeArgs.length) return null
            const nextArg = claudeArgs[i + 1]
            if (nextArg.startsWith('-')) return null
            value = nextArg
        } else {
            continue
        }
        const trimmed = value.trim()
        return CLAUDE_RESUME_UUID_RE.test(trimmed) ? trimmed : null
    }
    return null
}

/** Resume target claudeRemote passes to the SDK (sessionId wins over args). */
export function resolveClaudeRemoteResumeTarget(
    sessionId: string | null | undefined,
    claudeArgs?: string[]
): string | null {
    if (typeof sessionId === 'string' && sessionId.trim().length > 0) {
        return sessionId.trim()
    }
    return extractResumeIdFromClaudeArgs(claudeArgs)
}

/**
 * Guard id for a local launch: explicit `--resume <id>` wins; `--continue`
 * or bare `--resume` (picker / no UUID) clears the guard; otherwise use the
 * stored session id.
 */
export function resolveClaudeLocalResumeGuardId(
    sessionId: string | null | undefined,
    claudeArgs?: string[]
): string | null {
    if (claudeArgs?.includes('--continue')) {
        return null
    }
    if (claudeArgsHaveResumeFlag(claudeArgs)) {
        const fromArgs = extractResumeIdFromClaudeArgs(claudeArgs)
        // Bare `--resume` (no UUID) is user session control — do not guard
        // against a stored id the user is deliberately leaving.
        return fromArgs
    }
    if (typeof sessionId === 'string' && sessionId.trim().length > 0) {
        return sessionId.trim()
    }
    return null
}

/**
 * Initial mismatch-guard id. Matches the remote SDK resume target (sessionId
 * preferred). Launchers rearm before each spawn for local vs remote rules.
 */
export function resolveClaudeResumeGuardId(
    sessionId: string | null | undefined,
    claudeArgs?: string[]
): string | null {
    return resolveClaudeRemoteResumeTarget(sessionId, claudeArgs)
}

export function decideClaudeSessionFound(opts: {
    requestedId: string | null | undefined
    reportedId: string
    forkRequested?: boolean
}): ClaudeSessionFoundDecision {
    const requested = typeof opts.requestedId === 'string' && opts.requestedId.trim().length > 0
        ? opts.requestedId.trim()
        : null
    const reported = opts.reportedId.trim()
    if (!reported) {
        if (requested) {
            return {
                action: 'reject',
                requestedId: requested,
                reportedId: reported,
                reason: 'resume_mismatch'
            }
        }
        return { action: 'accept', sessionId: reported }
    }

    if (!requested || requested === reported) {
        return { action: 'accept', sessionId: reported }
    }

    if (opts.forkRequested) {
        return {
            action: 'accept',
            sessionId: reported,
            extras: { forkedFrom: requested }
        }
    }

    return {
        action: 'reject',
        requestedId: requested,
        reportedId: reported,
        reason: 'resume_mismatch'
    }
}
