import { ApiError, ReopenResponseError } from '@/api/client'

export function isReopenUnconfirmed(error: unknown): boolean {
    return error instanceof ReopenResponseError
        || error instanceof TypeError
        || (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
        || (error instanceof ApiError && (error.status === 502 || error.status === 504 || error.status === 524))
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
