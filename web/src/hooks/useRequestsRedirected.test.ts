import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AuthProxyGate } from '@/api/authProxy'
import type { ApiClient } from '@/api/client'
import { useRequestsRedirected } from './useRequestsRedirected'

let visibility: DocumentVisibilityState

beforeEach(() => {
    vi.useFakeTimers()
    visibility = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
})

afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
})

it('probes every minute and when the user returns, but not in a hidden tab', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
        if (init?.redirect === 'manual') return { type: 'opaqueredirect', status: 0, ok: false }
        throw new TypeError('Failed to fetch')
    }))
    const redirectGate = new AuthProxyGate({ probeUrl: 'https://hub.example/api/features' })
    const probe = vi.spyOn(redirectGate, 'probe')
    const { result, unmount } = renderHook(() => useRequestsRedirected({ redirectGate } as unknown as ApiClient))
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
    expect(result.current).toBe(false)
    expect(probe).not.toHaveBeenCalled()

    await act(async () => { await redirectGate.fetch('/api/a').catch(() => {}) })
    expect(result.current).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
    expect(probe).toHaveBeenCalledTimes(2)

    visibility = 'hidden'
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
    expect(probe).toHaveBeenCalledTimes(2)

    visibility = 'visible'
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })))
    await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await vi.advanceTimersByTimeAsync(0)
    })
    expect(probe).toHaveBeenCalledTimes(3)
    expect(result.current).toBe(false)

    unmount()
})
