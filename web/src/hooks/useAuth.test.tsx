import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AUTH_PROXY_REDIRECT_MESSAGE, AuthProxyRedirectError } from '@/api/authProxy'

// Mock the network layer so we can drive token refreshes deterministically.
// The real ApiClient reads the live token via `getToken`, so the mock records the
// constructor options (including onUnauthorized) and hands out incrementing tokens.
const h = vi.hoisted(() => {
    let idSeq = 0
    let authCount = 0
    let authenticateImpl: ((count: number, signal?: AbortSignal) => Promise<{ token: string; user: { id: string } }>) | null = null
    class MockApiClient {
        token: string
        options: { getToken?: () => string | null; onUnauthorized?: () => unknown; baseUrl?: string } | undefined
        readonly id: number
        constructor(token: string, options?: MockApiClient['options']) {
            this.token = token
            this.options = options
            this.id = ++idSeq
        }
        async authenticate(_payload?: unknown, options?: { signal?: AbortSignal }): Promise<{ token: string; user: { id: string } }> {
            authCount += 1
            if (authenticateImpl) {
                return authenticateImpl(authCount, options?.signal)
            }
            return { token: `token-${authCount}`, user: { id: 'u1' } }
        }
        async authenticateWithCloudflare(options?: { signal?: AbortSignal }): Promise<{ token: string; user: { id: string } }> {
            authCount += 1
            if (authenticateImpl) {
                return authenticateImpl(authCount, options?.signal)
            }
            return { token: `cf-token-${authCount}`, user: { id: 'u1' } }
        }
        async getAuthMethods(): Promise<{ cloudflareAccess: boolean }> {
            return { cloudflareAccess: true }
        }
    }
    class MockApiError extends Error {
        status: number
        code?: string
        constructor(message: string, status = 401, code?: string) {
            super(message)
            this.status = status
            this.code = code
        }
    }
    return {
        MockApiClient,
        MockApiError,
        getAuthCount: () => authCount,
        resetAuth: () => {
            authCount = 0
            authenticateImpl = null
        },
        setAuthenticateImpl: (
            impl: ((count: number, signal?: AbortSignal) => Promise<{ token: string; user: { id: string } }>) | null
        ) => {
            authenticateImpl = impl
        }
    }
})

vi.mock('@/api/client', () => ({ ApiClient: h.MockApiClient, ApiError: h.MockApiError }))

// Imported after the mock is registered (vi.mock is hoisted).
import { useAuth } from '@/hooks/useAuth'

type ApiWithOptions = {
    id: number
    options?: { getToken?: () => string | null; onUnauthorized?: () => unknown }
}

function fakeJwt(payload: Record<string, unknown>): string {
    const encode = (value: unknown) => btoa(JSON.stringify(value))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')
    return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}.signature`
}

function makeJwtWithExp(expSeconds: number): string {
    const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')
    const payload = btoa(JSON.stringify({ exp: expSeconds }))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')
    return `${header}.${payload}.sig`
}

async function flushMicrotasks(): Promise<void> {
    await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
    })
}

beforeEach(() => {
    h.resetAuth()
})

afterEach(() => {
    vi.useRealTimers()
    h.resetAuth()
})

describe('useAuth — api identity stability across token refresh (issue #927)', () => {
    it('keeps the same ApiClient instance when the token refreshes', async () => {
        // Stable authSource reference, exactly like the real caller (useAuthSource holds it in
        // useState). This isolates the bug under test: a *token* refresh, not a source change.
        const authSource = { type: 'accessToken' as const, token: 'seed' }
        const { result } = renderHook(() => useAuth(authSource, 'http://hub.test'))

        // Initial authenticate resolves and sets the first token.
        await waitFor(() => expect(result.current.api).not.toBeNull())
        const api1 = result.current.api as unknown as ApiWithOptions
        const token1 = result.current.token
        expect(token1).toBe('token-1')

        // Drive the exact real-world trigger: a 401 invokes onUnauthorized,
        // which force-refreshes the token (this is what the flaky remote network does).
        await act(async () => {
            await api1.options?.onUnauthorized?.()
        })

        // The token did advance...
        expect(result.current.token).toBe('token-2')
        expect(result.current.token).not.toBe(token1)

        // ...but recreating the client was unnecessary: the OLD instance already serves
        // the fresh token via getToken, so nothing downstream needed a new `api` reference.
        expect(api1.options?.getToken?.()).toBe(result.current.token)

        // DESIRED: `api` stays referentially stable across a refresh, so effects keyed on
        // `api` (VoiceBackendSession `[props.api]`, GeneratedImageCard `[ctx.api, ...]`) do
        // NOT re-run / remount. On current code `api` is rebuilt because `token` is a useMemo
        // dep, which drives the Voice-remount spam + per-image refetch storm. This fails today.
        expect(result.current.api).toBe(api1 as unknown as typeof result.current.api)
    })

    it('uses the Cloudflare GET for initial auth and every refresh when the source is active', async () => {
        const authSource = { type: 'cloudflareAccess' as const }
        const { result } = renderHook(() => useAuth(authSource, 'http://hub.test'))

        await waitFor(() => expect(result.current.api).not.toBeNull())
        const api1 = result.current.api as unknown as ApiWithOptions
        const token1 = result.current.token
        expect(token1).toMatch(/^cf-token-\d+$/)

        // A 401-driven refresh must also use the Cloudflare GET, not the POST.
        await act(async () => {
            await api1.options?.onUnauthorized?.()
        })
        expect(result.current.token).toMatch(/^cf-token-\d+$/)
        expect(result.current.token).not.toBe(token1)
        expect(api1.options?.getToken?.()).toBe(result.current.token)
        expect(result.current.api).toBe(api1 as unknown as typeof result.current.api)
    })

    it('surfaces Cloudflare auth failures as errors without clearing the source', async () => {
        const { MockApiClient: MockClient, MockApiError: MockError } = h
        const spy = vi.spyOn(MockClient.prototype, 'authenticateWithCloudflare')
            .mockRejectedValue(new MockError('Auth failed: HTTP 401', 401))
        try {
            const authSource = { type: 'cloudflareAccess' as const }
            const { result } = renderHook(() => useAuth(authSource, 'http://hub.test'))

            await waitFor(() => expect(result.current.error).toBe('Auth failed: HTTP 401'))
            expect(result.current.token).toBeNull()
            expect(result.current.isLoading).toBe(false)
        } finally {
            spy.mockRestore()
        }
    })

    it('bounds scheduled Cloudflare refreshes to 15s with fixed-exp changing tokens', async () => {
        vi.useFakeTimers()
        try {
            const { MockApiClient: MockClient } = h
            let cfCalls = 0
            const seenTokens: string[] = []
            const spy = vi.spyOn(MockClient.prototype, 'authenticateWithCloudflare')
                .mockImplementation(async () => {
                    cfCalls += 1
                    const exp = Math.floor(Date.now() / 1000) + 30
                    const token = fakeJwt({ uid: 1, ns: 'default', authMethod: 'cloudflareAccess', exp })
                    seenTokens.push(token)
                    return { token, user: { id: 'u1' } }
                })

            const authSource = { type: 'cloudflareAccess' as const }
            const { result } = renderHook(() => useAuth(authSource, 'http://hub.test'))

            await act(async () => {
                await vi.advanceTimersByTimeAsync(0)
            })
            expect(cfCalls).toBe(1)
            expect(result.current.token).toBe(seenTokens[0])

            // No scheduled refresh may fire before the 15s floor.
            await act(async () => {
                await vi.advanceTimersByTimeAsync(14_000)
            })
            expect(cfCalls).toBe(1)

            // Exactly one refresh per 15s window, each with a changed token.
            await act(async () => {
                await vi.advanceTimersByTimeAsync(1_000)
            })
            expect(cfCalls).toBe(2)
            expect(result.current.token).toBe(seenTokens[1])
            expect(result.current.token).not.toBe(seenTokens[0])

            await act(async () => {
                await vi.advanceTimersByTimeAsync(14_000)
            })
            expect(cfCalls).toBe(2)

            await act(async () => {
                await vi.advanceTimersByTimeAsync(1_000)
            })
            expect(cfCalls).toBe(3)
            expect(result.current.token).toBe(seenTokens[2])

            spy.mockRestore()
        } finally {
            vi.useRealTimers()
        }
    })

    it('keeps legacy scheduling immediate for short-lived tokens', async () => {
        vi.useFakeTimers()
        try {
            const { MockApiClient: MockClient } = h
            let authCalls = 0
            const spy = vi.spyOn(MockClient.prototype, 'authenticate')
                .mockImplementation(async () => {
                    authCalls += 1
                    const exp = Math.floor(Date.now() / 1000) + 30
                    return { token: fakeJwt({ uid: 1, ns: 'default', exp }), user: { id: 'u1' } }
                })

            const authSource = { type: 'accessToken' as const, token: 'seed' }
            renderHook(() => useAuth(authSource, 'http://hub.test'))

            await act(async () => {
                await vi.advanceTimersByTimeAsync(0)
            })
            expect(authCalls).toBe(1)

            // Legacy tokens keep the original exp-60s schedule with no floor:
            // a 30s-exp token refreshes as soon as the zero-delay timer fires.
            await act(async () => {
                await vi.advanceTimersByTimeAsync(1_000)
            })
            expect(authCalls).toBe(2)

            spy.mockRestore()
        } finally {
            vi.useRealTimers()
        }
    })
})

describe('useAuth — Cloudflare revocation, transient errors, and retry', () => {
    it('clears token and sets error immediately on mid-session 401 before expMs', async () => {
        const { MockApiClient: MockClient, MockApiError: MockError } = h
        const exp = Math.floor(Date.now() / 1000) + 3600
        const jwt = fakeJwt({ uid: 1, ns: 'default', authMethod: 'cloudflareAccess', cfAccessSub: 'sub-1', cfAccessEmail: 'alice@example.com', exp })
        const spy = vi.spyOn(MockClient.prototype, 'authenticateWithCloudflare')
            .mockResolvedValueOnce({ token: jwt, user: { id: 'u1' } })
            .mockRejectedValueOnce(new MockError('Auth failed: HTTP 401', 401))

        const onRetire = vi.fn()
        try {
            const authSource = { type: 'cloudflareAccess' as const }
            const { result } = renderHook(() => useAuth(authSource, 'http://hub.test', { onRetire }))

            await waitFor(() => expect(result.current.token).toBe(jwt))
            const api1 = result.current.api as unknown as ApiWithOptions

            await act(async () => {
                await api1.options?.onUnauthorized?.()
            })

            expect(result.current.token).toBeNull()
            expect(result.current.user).toBeNull()
            expect(result.current.api).toBeNull()
            expect(result.current.error).toBe('Auth failed: HTTP 401')
            expect(onRetire.mock.calls[0][0]).toMatchObject({ reason: 'rejected', hubAnswer: true })
        } finally {
            spy.mockRestore()
        }
    })

    it('retires the tab on a gateway 400 without presenting it as the hub refusing the credential', async () => {
        const { MockApiClient: MockClient, MockApiError: MockError } = h
        const exp = Math.floor(Date.now() / 1000) + 3600
        const jwt = fakeJwt({ uid: 1, ns: 'default', authMethod: 'cloudflareAccess', cfAccessSub: 'sub-1', cfAccessEmail: 'alice@example.com', exp })
        const spy = vi.spyOn(MockClient.prototype, 'authenticateWithCloudflare')
            .mockResolvedValueOnce({ token: jwt, user: { id: 'u1' } })
            .mockRejectedValueOnce(new MockError('Auth failed: HTTP 400', 400))
        const onRetire = vi.fn()
        try {
            const authSource = { type: 'cloudflareAccess' as const }
            const { result } = renderHook(() => useAuth(authSource, 'http://hub.test', { onRetire }))
            await waitFor(() => expect(result.current.token).toBe(jwt))
            const api1 = result.current.api as unknown as ApiWithOptions
            await act(async () => { await api1.options?.onUnauthorized?.() })

            expect(result.current.token).toBeNull()
            expect(onRetire.mock.calls[0][0]).toMatchObject({ reason: 'rejected', hubAnswer: false })
        } finally {
            spy.mockRestore()
        }
    })

    it('clears token and sets error immediately on mid-session 403 before expMs', async () => {
        const { MockApiClient: MockClient, MockApiError: MockError } = h
        const exp = Math.floor(Date.now() / 1000) + 3600
        const jwt = fakeJwt({ uid: 1, ns: 'default', authMethod: 'cloudflareAccess', cfAccessSub: 'sub-1', cfAccessEmail: 'alice@example.com', exp })
        const spy = vi.spyOn(MockClient.prototype, 'authenticateWithCloudflare')
            .mockResolvedValueOnce({ token: jwt, user: { id: 'u1' } })
            .mockRejectedValueOnce(new MockError('Auth failed: HTTP 403', 403))

        try {
            const authSource = { type: 'cloudflareAccess' as const }
            const { result } = renderHook(() => useAuth(authSource, 'http://hub.test'))

            await waitFor(() => expect(result.current.token).toBe(jwt))
            const api1 = result.current.api as unknown as ApiWithOptions

            await act(async () => {
                await api1.options?.onUnauthorized?.()
            })

            expect(result.current.token).toBeNull()
            expect(result.current.user).toBeNull()
            expect(result.current.api).toBeNull()
            expect(result.current.error).toBe('Auth failed: HTTP 403')
        } finally {
            spy.mockRestore()
        }
    })

    it('keeps valid token on transient 503 during refresh before expMs', async () => {
        const { MockApiClient: MockClient, MockApiError: MockError } = h
        const exp = Math.floor(Date.now() / 1000) + 3600
        const jwt = fakeJwt({ uid: 1, ns: 'default', authMethod: 'cloudflareAccess', cfAccessSub: 'sub-1', cfAccessEmail: 'alice@example.com', exp })
        const spy = vi.spyOn(MockClient.prototype, 'authenticateWithCloudflare')
            .mockResolvedValueOnce({ token: jwt, user: { id: 'u1' } })
            .mockRejectedValueOnce(new MockError('Auth failed: HTTP 503', 503))

        try {
            const authSource = { type: 'cloudflareAccess' as const }
            const { result } = renderHook(() => useAuth(authSource, 'http://hub.test'))

            await waitFor(() => expect(result.current.token).toBe(jwt))
            const api1 = result.current.api as unknown as ApiWithOptions

            await act(async () => {
                await api1.options?.onUnauthorized?.()
            })

            expect(result.current.token).toBe(jwt)
            expect(result.current.error).toBeNull()
        } finally {
            spy.mockRestore()
        }
    })

    it('clears expired token if final scheduled refresh fails transiently after expMs', async () => {
        vi.useFakeTimers()
        try {
            const { MockApiClient: MockClient, MockApiError: MockError } = h
            const nowSec = Math.floor(Date.now() / 1000)
            const jwt = fakeJwt({
                uid: 1,
                ns: 'default',
                authMethod: 'cloudflareAccess',
                cfAccessSub: 'sub-1',
                cfAccessEmail: 'alice@example.com',
                exp: nowSec + 10
            })
            const spy = vi.spyOn(MockClient.prototype, 'authenticateWithCloudflare')
                .mockResolvedValueOnce({ token: jwt, user: { id: 'u1' } })
                .mockImplementationOnce(() => new Promise((_resolve, reject) => {
                    setTimeout(() => reject(new MockError('Auth failed: HTTP 503', 503)), 20_000)
                }))

            const authSource = { type: 'cloudflareAccess' as const }
            const onRetire = vi.fn()
            const { result } = renderHook(() => useAuth(authSource, 'http://hub.test', { onRetire }))

            await act(async () => {
                await vi.advanceTimersByTimeAsync(0)
            })
            expect(result.current.token).toBe(jwt)

            // Scheduled CF floor is 15s; rejection arrives at 35s (well past exp = +10s).
            await act(async () => {
                await vi.advanceTimersByTimeAsync(36_000)
            })

            expect(result.current.token).toBeNull()
            expect(result.current.error).toBe('Session expired. Please login again.')
            expect(onRetire).toHaveBeenCalledOnce()
            expect(onRetire.mock.calls[0][0]).toMatchObject({ reason: 'rejected', hubAnswer: false })
            spy.mockRestore()
        } finally {
            vi.useRealTimers()
        }
    })

    it('never revives a rejected client when the same Access account explicitly signs back in', async () => {
        const token = fakeJwt({ uid: 1, ns: 'work', authMethod: 'cloudflareAccess' })
        h.setAuthenticateImpl(async (count) => {
            if (count === 2) throw new h.MockApiError('Access denied', 403, 'Access denied')
            return { token, user: { id: 'u1' } }
        })
        const source = { type: 'cloudflareAccess' as const }
        const { result } = renderHook(() => useAuth(source, 'http://hub.test'))
        await waitFor(() => expect(result.current.api).not.toBeNull())
        const old = result.current.api as unknown as ApiWithOptions
        await act(async () => { await old.options?.onUnauthorized?.() })
        expect(result.current.token).toBeNull()
        await act(async () => { await result.current.retry() })
        expect(result.current.token).toBe(token)
        expect(old.options?.getToken?.()).toBeNull()
        expect(await old.options?.onUnauthorized?.()).toBeNull()
        expect(h.getAuthCount()).toBe(3)
    })

    it('does not let internal revalidation revive a rejected session', async () => {
        const token = fakeJwt({ uid: 1, ns: 'work', authMethod: 'cloudflareAccess' })
        h.setAuthenticateImpl(async (count) => {
            if (count === 2) throw new h.MockApiError('Access denied', 403, 'Access denied')
            return { token, user: { id: 'u1' } }
        })
        const source = { type: 'cloudflareAccess' as const }
        const { result } = renderHook(() => useAuth(source, 'http://hub.test'))
        await waitFor(() => expect(result.current.api).not.toBeNull())
        const old = result.current.api as unknown as ApiWithOptions
        await act(async () => { await old.options?.onUnauthorized?.() })
        expect(result.current.token).toBeNull()
        await act(async () => { expect(await result.current.retry({ internal: true })).toBeNull() })
        expect(result.current.token).toBeNull()
        expect(h.getAuthCount()).toBe(2)
        await act(async () => { await result.current.retry() })
        expect(result.current.token).toBe(token)
    })

    it('supports retry() after an initial Cloudflare failure and recovers when exchange succeeds', async () => {
        const { MockApiClient: MockClient, MockApiError: MockError } = h
        const exp = Math.floor(Date.now() / 1000) + 3600
        const jwt = fakeJwt({ uid: 1, ns: 'default', authMethod: 'cloudflareAccess', cfAccessSub: 'sub-1', cfAccessEmail: 'alice@example.com', exp })
        const spy = vi.spyOn(MockClient.prototype, 'authenticateWithCloudflare')
            .mockRejectedValueOnce(new MockError('Auth failed: HTTP 503', 503))
            .mockRejectedValueOnce(new MockError('Auth failed: HTTP 503', 503))
            .mockResolvedValueOnce({ token: jwt, user: { id: 'u1' } })

        try {
            const authSource = { type: 'cloudflareAccess' as const }
            const { result } = renderHook(() => useAuth(authSource, 'http://hub.test'))

            await waitFor(() => expect(result.current.error).toBe('Auth failed: HTTP 503'))
            expect(result.current.token).toBeNull()

            // Retry fails transiently with 503: must keep an error so UI does not spin forever.
            await act(async () => {
                await result.current.retry()
            })
            expect(result.current.token).toBeNull()
            expect(result.current.error).toBe('Auth failed: HTTP 503')

            // Second retry succeeds.
            await act(async () => {
                await result.current.retry()
            })
            expect(result.current.token).toBe(jwt)
            expect(result.current.error).toBeNull()
        } finally {
            spy.mockRestore()
        }
    })
})

describe('useAuth — authenticated identity change detection', () => {
    it('invokes onIdentityChange on subject or namespace switch, not on same-identity refresh', async () => {
        const { MockApiClient: MockClient } = h
        const nowSec = Math.floor(Date.now() / 1000)
        const aliceJwt1 = fakeJwt({
            uid: 1,
            ns: 'default',
            authMethod: 'cloudflareAccess',
            cfAccessSub: 'alice-sub',
            cfAccessEmail: 'alice@example.com',
            exp: nowSec + 3600
        })
        const aliceJwt2 = fakeJwt({
            uid: 1,
            ns: 'default',
            authMethod: 'cloudflareAccess',
            cfAccessSub: 'alice-sub',
            cfAccessEmail: 'alice@example.com',
            exp: nowSec + 7200
        })
        const bobJwt = fakeJwt({
            uid: 1,
            ns: 'work',
            authMethod: 'cloudflareAccess',
            cfAccessSub: 'bob-sub',
            cfAccessEmail: 'bob@example.com',
            exp: nowSec + 3600
        })
        const carolJwt = fakeJwt({
            uid: 1,
            ns: 'work',
            authMethod: 'cloudflareAccess',
            cfAccessSub: 'carol-sub',
            cfAccessEmail: 'carol@example.com',
            exp: nowSec + 3600
        })

        const spy = vi.spyOn(MockClient.prototype, 'authenticateWithCloudflare')
            .mockResolvedValueOnce({ token: aliceJwt1, user: { id: 'u1' } })
            .mockResolvedValueOnce({ token: aliceJwt2, user: { id: 'u1' } })
            .mockResolvedValueOnce({ token: bobJwt, user: { id: 'u1' } })
            .mockResolvedValueOnce({ token: carolJwt, user: { id: 'u1' } })

        const onIdentityChange = vi.fn()
        try {
            const authSource = { type: 'cloudflareAccess' as const }
            const { result } = renderHook(() => useAuth(authSource, 'http://hub.test', { onIdentityChange }))

            await waitFor(() => expect(result.current.token).toBe(aliceJwt1))
            expect(onIdentityChange).not.toHaveBeenCalled()

            const api1 = result.current.api as unknown as ApiWithOptions

            // Same identity refresh (only exp changed): must NOT trigger identity change.
            await act(async () => {
                await api1.options?.onUnauthorized?.()
            })
            expect(result.current.token).toBe(aliceJwt2)
            expect(onIdentityChange).not.toHaveBeenCalled()

            // Silent switch to Bob (different subject + namespace): triggers once.
            await act(async () => {
                expect(await api1.options?.onUnauthorized?.()).toBeNull()
            })
            expect(result.current.token).toBe(bobJwt)
            expect(onIdentityChange).toHaveBeenCalledTimes(1)
            expect(api1.options?.getToken?.()).toBeNull()
            expect(await api1.options?.onUnauthorized?.()).toBeNull()
            const bobApi = result.current.api as unknown as ApiWithOptions
            expect(bobApi.options?.getToken?.()).toBe(bobJwt)

            // Silent switch to Carol (same 'work' namespace, different subject): triggers again.
            await act(async () => {
                await bobApi.options?.onUnauthorized?.()
            })
            expect(result.current.token).toBe(carolJwt)
            expect(onIdentityChange).toHaveBeenCalledTimes(2)
        } finally {
            spy.mockRestore()
        }
    })

    it('treats Access-to-manual switch in same namespace as identity change', async () => {
        const { MockApiClient: MockClient } = h
        const nowSec = Math.floor(Date.now() / 1000)
        const accessJwt = fakeJwt({
            uid: 1,
            ns: 'default',
            authMethod: 'cloudflareAccess',
            cfAccessSub: 'alice-sub',
            cfAccessEmail: 'alice@example.com',
            exp: nowSec + 3600
        })
        const manualJwt = fakeJwt({
            uid: 1,
            ns: 'default',
            authMethod: 'accessToken',
            exp: nowSec + 3600
        })

        const cfSpy = vi.spyOn(MockClient.prototype, 'authenticateWithCloudflare')
            .mockResolvedValueOnce({ token: accessJwt, user: { id: 'u1' } })
        const manualSpy = vi.spyOn(MockClient.prototype, 'authenticate')
            .mockResolvedValueOnce({ token: manualJwt, user: { id: 'u1' } })

        const onIdentityChange = vi.fn()
        try {
            type TestSource = { type: 'cloudflareAccess' } | { type: 'accessToken'; token: string }
            const { result, rerender } = renderHook(
                ({ source }) => useAuth(source, 'http://hub.test', { onIdentityChange }),
                { initialProps: { source: { type: 'cloudflareAccess' } as TestSource } }
            )

            await waitFor(() => expect(result.current.token).toBe(accessJwt))
            expect(onIdentityChange).not.toHaveBeenCalled()

            rerender({ source: { type: 'accessToken', token: 'cli-token' } })

            await waitFor(() => expect(result.current.token).toBe(manualJwt))
            expect(onIdentityChange).toHaveBeenCalledTimes(1)
        } finally {
            cfSpy.mockRestore()
            manualSpy.mockRestore()
        }
    })
})

describe('useAuth — weak-network and JWT expiry resilience', () => {
    it('preserves active session past JWT exp during transient network/5xx errors and recovers seamlessly', async () => {
        vi.useFakeTimers()
        const baseTimeMs = new Date('2026-01-01T00:00:00Z').getTime()
        vi.setSystemTime(baseTimeMs)

        const jwt1 = makeJwtWithExp(Math.floor(baseTimeMs / 1000) + 120)
        const jwt2 = makeJwtWithExp(Math.floor(baseTimeMs / 1000) + 14_400)
        let shouldFail = false
        let recoveredToken = false

        h.setAuthenticateImpl(async (count) => {
            if (count === 1) {
                return { token: jwt1, user: { id: 'u1' } }
            }
            if (shouldFail) {
                if (count % 2 === 0) {
                    throw new TypeError('Failed to fetch')
                }
                throw new h.MockApiError('Auth failed: HTTP 502 Bad Gateway', 502)
            }
            recoveredToken = true
            return { token: jwt2, user: { id: 'u1' } }
        })

        const authSource = { type: 'accessToken' as const, token: 'seed' }
        const { result } = renderHook(() => useAuth(authSource, 'http://hub.test'))
        await flushMicrotasks()

        expect(result.current.token).toBe(jwt1)
        expect(result.current.error).toBeNull()
        const initialApi = result.current.api
        expect(initialApi).not.toBeNull()

        shouldFail = true

        // 60s -> proactive refresh fires (exp - 60s) and fails with TypeError (t = 60s).
        await act(async () => {
            await vi.advanceTimersByTimeAsync(60_000)
        })
        expect(h.getAuthCount()).toBe(2)
        expect(result.current.token).toBe(jwt1)
        expect(result.current.error).toBeNull()

        // Bounded backoff steps (5s, 10s, 15s, 15s, 15s -> t = 120s = expMs), then keep retrying past expMs.
        for (const delayMs of [5_000, 10_000, 15_000, 15_000, 15_000]) {
            await act(async () => {
                await vi.advanceTimersByTimeAsync(delayMs)
            })
        }
        const attemptsAtExp = h.getAuthCount()
        expect(attemptsAtExp).toBe(7)
        expect(result.current.token).toBe(jwt1)
        expect(result.current.user).toEqual({ id: 'u1' })
        expect(result.current.error).toBeNull()
        expect(result.current.api).toBe(initialApi)

        // Continue failing 90s past JWT expMs (t = 210s): retries must NOT stop at expMs.
        for (const delayMs of [15_000, 15_000, 15_000, 15_000, 15_000, 15_000]) {
            await act(async () => {
                await vi.advanceTimersByTimeAsync(delayMs)
            })
        }
        expect(h.getAuthCount()).toBe(13)
        expect(result.current.token).toBe(jwt1)
        expect(result.current.error).toBeNull()
        expect(result.current.api).toBe(initialApi)

        // Network recovers on next scheduled retry (t = 225s, 105s past expMs).
        shouldFail = false
        await act(async () => {
            await vi.advanceTimersByTimeAsync(15_000)
        })

        expect(recoveredToken).toBe(true)
        expect(result.current.token).toBe(jwt2)
        expect(result.current.error).toBeNull()
        expect(result.current.api).toBe(initialApi)
    })

    it('clears active session and stops transient retries on definitive 401 rejection', async () => {
        vi.useFakeTimers()
        const baseTimeMs = new Date('2026-01-01T00:00:00Z').getTime()
        vi.setSystemTime(baseTimeMs)

        const jwt1 = makeJwtWithExp(Math.floor(baseTimeMs / 1000) + 300)
        h.setAuthenticateImpl(async (count) => {
            if (count === 1) {
                return { token: jwt1, user: { id: 'u1' } }
            }
            throw new h.MockApiError('Auth failed: HTTP 401 Unauthorized', 401)
        })

        const authSource = { type: 'accessToken' as const, token: 'seed' }
        const { result } = renderHook(() => useAuth(authSource, 'http://hub.test'))
        await flushMicrotasks()

        expect(result.current.token).toBe(jwt1)

        // Proactive refresh fires at 240s and receives definitive 401.
        await act(async () => {
            await vi.advanceTimersByTimeAsync(240_000)
        })

        expect(result.current.token).toBeNull()
        expect(result.current.user).toBeNull()
        expect(result.current.api).toBeNull()
        expect(result.current.error).toBe('Session expired. Please login again.')

        const countAfterReject = h.getAuthCount()
        await act(async () => {
            await vi.advanceTimersByTimeAsync(60_000)
        })
        expect(h.getAuthCount()).toBe(countAfterReject)
    })

    it('surfaces cold-load transient errors and recovers via backoff timer or online event', async () => {
        vi.useFakeTimers()
        const baseTimeMs = new Date('2026-01-01T00:00:00Z').getTime()
        vi.setSystemTime(baseTimeMs)

        const jwt1 = makeJwtWithExp(Math.floor(baseTimeMs / 1000) + 14_400)
        let shouldFail = true
        h.setAuthenticateImpl(async () => {
            if (shouldFail) {
                throw new TypeError('Failed to fetch')
            }
            return { token: jwt1, user: { id: 'u1' } }
        })

        const authSource = { type: 'accessToken' as const, token: 'seed' }
        const { result, unmount } = renderHook(() => useAuth(authSource, 'http://hub.test'))
        await flushMicrotasks()

        expect(result.current.token).toBeNull()
        expect(result.current.error).toBe('Failed to fetch')

        shouldFail = false
        await act(async () => {
            window.dispatchEvent(new Event('online'))
            await Promise.resolve()
        })

        expect(result.current.token).toBe(jwt1)
        expect(result.current.error).toBeNull()
        expect(result.current.api).not.toBeNull()
        unmount()

        // Also verify automatic backoff timer recovery without an online event.
        h.resetAuth()
        shouldFail = true
        h.setAuthenticateImpl(async (count) => {
            if (count === 1) {
                throw new TypeError('Failed to fetch')
            }
            return { token: jwt1, user: { id: 'u1' } }
        })

        const retryHook = renderHook(() => useAuth(authSource, 'http://hub.test'))
        await flushMicrotasks()
        expect(retryHook.result.current.token).toBeNull()
        expect(retryHook.result.current.error).toBe('Failed to fetch')

        await act(async () => {
            await vi.advanceTimersByTimeAsync(3_000)
        })

        expect(retryHook.result.current.token).toBe(jwt1)
        expect(retryHook.result.current.error).toBeNull()
    })

    it('does not schedule background retry polling on AuthProxyRedirectError', async () => {
        vi.useFakeTimers()
        h.setAuthenticateImpl(async () => {
            throw new AuthProxyRedirectError('http://hub.test')
        })

        const authSource = { type: 'accessToken' as const, token: 'seed' }
        const { result } = renderHook(() => useAuth(authSource, 'http://hub.test'))
        await flushMicrotasks()

        expect(result.current.token).toBeNull()
        expect(result.current.error).toBe(AUTH_PROXY_REDIRECT_MESSAGE)

        const countAfterRedirect = h.getAuthCount()
        await act(async () => {
            window.dispatchEvent(new Event('online'))
            await vi.advanceTimersByTimeAsync(60_000)
        })
        expect(h.getAuthCount()).toBe(countAfterRedirect)
    })

    it('retires an established session through the shared path when the proxy redirects an expired-token refresh', async () => {
        const token = fakeJwt({ uid: 1, ns: 'work', authMethod: 'cloudflareAccess', exp: Math.floor(Date.now() / 1000) - 10 })
        h.setAuthenticateImpl(async (count) => {
            if (count === 2) throw new AuthProxyRedirectError('http://hub.test')
            return { token, user: { id: 'u1' } }
        })
        const source = { type: 'cloudflareAccess' as const }
        const onRetire = vi.fn()
        const { result } = renderHook(() => useAuth(source, 'http://hub.test', { onRetire }))
        await waitFor(() => expect(result.current.api).not.toBeNull())
        const api = result.current.api as unknown as ApiWithOptions
        await act(async () => { await api.options?.onUnauthorized?.() })
        expect(result.current.token).toBeNull()
        expect(result.current.error).toBe(AUTH_PROXY_REDIRECT_MESSAGE)
        expect(onRetire).toHaveBeenCalledOnce()
        expect(onRetire.mock.calls[0][0]).toMatchObject({ reason: 'rejected', hubAnswer: false })
    })

    it('refreshes via handleSseClosed immediately when JWT is expiring and respects 15s cooldown otherwise', async () => {
        vi.useFakeTimers()
        const baseTimeMs = new Date('2026-01-01T00:00:00Z').getTime()
        vi.setSystemTime(baseTimeMs)

        const longJwt = makeJwtWithExp(Math.floor(baseTimeMs / 1000) + 300)
        const shortJwt = makeJwtWithExp(Math.floor(baseTimeMs / 1000) + 50)
        const freshJwt = makeJwtWithExp(Math.floor(baseTimeMs / 1000) + 14_400)

        h.setAuthenticateImpl(async (count) => {
            if (count === 1) return { token: longJwt, user: { id: 'u1' } }
            if (count === 2) return { token: shortJwt, user: { id: 'u1' } }
            return { token: freshJwt, user: { id: 'u1' } }
        })

        const authSource = { type: 'accessToken' as const, token: 'seed' }
        const { result } = renderHook(() => useAuth(authSource, 'http://hub.test'))
        await flushMicrotasks()
        expect(h.getAuthCount()).toBe(1)

        // Healthy JWT + within 15s cooldown -> ignored
        await act(async () => {
            await vi.advanceTimersByTimeAsync(5_000)
            result.current.handleSseClosed()
            await Promise.resolve()
        })
        expect(h.getAuthCount()).toBe(1)

        // Past 15s cooldown -> refreshes even when JWT still has >60s TTL (e.g. rotated Hub secret)
        await act(async () => {
            await vi.advanceTimersByTimeAsync(15_000)
            result.current.handleSseClosed()
            await Promise.resolve()
        })
        expect(h.getAuthCount()).toBe(2)
        expect(result.current.token).toBe(shortJwt)

        // Only 500ms later, but shortJwt now has TTL = 30s (<= 60s) -> refreshes immediately
        await act(async () => {
            await vi.advanceTimersByTimeAsync(500)
            result.current.handleSseClosed()
            await Promise.resolve()
        })
        expect(h.getAuthCount()).toBe(3)
        expect(result.current.token).toBe(freshJwt)
    })

    it('returns null from stale refresh across hub/authSource switches without leaking replacement credentials', async () => {
        let resolveStaleRefresh!: (value: { token: string; user: { id: string } }) => void
        let rejectStaleRefresh!: (error: unknown) => void

        h.setAuthenticateImpl((count) => {
            if (count === 1) {
                return Promise.resolve({ token: 'token-hub-a-1', user: { id: 'u-a' } })
            }
            if (count === 2) {
                return new Promise((resolve) => {
                    resolveStaleRefresh = resolve
                })
            }
            if (count === 3) {
                return Promise.resolve({ token: 'token-hub-b-1', user: { id: 'u-b' } })
            }
            if (count === 4) {
                return new Promise((_resolve, reject) => {
                    rejectStaleRefresh = reject
                })
            }
            return Promise.resolve({ token: 'token-hub-c-1', user: { id: 'u-c' } })
        })

        const sourceA = { type: 'accessToken' as const, token: 'seed-a' }
        const sourceB = { type: 'accessToken' as const, token: 'seed-b' }
        const sourceC = { type: 'accessToken' as const, token: 'seed-c' }

        const { result, rerender } = renderHook(
            ({ source, hub }: { source: { type: 'accessToken'; token: string }; hub: string }) =>
                useAuth(source, hub),
            { initialProps: { source: sourceA, hub: 'http://hub-a.test' } }
        )
        await flushMicrotasks()

        const apiA = result.current.api as unknown as ApiWithOptions
        expect(result.current.token).toBe('token-hub-a-1')

        // Start a refresh on Hub A's client while it is still current.
        let staleResolveResult: unknown = 'pending'
        await act(async () => {
            const p = Promise.resolve(apiA.options?.onUnauthorized?.()).then((val) => {
                staleResolveResult = val
            })
            void p
            await Promise.resolve()
        })

        // Switch hub & authSource before Hub A's refresh resolves.
        rerender({ source: sourceB, hub: 'http://hub-b.test' })
        await flushMicrotasks()

        expect(result.current.token).toBe('token-hub-b-1')
        expect(apiA.options?.getToken?.()).toBeNull()

        // Hub A's delayed refresh settles AFTER Hub B is authenticated -> must return null, NEVER token-hub-b-1.
        await act(async () => {
            resolveStaleRefresh({ token: 'token-hub-a-late', user: { id: 'u-a' } })
            await Promise.resolve()
            await Promise.resolve()
        })
        expect(staleResolveResult).toBeNull()
        expect(result.current.token).toBe('token-hub-b-1')

        // Calling onUnauthorized on obsolete apiA after switch returns null without hitting authenticate.
        const countBeforeOldCall = h.getAuthCount()
        let lateCallResult: unknown = 'pending'
        await act(async () => {
            lateCallResult = await apiA.options?.onUnauthorized?.()
        })
        expect(lateCallResult).toBeNull()
        expect(h.getAuthCount()).toBe(countBeforeOldCall)

        // Also verify a rejecting stale refresh after switching authSource on the same hub returns null and preserves session C.
        const apiB = result.current.api as unknown as ApiWithOptions
        let staleRejectResult: unknown = 'pending'
        await act(async () => {
            const p = Promise.resolve(apiB.options?.onUnauthorized?.()).then((val) => {
                staleRejectResult = val
            })
            void p
            await Promise.resolve()
        })

        rerender({ source: sourceC, hub: 'http://hub-b.test' })
        await flushMicrotasks()
        expect(result.current.token).toBe('token-hub-c-1')

        await act(async () => {
            rejectStaleRefresh(new h.MockApiError('Auth failed: HTTP 401 Unauthorized', 401))
            await Promise.resolve()
            await Promise.resolve()
        })
        expect(staleRejectResult).toBeNull()
        expect(result.current.token).toBe('token-hub-c-1')
        expect(result.current.error).toBeNull()
    })

    it('honors transient retry backoff across repeated handleSseClosed calls when JWT is expiring', async () => {
        vi.useFakeTimers()
        const baseTimeMs = new Date('2026-01-01T00:00:00Z').getTime()
        vi.setSystemTime(baseTimeMs)

        const expiringJwt = makeJwtWithExp(Math.floor(baseTimeMs / 1000) + 45)
        const freshJwt = makeJwtWithExp(Math.floor(baseTimeMs / 1000) + 14_400)
        let shouldFail = false

        h.setAuthenticateImpl(async (count) => {
            if (count === 1) {
                return { token: expiringJwt, user: { id: 'u1' } }
            }
            if (shouldFail) {
                throw new h.MockApiError('Auth failed: HTTP 502 Bad Gateway', 502)
            }
            return { token: freshJwt, user: { id: 'u1' } }
        })

        const authSource = { type: 'accessToken' as const, token: 'seed' }
        const { result } = renderHook(() => useAuth(authSource, 'http://hub.test'))
        await flushMicrotasks()
        expect(h.getAuthCount()).toBe(1)

        // First SSE closure when JWT has <=60s remaining triggers immediate recovery attempt,
        // which fails transiently and arms the 5_000ms backoff window.
        shouldFail = true
        await act(async () => {
            result.current.handleSseClosed()
            await Promise.resolve()
        })
        expect(h.getAuthCount()).toBe(2)

        // Repeated SSE closures during the 5_000ms transient backoff window are suppressed.
        for (const stepMs of [200, 1_000, 2_000]) {
            await act(async () => {
                await vi.advanceTimersByTimeAsync(stepMs)
                result.current.handleSseClosed()
                await Promise.resolve()
            })
            expect(h.getAuthCount()).toBe(2)
        }

        // Reaching t = 5_000ms fires the scheduled retry (arming the 10_000ms window).
        await act(async () => {
            await vi.advanceTimersByTimeAsync(1_800)
        })
        expect(h.getAuthCount()).toBe(3)

        // Repeated SSE closures during the 10_000ms backoff window are suppressed as well.
        for (const stepMs of [3_000, 4_000]) {
            await act(async () => {
                await vi.advanceTimersByTimeAsync(stepMs)
                result.current.handleSseClosed()
                await Promise.resolve()
            })
            expect(h.getAuthCount()).toBe(3)
        }

        // Recovery succeeds when the 10_000ms backoff timer completes (t = 15_000ms).
        shouldFail = false
        await act(async () => {
            await vi.advanceTimersByTimeAsync(3_000)
        })
        expect(h.getAuthCount()).toBe(4)
        expect(result.current.token).toBe(freshJwt)
        expect(result.current.error).toBeNull()
    })
})

describe('useAuth connection failure classification', () => {
    it.each(['network', 'server', 'rejected'])('separates %s failures from invalid saved credentials', async kind => {
        const failure = kind === 'network' ? new TypeError('Failed to fetch') : new h.MockApiError('Unavailable', kind === 'server' ? 503 : 401)
        h.setAuthenticateImpl(async () => { throw failure })
        const source = { type: 'accessToken' as const, token: 'saved-fixture-credential' }
        const { result } = renderHook(() => useAuth(source, 'https://hub.test'))
        await waitFor(() => expect(result.current.isLoading).toBe(false))
        expect(result.current.token).toBeNull()
        expect(result.current.connectionError).toEqual(kind === 'rejected' ? null : kind === 'server' ? { status: 503 } : {})
        if (kind === 'rejected') return
        h.setAuthenticateImpl(async () => ({ token: 'recovered-token', user: { id: 'u1' } }))
        act(() => result.current.retryConnection())
        await waitFor(() => expect(result.current.token).toBe('recovered-token'))
        expect(result.current.connectionError).toBeNull()
        expect(result.current.error).toBeNull()
    })
    it('does not carry a connection failure to another hub or auth source', async () => {
        h.setAuthenticateImpl(async () => { throw new TypeError('Failed to fetch') })
        const oldSource = { type: 'accessToken' as const, token: 'old-fixture-credential' }
        const { result, rerender } = renderHook(({ source, base }) => useAuth(source, base), { initialProps: { source: oldSource, base: 'https://old.test' } })
        await waitFor(() => expect(result.current.connectionError).toEqual({}))
        h.setAuthenticateImpl(() => new Promise(() => {}))
        rerender({ source: { type: 'accessToken', token: 'new-fixture-credential' }, base: 'https://new.test' })
        expect(result.current.connectionError).toBeNull()
        expect(result.current.api).toBeNull()
    })
})

it('bounds a stalled authentication attempt and treats its timeout as a connection failure', async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    h.setAuthenticateImpl((_count, current) => new Promise((_resolve, reject) => {
        signal = current
        current?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
    }))
    const source = { type: 'accessToken' as const, token: 'fixture' }
    const { result, unmount } = renderHook(() => useAuth(source, 'https://hub.test'))
    await flushMicrotasks()
    expect(result.current.isLoading).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(signal?.aborted).toBe(true)
    expect(result.current.isLoading).toBe(false)
    expect(result.current.connectionError).toEqual({})
    expect(result.current.token).toBeNull()
    unmount()
})

it('bounds a stalled Cloudflare Access exchange and treats its timeout as a connection failure', async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    h.setAuthenticateImpl((_count, current) => new Promise((_resolve, reject) => {
        signal = current
        current?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
    }))
    const source = { type: 'cloudflareAccess' as const }
    const { result, unmount } = renderHook(() => useAuth(source, 'https://hub.test'))
    await flushMicrotasks()
    expect(result.current.isLoading).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(signal?.aborted).toBe(true)
    expect(result.current.isLoading).toBe(false)
    expect(result.current.connectionError).toEqual({})
    expect(result.current.token).toBeNull()
    unmount()
})
it('cancels a stalled automatic attempt when Retry now is requested', async () => {
    vi.useFakeTimers()
    let stalled: AbortSignal | undefined
    h.setAuthenticateImpl((count, signal) => {
        if (count === 1) return Promise.reject(new h.MockApiError('Unavailable', 503))
        if (count === 2) return new Promise((_resolve, reject) => {
            stalled = signal
            signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
        })
        return Promise.resolve({ token: 'recovered-token', user: { id: 'u1' } })
    })
    const source = { type: 'accessToken' as const, token: 'fixture' }
    const { result, unmount } = renderHook(() => useAuth(source, 'https://hub.test'))
    await flushMicrotasks()
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
    expect(h.getAuthCount()).toBe(2)
    act(() => result.current.retryConnection())
    await flushMicrotasks()
    expect(stalled?.aborted).toBe(true)
    expect(h.getAuthCount()).toBe(3)
    expect(result.current.token).toBe('recovered-token')
    expect(result.current.connectionError).toBeNull()
    unmount()
})
it('keeps the explicit Telegram-disabled diagnostic actionable', async () => {
    const diagnostic = 'Telegram authentication is disabled. Configure TELEGRAM_BOT_TOKEN.'
    h.setAuthenticateImpl(async () => { throw new h.MockApiError('Unavailable', 503, diagnostic) })
    const source = { type: 'telegram' as const, initData: 'fixture' }
    const { result } = renderHook(() => useAuth(source, 'https://hub.test'))
    await waitFor(() => expect(result.current.connectionError?.diagnostic).toBe(diagnostic))
})

it.each([400, 401, 403, 404, 408, 429, 503])('preserves the active session when a deadline abort interrupts HTTP %s', async status => {
    vi.useFakeTimers()
    const token = makeJwtWithExp(Math.floor(Date.now() / 1000) + 3600)
    h.setAuthenticateImpl((count, signal) => count === 1 ? Promise.resolve({ token, user: { id: 'u1' } }) : new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new h.MockApiError('body aborted', status)), { once: true })
    }))
    const source = { type: 'accessToken' as const, token: 'fixture' }
    const { result, unmount } = renderHook(() => useAuth(source, 'https://hub.test'))
    await flushMicrotasks()
    const api = result.current.api as unknown as ApiWithOptions
    let refresh!: Promise<unknown>
    act(() => { refresh = Promise.resolve(api.options?.onUnauthorized?.()) })
    await flushMicrotasks()
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); await refresh })
    expect(result.current.token).toBe(token)
    expect(result.current.connectionError).toEqual([400, 401, 403].includes(status) ? {} : { status })
    expect(result.current.error).toBeNull()
    unmount()
})

it('ignores a rejected result from an authentication attempt canceled by Retry now', async () => {
    vi.useFakeTimers()
    const token = makeJwtWithExp(Math.floor(Date.now() / 1000) + 3600)
    let finish!: (value: { token: string; user: { id: string } }) => void
    h.setAuthenticateImpl((count, signal) => {
        if (count === 1) return Promise.resolve({ token, user: { id: 'u1' } })
        if (count === 2) return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new h.MockApiError('canceled body', 401)), { once: true }))
        return new Promise(resolve => { finish = resolve })
    })
    const source = { type: 'accessToken' as const, token: 'fixture' }
    const { result, unmount } = renderHook(() => useAuth(source, 'https://hub.test'))
    await flushMicrotasks()
    const api = result.current.api as unknown as ApiWithOptions
    act(() => { void api.options?.onUnauthorized?.() })
    await flushMicrotasks()
    act(() => result.current.retryConnection())
    await flushMicrotasks()
    expect(h.getAuthCount()).toBe(3)
    expect(result.current.token).toBe(token)
    expect(result.current.error).toBeNull()
    await act(async () => { finish({ token: 'fresh', user: { id: 'u1' } }) })
    expect(result.current.token).toBe('fresh')
    unmount()
})

it('aborts an abandoned recovery and ignores its late credential response', async () => {
    vi.useFakeTimers()
    let finish!: (value: { token: string; user: { id: string } }) => void
    let signal: AbortSignal | undefined
    h.setAuthenticateImpl((_count, value) => { signal = value; return new Promise(resolve => { finish = resolve }) })
    const source = { type: 'accessToken' as const, token: 'fixture' }
    const { result, rerender, unmount } = renderHook(({ enabled }) => useAuth(enabled ? source : null, 'https://hub.test'), { initialProps: { enabled: true } })
    await flushMicrotasks()
    act(() => { result.current.retireSession({ reason: 'logout' }); rerender({ enabled: false }) })
    expect(signal?.aborted).toBe(true)
    await act(async () => { finish({ token: 'late', user: { id: 'u1' } }); await vi.advanceTimersByTimeAsync(30_000) })
    expect(result.current.token).toBeNull()
    expect(result.current.connectionError).toBeNull()
    expect(h.getAuthCount()).toBe(1)
    unmount()
})

describe('useAuth — Telegram first-time binding', () => {
    it('retires a bound Telegram client when the hub removes the binding', async () => {
        h.setAuthenticateImpl(async (count) => {
            if (count === 1) return { token: fakeJwt({ uid: 1, ns: 'work' }), user: { id: 'u1' } }
            throw new h.MockApiError('not_bound', 401, 'not_bound')
        })
        const source = { type: 'telegram' as const, initData: 'init-data' }
        const onRetire = vi.fn()
        const { result } = renderHook(() => useAuth(source, 'http://hub.test', { onRetire }))
        await waitFor(() => expect(result.current.api).not.toBeNull())
        const api = result.current.api as unknown as ApiWithOptions
        await act(async () => { await api.options?.onUnauthorized?.() })
        expect(result.current.needsBinding).toBe(true)
        expect(onRetire).toHaveBeenCalledOnce()
        await act(async () => { await api.options?.onUnauthorized?.() })
        expect(h.getAuthCount()).toBe(2)
    })

    it('opens the binding form when the hub returns 401 not_bound', async () => {
        h.setAuthenticateImpl(async () => {
            throw new h.MockApiError('not_bound', 401, 'not_bound')
        })
        const authSource = { type: 'telegram' as const, initData: 'init-data' }
        const { result } = renderHook(() => useAuth(authSource, 'http://hub.test'))

        await waitFor(() => expect(result.current.needsBinding).toBe(true))
        expect(result.current.error).toBeNull()
        expect(result.current.token).toBeNull()
    })
})

describe('useAuth — Cloudflare scheduled refresh cadence', () => {
    it('uses one 15s-floor timer for transient retries instead of a stale second timer', async () => {
        vi.useFakeTimers()
        try {
            const { MockApiClient: MockClient, MockApiError: MockError } = h
            const nowSec = Math.floor(Date.now() / 1000)
            const jwt = fakeJwt({
                uid: 1,
                ns: 'default',
                authMethod: 'cloudflareAccess',
                cfAccessSub: 'sub-1',
                cfAccessEmail: 'alice@example.com',
                exp: nowSec + 75
            })
            let cfCalls = 0
            const spy = vi.spyOn(MockClient.prototype, 'authenticateWithCloudflare')
                .mockImplementation(async () => {
                    cfCalls += 1
                    if (cfCalls === 2) throw new MockError('Auth failed: HTTP 503', 503)
                    return { token: jwt, user: { id: 'u1' } }
                })

            const authSource = { type: 'cloudflareAccess' as const }
            const { result } = renderHook(() => useAuth(authSource, 'http://hub.test'))

            await act(async () => {
                await vi.advanceTimersByTimeAsync(0)
            })
            expect(cfCalls).toBe(1)

            // The scheduled healthy refresh at the 15s floor fails transiently.
            await act(async () => {
                await vi.advanceTimersByTimeAsync(15_000)
            })
            expect(cfCalls).toBe(2)

            // The transient backoff honors the same 15s floor instead of retrying at 5s.
            await act(async () => {
                await vi.advanceTimersByTimeAsync(14_000)
            })
            expect(cfCalls).toBe(2)

            await act(async () => {
                await vi.advanceTimersByTimeAsync(1_000)
            })
            expect(cfCalls).toBe(3)

            // No stale second timer may fire after the retry already succeeded.
            await act(async () => {
                await vi.advanceTimersByTimeAsync(10_000)
            })
            expect(cfCalls).toBe(3)
            expect(result.current.token).toBe(jwt)

            spy.mockRestore()
        } finally {
            vi.useRealTimers()
        }
    })
})
