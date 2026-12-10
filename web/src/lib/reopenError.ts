import { ApiError, ReopenResponseError, apiErrorMessage } from '@/api/client'

// The current Hub sends a single resume_failed code for both refusals and
// unconfirmed starts. Match only known messages from its structured response.
const UNCONFIRMED_RESUME_MESSAGES = new Set([
    'Codex resume startup is still unconfirmed',
    'operation has timed out', // Socket.IO Runner acknowledgement timeout.
    'Session failed to become active',
    'Pi resume is already in progress',
    'PTY resume is already in progress',
    'Pi resume failed and the child is still active',
    'Pi native resume timed out and the child is still active',
    'PTY resume failed and the child is still active',
    'PTY resume timed out and the child is still active',
    'PTY resume cleanup is incomplete',
    'PTY resume failed and cleanup metadata could not be cleared',
    'PTY resumed but cleanup metadata could not be cleared',
])

export function reopenErrorMessage(error: unknown, fallback: string): string {
    if (!(error instanceof ApiError) || error.code !== 'resume_failed') return fallback
    const message = apiErrorMessage(error, fallback)
    return message === error.code ? fallback : message
}

export function isReopenUnconfirmed(error: unknown): boolean {
    return error instanceof ReopenResponseError
        || error instanceof TypeError
        || (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
        || (error instanceof ApiError && (error.status === 502 || error.status === 504 || error.status === 520 || error.status === 524
            || (error.status === 503 && error.code !== 'no_machine_online')
            || (error.status === 500 && isUnconfirmedResumeFailure(error))))
}

function isUnconfirmedResumeFailure(error: ApiError): boolean {
    const message = reopenErrorMessage(error, '')
    return UNCONFIRMED_RESUME_MESSAGES.has(message)
        || message.startsWith('Unexpected spawn result: ')
        || message.startsWith('Codex startup is still unconfirmed for PID ')
        || /^Session webhook timeout for PID \d+ after \d+ms\b/.test(message)
}

export function canRetryReopen(error: unknown): boolean {
    return !(error instanceof ApiError) || error.status >= 500 || error.status === 429 || error.code === 'metadata_conflict'
}

export function reopenErrorMessageKey(error: unknown): string {
    if (error instanceof ApiError) {
        if (error.code === 'no_machine_online') return 'dialog.reopen.error.runnerOffline'
        if (error.status === 422) return 'dialog.reopen.error.missingResumeInfo'
        if (error.code === 'resume_unavailable') return 'dialog.reopen.error.unavailable'
        if (error.status === 401) return 'dialog.reopen.error.signIn'
        if (error.status === 403) return 'dialog.reopen.error.accessDenied'
        if (error.status === 404) return 'dialog.reopen.error.notFound'
        if (error.status === 429) return 'dialog.reopen.error.rateLimited'
    }
    return canRetryReopen(error) ? 'dialog.reopen.error.tryAgain' : 'dialog.reopen.error.unavailable'
}
