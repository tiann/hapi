import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useServerUrl } from './useServerUrl'

describe('useServerUrl', () => {
    const originalUrl = window.location.href

    beforeEach(() => {
        localStorage.clear()
        window.history.replaceState(null, '', '/')
    })

    afterEach(() => {
        localStorage.clear()
        window.history.replaceState(null, '', originalUrl)
    })

    it('reads hub URL from fragment parameters and prefers fragment over query', () => {
        window.history.replaceState(
            null,
            '',
            '/?hub=https%3A%2F%2Fquery.example.com#hub=https%3A%2F%2Ffragment.example.com%2Fpath&token=secret'
        )
        const { result } = renderHook(() => useServerUrl())
        expect(result.current.serverUrl).toBe('https://fragment.example.com')
        expect(localStorage.getItem('hapi_hub_url')).toBe('https://fragment.example.com')
    })

    it('falls back to query hub parameter when fragment has no hub key', () => {
        window.history.replaceState(
            null,
            '',
            '/?hub=https%3A%2F%2Fquery.example.com#token=secret'
        )
        const { result } = renderHook(() => useServerUrl())
        expect(result.current.serverUrl).toBe('https://query.example.com')
    })
})
