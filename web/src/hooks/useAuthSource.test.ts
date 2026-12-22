import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useAuthSource } from './useAuthSource'

const BASE = 'https://hub.example.com'
const TOKEN_KEY = `hapi_access_token::${BASE}`
const PASSKEY_KEY = `hapi_passkey_session::${BASE}`

describe('useAuthSource passkey sessions', () => {
    beforeEach(() => localStorage.clear())
    afterEach(() => localStorage.clear())

    it('restores a stored passkey session when no access token is stored', () => {
        localStorage.setItem(PASSKEY_KEY, 'pk-session')
        const { result } = renderHook(() => useAuthSource(BASE))
        expect(result.current.authSource).toEqual({ type: 'passkey', session: 'pk-session' })
    })

    it('replaces a stale access token so it cannot shadow the passkey session', () => {
        localStorage.setItem(TOKEN_KEY, 'stale-token')
        const { result } = renderHook(() => useAuthSource(BASE))
        expect(result.current.authSource).toEqual({ type: 'accessToken', token: 'stale-token' })

        act(() => result.current.setPasskeySession('pk-session'))
        expect(result.current.authSource).toEqual({ type: 'passkey', session: 'pk-session' })
        expect(localStorage.getItem(TOKEN_KEY)).toBeNull()
        expect(localStorage.getItem(PASSKEY_KEY)).toBe('pk-session')

        act(() => result.current.setAccessToken('fresh-token'))
        expect(localStorage.getItem(PASSKEY_KEY)).toBeNull()

        act(() => result.current.clearAuth())
        expect(result.current.authSource).toBeNull()
        expect(localStorage.getItem(TOKEN_KEY)).toBeNull()
    })

    it('reads token from URL fragment and prefers fragment over query parameter', () => {
        const originalUrl = window.location.href
        window.history.replaceState(null, '', '/?token=from-query#hub=https%3A%2F%2Fhub.example.com&token=from-fragment')
        const { result, unmount } = renderHook(() => useAuthSource(BASE))
        try {
            expect(result.current.authSource).toEqual({ type: 'accessToken', token: 'from-fragment' })
            expect(localStorage.getItem(TOKEN_KEY)).toBe('from-fragment')
        } finally {
            unmount()
            window.history.replaceState(null, '', originalUrl)
        }
    })

    it('falls back to query token when fragment carries an unrelated anchor', () => {
        const originalUrl = window.location.href
        window.history.replaceState(null, '', '/?token=from-query#section')
        const { result, unmount } = renderHook(() => useAuthSource(BASE))
        try {
            expect(result.current.authSource).toEqual({ type: 'accessToken', token: 'from-query' })
        } finally {
            unmount()
            window.history.replaceState(null, '', originalUrl)
        }
    })

    it('uses only the destination credential after sign-out, ignoring old URL and late SDK data', () => {
        const originalUrl = window.location.href
        const originalTelegram = Object.getOwnPropertyDescriptor(window, 'Telegram')
        window.history.replaceState(null, '', '?token=fixture-original')
        const { result, rerender, unmount } = renderHook(({ hub }) => useAuthSource(hub), { initialProps: { hub: BASE } })
        try {
            expect(result.current.authSource).toEqual({ type: 'accessToken', token: 'fixture-original' })
            act(() => result.current.clearAuth())
            const other = 'https://other.example.com'
            localStorage.setItem(`hapi_passkey_session::${other}`, 'other-session')
            Object.defineProperty(window, 'Telegram', { value: { WebApp: { initData: 'late-original-launch' } }, configurable: true })
            rerender({ hub: other })
            expect(result.current.authSource).toEqual({ type: 'passkey', session: 'other-session' })
            expect(localStorage.getItem(`hapi_access_token::${other}`)).toBeNull()
        } finally {
            unmount()
            window.history.replaceState(null, '', originalUrl)
            if (originalTelegram) Object.defineProperty(window, 'Telegram', originalTelegram)
            else Reflect.deleteProperty(window, 'Telegram')
        }
    })

    it('does not restart Telegram polling after explicit sign-out', () => {
        vi.useFakeTimers()
        const originalUrl = window.location.href
        const originalTelegram = Object.getOwnPropertyDescriptor(window, 'Telegram')
        window.history.replaceState(null, '', '?tgWebAppVersion=9.0')
        const { result, unmount } = renderHook(() => useAuthSource(BASE))
        try {
            expect(result.current.isLoading).toBe(true)
            act(() => result.current.clearAuth())
            Object.defineProperty(window, 'Telegram', { value: { WebApp: { initData: 'late-original-launch' } }, configurable: true })
            act(() => { vi.advanceTimersByTime(1000) })
            expect(result.current.authSource).toBeNull()
            expect(result.current.isLoading).toBe(false)
        } finally {
            unmount(); vi.useRealTimers()
            window.history.replaceState(null, '', originalUrl)
            if (originalTelegram) Object.defineProperty(window, 'Telegram', originalTelegram)
            else Reflect.deleteProperty(window, 'Telegram')
        }
    })
})

describe('useAuthSource Cloudflare Access', () => {
    beforeEach(() => localStorage.clear())
    afterEach(() => localStorage.clear())

    it('tries Cloudflare Access silently on the page origin when no credential is stored', () => {
        const { result } = renderHook(() => useAuthSource(window.location.origin))
        expect(result.current.authSource).toEqual({ type: 'cloudflareAccess' })
        expect(result.current.isLoading).toBe(false)
    })

    it('does not probe a hub on another origin, which never receives the Access cookie', () => {
        const { result } = renderHook(() => useAuthSource(BASE))
        expect(result.current.authSource).toBeNull()
        expect(result.current.isLoading).toBe(false)
    })

    it('prefers a stored access token and does not retry after sign-out', () => {
        localStorage.setItem(TOKEN_KEY, 'saved')
        const { result } = renderHook(() => useAuthSource(BASE))
        expect(result.current.authSource).toEqual({ type: 'accessToken', token: 'saved' })

        act(() => result.current.clearAuth())
        expect(result.current.authSource).toBeNull()
    })
})
