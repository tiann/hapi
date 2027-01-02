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
    window.localStorage.clear()
    visibility = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
})

afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
})

it('probes at most every 30 seconds, and only in a visible tab', async () => {
    vi.stubGlobal('fetch', vi.fn(redirected))
    const redirectGate = new AuthProxyGate({ probeUrl: 'https://hub.example/api/features' })
    const probe = vi.spyOn(redirectGate, 'probe')
    const { result, unmount } = render(() => useRequestsRedirected({ redirectGate } as unknown as ApiClient))
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    await wait(120_000)
    expect(result.current).toBe(false)
    expect(probe).not.toHaveBeenCalled()

    await act(async () => { await redirectGate.fetch('/api/a').catch(() => {}) })
    expect(result.current).toBe(true)

    // However often the user switches between HAPI and another window
    for (let second = 0; second < 600; second += 2) {
        visibility = visibility === 'visible' ? 'hidden' : 'visible'
        document.dispatchEvent(new Event('visibilitychange'))
        window.dispatchEvent(new Event('focus'))
        await wait(2_000)
    }
    expect(probe.mock.calls.length).toBeGreaterThan(15)
    expect(probe.mock.calls.length).toBeLessThanOrEqual(20)

    probe.mockClear()
    visibility = 'hidden'
    await wait(120_000)
    expect(probe).not.toHaveBeenCalled()

    visibility = 'visible'
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Missing authorization token' }, { status: 401 })))
    await wait(1_000)
    expect(probe).toHaveBeenCalledTimes(1)
    expect(result.current).toBe(false)

    unmount()
})

it('shares the interval with other windows of the same hub and resumes in all of them', async () => {
    vi.stubGlobal('fetch', vi.fn(redirected))
    const gates = [0, 1, 2].map(() => new AuthProxyGate({ probeUrl: 'https://hub.example/api/features' }))
    const probes = gates.map(gate => vi.spyOn(gate, 'probe'))
    const windows = gates.map(redirectGate => render(() => useRequestsRedirected({ redirectGate } as unknown as ApiClient)))
    await act(async () => { await Promise.all(gates.map(gate => gate.fetch('/api/a').catch(() => {}))) })

    await act(async () => { await vi.advanceTimersByTimeAsync(600_000) })
    const total = probes.reduce((sum, probe) => sum + probe.mock.calls.length, 0)
    expect(total).toBeGreaterThan(15)
    expect(total).toBeLessThanOrEqual(20)

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Missing authorization token' }, { status: 401 })))
    await act(async () => { await vi.advanceTimersByTimeAsync(63_000) })
    expect(windows.map(({ result }) => result.current)).toEqual([false, false, false])

    for (const { unmount } of windows) unmount()
})

it('resumes in another window although the one that probes cannot renew its token', async () => {
    vi.stubGlobal('fetch', vi.fn(redirected))
    const probeUrl = 'https://hub.example/api/features'
    const gates = [new AuthProxyGate({ probeUrl, beforeResume: () => new Promise(() => {}) }), new AuthProxyGate({ probeUrl })]
    const probes = gates.map(gate => vi.spyOn(gate, 'probe'))
    const windows = gates.map(redirectGate => render(() => useRequestsRedirected({ redirectGate } as unknown as ApiClient)))
    await act(async () => { await Promise.all(gates.map(gate => gate.fetch('/api/a').catch(() => {}))) })

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Missing authorization token' }, { status: 401 })))
    await act(async () => { await vi.advanceTimersByTimeAsync(33_000) })
    expect(probes[0]).toHaveBeenCalledTimes(1)
    expect(windows.map(({ result }) => result.current)).toEqual([true, false])

    for (const { unmount } of windows) unmount()
})

it('claims a probe under a lock, so that windows cannot probe at the same time', async () => {
    const waiting: Array<() => void> = []
    const request = vi.fn((_key: string, claim: () => boolean) => new Promise<boolean>(resolve => {
        waiting.push(() => resolve(claim()))
    }))
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { locks: { request } }))
    vi.stubGlobal('fetch', vi.fn(redirected))
    const gates = [0, 1, 2].map(() => new AuthProxyGate({ probeUrl: 'https://hub.example/api/features' }))
    const probes = gates.map(gate => vi.spyOn(gate, 'probe'))
    const windows = gates.map(redirectGate => render(() => useRequestsRedirected({ redirectGate } as unknown as ApiClient)))
    await act(async () => { await Promise.all(gates.map(gate => gate.fetch('/api/a').catch(() => {}))) })

    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(waiting.length).toBeGreaterThanOrEqual(3)
    const sent = () => probes.reduce((sum, probe) => sum + probe.mock.calls.length, 0)
    expect(sent()).toBe(0)
    await act(async () => { for (const grant of waiting) grant() })
    expect(sent()).toBe(1)

    for (const { unmount } of windows) unmount()
})

it('probes without a lock where the browser refuses one', async () => {
    const request = vi.fn(() => Promise.reject(new DOMException('', 'SecurityError')))
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { locks: { request } }))
    vi.stubGlobal('fetch', vi.fn(redirected))
    const redirectGate = new AuthProxyGate({ probeUrl: 'https://hub.example/api/features' })
    const probe = vi.spyOn(redirectGate, 'probe')
    const { unmount } = render(() => useRequestsRedirected({ redirectGate } as unknown as ApiClient))
    await act(async () => { await redirectGate.fetch('/api/a').catch(() => {}) })

    await act(async () => { await vi.advanceTimersByTimeAsync(31_000) })
    expect(request).toHaveBeenCalled()
    expect(probe).toHaveBeenCalledTimes(1)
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

    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/api/features')
        ? Response.json({ error: 'Missing authorization token' }, { status: 401 })
        : Response.json({})))
    await act(async () => {
        await redirectGate.probe()
        await vi.advanceTimersByTimeAsync(1_000)
    })
    expect(result.current.data).toBe(200)
    expect(other).toHaveBeenCalledTimes(1)

    unmount()
})
