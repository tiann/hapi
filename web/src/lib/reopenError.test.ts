import { describe, expect, it, vi } from 'vitest'
import { ApiClient, ApiError, apiErrorMessage } from '@/api/client'
import { canRetryReopen, isReopenUnconfirmed, reopenErrorMessage, reopenErrorMessageKey } from './reopenError'

describe('reopen failure feedback', () => {
    it('preserves a specific failure reason from the Hub', () => {
        const error = new ApiError('HTTP 500', 500, 'resume_failed', JSON.stringify({ error: 'Pi resume requires an upgraded runner' }))
        expect(isReopenUnconfirmed(error)).toBe(false)
        expect(reopenErrorMessage(error, 'Try again')).toBe('Pi resume requires an upgraded runner')
    })
    it('asks for sign-in instead of retry when the reopen request exhausts auth refresh', async () => {
        const response = vi.fn(async () => new Response('', { status: 401 }))
        vi.stubGlobal('fetch', response)
        try {
            const onUnauthorized = vi.fn(async () => 'refreshed-token')
            const api = new ApiClient('token', { onUnauthorized })
            const error = await api.reopenSession('archived').catch((cause: unknown) => cause)
            expect(onUnauthorized).toHaveBeenCalledOnce()
            expect(response).toHaveBeenCalledTimes(2)
            expect(reopenErrorMessageKey(error)).toBe('dialog.reopen.error.signIn')
            expect(canRetryReopen(error)).toBe(false)
            expect(apiErrorMessage(error, 'fallback')).toBe('Session expired. Please sign in again.')
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it.each([
        [new ApiError('No machine online', 503, 'no_machine_online'), 'runnerOffline', true],
        [new ApiError('No machine online', 520, 'no_machine_online'), 'runnerOffline', true],
        [new ApiError('Missing cursorSessionId', 422), 'missingResumeInfo', false],
        [new ApiError('Resume unavailable', 409, 'resume_unavailable'), 'unavailable', false],
        [new ApiError('Metadata changed', 409, 'metadata_conflict'), 'tryAgain', true],
        [new ApiError('Unauthorized', 401), 'signIn', false],
        [new ApiError('Access denied', 403), 'accessDenied', false],
        [new ApiError('Missing session', 404), 'notFound', false],
        [new ApiError('Rate limited', 429), 'rateLimited', true],
        [new ApiError('HTTP 500: {bad}', 500), 'tryAgain', true],
    ])('uses recovery copy for %s', (error, message, retry) => {
        expect(reopenErrorMessageKey(error)).toBe(`dialog.reopen.error.${message}`)
        expect(canRetryReopen(error)).toBe(retry)
        expect(isReopenUnconfirmed(error)).toBe(false)
    })

    it.each([new TypeError('Failed to fetch'), new ApiError('Bad gateway', 502), new ApiError('Service unavailable', 503), new ApiError('Gateway timeout', 504)])(
        'requires checking the session after %s', error => {
            expect(isReopenUnconfirmed(error)).toBe(true)
        },
    )
})
