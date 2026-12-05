import { ApiError, ApiTimeoutError, apiErrorMessage } from '@/api/client'

type Translate = (key: string, params?: Record<string, string | number>) => string

/**
 * Whether the page itself gave up waiting for the request (ApiClient.request), as against the line failing
 * or the hub refusing.
 */
export function isRequestTimeout(error: unknown): error is ApiTimeoutError {
    return error instanceof ApiTimeoutError
}

/** Whether the request was cancelled by the code that made it: not a failure to explain to anyone. */
export function isRequestCancelled(error: unknown): boolean {
    // By name: what a browser rejects an aborted fetch with is a DOMException, which is not an Error everywhere.
    return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError'
}

/**
 * What to say of a request that did not get done.
 *
 * The hub's own sentence when it refused and gave one; otherwise, in the page's words: that it stopped
 * waiting, or that the server could not be reached. What fetch says of either ("Failed to fetch") is
 * for the console. A request the caller cancelled is nothing to say: the caller's own words stand.
 */
export function requestFailureMessage(error: unknown, fallback: string, t: Translate): string {
    if (isRequestCancelled(error)) return fallback
    if (isRequestTimeout(error)) {
        return t('request.noAnswer', { seconds: Math.round(error.timeoutMs / 1000) })
    }
    if (error instanceof ApiError) return apiErrorMessage(error, fallback)
    if (error instanceof TypeError) return t('request.unreachable')
    return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback
}
