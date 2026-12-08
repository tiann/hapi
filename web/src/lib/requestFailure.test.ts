import { describe, expect, it } from 'vitest'
import { en } from '@/lib/locales'
import { ApiError, ApiTimeoutError } from '@/api/client'
import { isRequestCancelled, isRequestTimeout, requestFailureMessage } from './requestFailure'

const english: Record<string, string> = en

function t(key: string, params?: Record<string, string | number>): string {
    const template = english[key]
    if (template === undefined) throw new Error(`missing key ${key}`)
    return template.replace(/\{(\w+)\}/g, (_match: string, name: string) => String(params?.[name] ?? `{${name}}`))
}

describe('requestFailureMessage', () => {
    it('says in the page\'s words, and for how long it waited, of a request it stopped waiting for', () => {
        const error = new ApiTimeoutError('DELETE', 30_000)
        expect(isRequestTimeout(error)).toBe(true)
        expect(requestFailureMessage(error, 'fallback', t)).toBe(english['request.noAnswer']?.replace('{seconds}', '30'))
    })

    it('says the server could not be reached of what fetch reports as a TypeError, not fetch\'s own words', () => {
        expect(requestFailureMessage(new TypeError('Failed to fetch'), 'fallback', t)).toBe(english['request.unreachable'])
    })

    it('keeps the hub\'s own sentence when it refused', () => {
        const body = JSON.stringify({ error: 'Session is not connected to the hub, so the answer cannot be delivered.', code: 'rpc_target_missing' })
        const refused = new ApiError(`HTTP 503 Service Unavailable: ${body}`, 503, 'rpc_target_missing', body)
        expect(requestFailureMessage(refused, 'fallback', t)).toBe('Session is not connected to the hub, so the answer cannot be delivered.')
    })

    it('says nothing of a request the caller cancelled', () => {
        const cancelled = new DOMException('Aborted', 'AbortError')
        expect(isRequestCancelled(cancelled)).toBe(true)
        expect(requestFailureMessage(cancelled, 'fallback', t)).toBe('fallback')
    })

    it('keeps what other errors say of themselves, and the fallback when they say nothing', () => {
        expect(requestFailureMessage(new Error('Session expired. Please sign in again.'), 'fallback', t)).toBe('Session expired. Please sign in again.')
        expect(requestFailureMessage(undefined, 'fallback', t)).toBe('fallback')
    })
})
