import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AuthProxyGate } from '@/api/authProxy'
import type { ApiClient } from '@/api/client'
import { useRequestsRedirected } from './useRequestsRedirected'

let visibility: DocumentVisibilityState

const redirected = async (_input: unknown, init?: RequestInit) => {
    if (init?.redirect === 'manual') return { type: 'opaqueredirect', status: 0, ok: false }
    throw new TypeError('Failed to fetch')
}

function render<T>(hook: () => T) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
    return renderHook(hook, { wrapper })
}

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
    vi.stubGlobal('fetch', vi.fn(redirected))
    const redirectGate = new AuthProxyGate({ probeUrl: 'https://hub.example/api/features' })
    const probe = vi.spyOn(redirectGate, 'probe')
    const { result, unmount } = render(() => useRequestsRedirected({ redirectGate } as unknown as ApiClient))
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

it('loads what failed while requests were redirected, and nothing else', async () => {
    vi.stubGlobal('fetch', vi.fn(redirected))
    const redirectGate = new AuthProxyGate({ probeUrl: 'https://hub.example/api/features' })
    const api = { redirectGate } as unknown as ApiClient
    const other = vi.fn(async () => { throw new Error('unrelated') })
    const { result, unmount } = render(() => {
        useRequestsRedirected(api)
        useQuery({ queryKey: ['other'], queryFn: other })
        return useQuery({ queryKey: ['held'], queryFn: async () => (await redirectGate.fetch('/api/a')).status })
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    expect(result.current.isError).toBe(true)

    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
    await act(async () => {
        await redirectGate.probe()
        await vi.advanceTimersByTimeAsync(1_000)
    })
    expect(result.current.data).toBe(200)
    expect(other).toHaveBeenCalledTimes(1)

    unmount()
})
