import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@/types/api'
import type { Session } from '@/types/api'
import { readSessionWithLiveUpdates } from '@/lib/sessionDetailRead'
import { queryKeys } from '@/lib/query-keys'
import { findLatestCompletedBoundaryId } from '@/lib/assistant-runtime'
import type { VisibleChatBlock } from '@/chat/toolGroups'
import {
    applySessionDetailPatch,
    isGlobalScopedMessageStreamEvent,
    isNewerVersionedPatch,
    isRenderIrrelevantPatch,
    isRenderIrrelevantSessionPatch,
    sameSessionSummaryMetadata,
    shouldInvalidateSessionListForEvent,
    useSSE
} from './useSSE'

describe('session summary metadata equality', () => {
    it('detects capability changes that control list actions', () => {
        const base = { path: '/p', host: 'h' }
        expect(sameSessionSummaryMetadata(base, { ...base, conversationHistory: { forkCurrent: true } })).toBe(false)
        expect(sameSessionSummaryMetadata(
            { ...base, conversationHistory: { forkCurrent: true } },
            { ...base, conversationHistory: { forkCurrent: true } },
        )).toBe(true)
    })
})

class FakeEventSource {
    static instances: FakeEventSource[] = []
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSED = 2
    readonly url: string
    readyState = FakeEventSource.CONNECTING
    onopen: (() => void) | null = null
    onmessage: ((event: MessageEvent<string>) => void) | null = null
    onerror: ((error: unknown) => void) | null = null

    constructor(url: string) {
        this.url = url
        FakeEventSource.instances.push(this)
    }

    close(): void {
        this.readyState = FakeEventSource.CLOSED
    }

    simulateOpen(): void {
        this.readyState = FakeEventSource.OPEN
        this.onopen?.()
    }

    simulateMessage(data: unknown, lastEventId?: string): void {
        this.onmessage?.({ data: JSON.stringify(data), lastEventId: lastEventId ?? '' } as MessageEvent<string>)
    }
}

function renderUseSSE(options?: {
    onDisconnect?: (reason: string) => void
}) {
    const queryClient = new QueryClient()
    const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children)
    const hook = renderHook(() => useSSE({
        enabled: true,
        token: 'test-token',
        baseUrl: 'http://hub.test',
        subscription: { all: true },
        onEvent: () => {},
        onDisconnect: options?.onDisconnect
    }), { wrapper })
    return { ...hook, queryClient }
}

describe('useSSE connection liveness (mobile suspend/resume)', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.useRealTimers()
    })

    it('reconnects on visibility resume when a heartbeat interval was missed', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        expect(FakeEventSource.instances).toHaveLength(1)
        act(() => {
            FakeEventSource.instances[0]?.simulateOpen()
            FakeEventSource.instances[0]?.simulateMessage({
                type: 'connection-changed',
                data: { status: 'connected', subscriptionId: 'sub-1', resume: 'ok' }
            })
        })

        // Silence for 70s: more than one 30s heartbeat missed, but below the
        // 90s watchdog threshold. A resume from background must not trust
        // this connection.
        act(() => { vi.advanceTimersByTime(70_000) })
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })

        expect(onDisconnect).toHaveBeenCalledWith('visibility-recovery')
        expect(FakeEventSource.instances[0]?.readyState).toBe(FakeEventSource.CLOSED)

        // First reconnect attempt is immediate (jitter only)
        act(() => { vi.advanceTimersByTime(600) })
        expect(FakeEventSource.instances).toHaveLength(2)

        unmount()
    })

    it('keeps a fresh connection on visibility resume', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        act(() => {
            FakeEventSource.instances[0]?.simulateOpen()
            FakeEventSource.instances[0]?.simulateMessage({
                type: 'connection-changed',
                data: { status: 'connected', subscriptionId: 'sub-1', resume: 'ok' }
            })
        })
        act(() => { vi.advanceTimersByTime(20_000) })
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })

        expect(onDisconnect).not.toHaveBeenCalled()
        expect(FakeEventSource.instances).toHaveLength(1)

        unmount()
    })

    it('abandons a connection attempt that does not open in time', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        expect(FakeEventSource.instances).toHaveLength(1)
        // never opens (e.g. request hung on a dead pooled socket)
        act(() => { vi.advanceTimersByTime(10_100) })

        expect(onDisconnect).toHaveBeenCalledWith('connect-timeout')
        expect(FakeEventSource.instances[0]?.readyState).toBe(FakeEventSource.CLOSED)

        act(() => { vi.advanceTimersByTime(600) })
        expect(FakeEventSource.instances).toHaveLength(2)

        unmount()
    })

    it('does not time out a connection that completes the connection-changed handshake promptly', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        act(() => {
            FakeEventSource.instances[0]?.simulateOpen()
            FakeEventSource.instances[0]?.simulateMessage({
                type: 'connection-changed',
                data: { status: 'connected', subscriptionId: 'sub-1', resume: 'ok' }
            })
        })
        act(() => { vi.advanceTimersByTime(30_000) })

        expect(onDisconnect).not.toHaveBeenCalled()
        expect(FakeEventSource.instances).toHaveLength(1)

        unmount()
    })

    it('abandons a connection that reaches onopen but stalls before the first connection-changed handshake', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        act(() => { vi.advanceTimersByTime(1_000) })
        act(() => { FakeEventSource.instances[0]?.simulateOpen() })

        act(() => { vi.advanceTimersByTime(8_999) })
        expect(onDisconnect).not.toHaveBeenCalled()
        expect(FakeEventSource.instances[0]?.readyState).toBe(FakeEventSource.OPEN)

        act(() => { vi.advanceTimersByTime(1) })
        expect(onDisconnect).toHaveBeenCalledWith('connect-timeout')
        expect(FakeEventSource.instances[0]?.readyState).toBe(FakeEventSource.CLOSED)

        act(() => { vi.advanceTimersByTime(600) })
        expect(FakeEventSource.instances).toHaveLength(2)

        unmount()
    })

    it('keeps a live SSE connection open when token is renewed without disconnecting', () => {
        const queryClient = new QueryClient()
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)

        const hook = renderHook(({ token }: { token: string }) => useSSE({
            enabled: true,
            token,
            baseUrl: 'http://hub.test',
            subscription: { all: true },
            onEvent: () => {},
        }), { wrapper, initialProps: { token: 'token-v1' } })

        expect(FakeEventSource.instances).toHaveLength(1)
        const first = FakeEventSource.instances[0]!
        act(() => {
            first.simulateOpen()
            first.simulateMessage({
                type: 'connection-changed',
                data: { status: 'connected', subscriptionId: 'sub-1', resume: 'gap' }
            })
        })

        hook.rerender({ token: 'token-v2' })
        expect(FakeEventSource.instances).toHaveLength(1)
        expect(first.readyState).not.toBe(FakeEventSource.CLOSED)

        hook.unmount()
    })

    it('awaits onAuthError refresh on closed error before scheduling reconnect with the fresh token', async () => {
        const queryClient = new QueryClient()
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)

        let resolveRefresh!: (token: string | null) => void
        const onAuthError = vi.fn(() => new Promise<string | null>((resolve) => {
            resolveRefresh = resolve
        }))

        const hook = renderHook(() => useSSE({
            enabled: true,
            token: 'expired-token',
            baseUrl: 'http://hub.test',
            subscription: { sessionId: 's-auth' },
            onEvent: () => {},
            onAuthError,
        }), { wrapper })

        expect(FakeEventSource.instances).toHaveLength(1)
        const first = FakeEventSource.instances[0]!
        act(() => {
            first.readyState = FakeEventSource.CLOSED
            first.onerror?.(new Event('error'))
        })

        expect(onAuthError).toHaveBeenCalledTimes(1)
        await act(async () => {
            vi.advanceTimersByTime(5_000)
        })
        expect(FakeEventSource.instances).toHaveLength(1)

        await act(async () => {
            resolveRefresh('refreshed-token-2')
            await Promise.resolve()
        })
        await act(async () => {
            vi.advanceTimersByTime(1_000)
        })
        expect(FakeEventSource.instances).toHaveLength(2)
        expect(FakeEventSource.instances[1]!.url).toContain('token=refreshed-token-2')

        hook.unmount()
    })

    it('appends summaryOnly=1 when summaryOnly is true and omits it when false or unset', () => {
        const queryClient = new QueryClient()
        const wrapper = ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)

        const globalHook = renderHook(() => useSSE({
            enabled: true,
            token: 'test-token',
            baseUrl: 'http://hub.test',
            subscription: { all: true },
            scope: 'global',
            summaryOnly: true,
            onEvent: () => {},
        }), { wrapper })

        const sessionHook = renderHook(() => useSSE({
            enabled: true,
            token: 'test-token',
            baseUrl: 'http://hub.test',
            subscription: { sessionId: 's-1' },
            scope: 'full',
            summaryOnly: false,
            onEvent: () => {},
        }), { wrapper })

        expect(FakeEventSource.instances).toHaveLength(2)
        const globalUrl = new URL(FakeEventSource.instances[0]!.url)
        const sessionUrl = new URL(FakeEventSource.instances[1]!.url)
        expect(globalUrl.searchParams.get('all')).toBe('true')
        expect(globalUrl.searchParams.get('summaryOnly')).toBe('1')
        expect(sessionUrl.searchParams.get('sessionId')).toBe('s-1')
        expect(sessionUrl.searchParams.has('summaryOnly')).toBe(false)

        globalHook.unmount()
        sessionHook.unmount()
    })

    it('shares one global EventSource across tabs via Web Locks + BroadcastChannel and hands off on Leader unmount', async () => {
        class TestBroadcastChannel {
            static channels = new Map<string, Set<TestBroadcastChannel>>()
            readonly name: string
            onmessage: ((event: MessageEvent<unknown>) => void) | null = null
            closed = false
            constructor(name: string) {
                this.name = name
                let peers = TestBroadcastChannel.channels.get(name)
                if (!peers) {
                    peers = new Set()
                    TestBroadcastChannel.channels.set(name, peers)
                }
                peers.add(this)
            }
            postMessage(data: unknown): void {
                if (this.closed) return
                for (const peer of [...(TestBroadcastChannel.channels.get(this.name) ?? [])]) {
                    if (peer === this || peer.closed) continue
                    peer.onmessage?.({ data } as MessageEvent<unknown>)
                }
            }
            close(): void {
                this.closed = true
                TestBroadcastChannel.channels.get(this.name)?.delete(this)
            }
        }

        const holders = new Map<string, number>()
        const queues = new Map<string, Array<{ cb: (lock: Lock | null) => unknown; resolve: (v: unknown) => void; reject: (e: unknown) => void; aborted: boolean }>>()
        let seq = 0
        const grant = (name: string, cb: (lock: Lock | null) => unknown): Promise<unknown> => {
            const id = ++seq
            holders.set(name, id)
            const p = Promise.resolve().then(() => cb({ name, mode: 'exclusive' }))
            void p.finally(() => {
                if (holders.get(name) === id) {
                    holders.delete(name)
                    const q = queues.get(name)
                    while (q && q.length > 0) {
                        const next = q.shift()!
                        if (next.aborted) continue
                        void grant(name, next.cb).then(next.resolve, next.reject)
                        break
                    }
                }
            })
            return p
        }
        const fakeLocks = {
            request(name: string, optsOrCb: LockOptions | ((lock: Lock | null) => unknown), maybeCb?: (lock: Lock | null) => unknown) {
                const opts: LockOptions = typeof optsOrCb === 'function' ? {} : optsOrCb
                const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb!
                if (opts.ifAvailable) {
                    if (holders.has(name)) return Promise.resolve().then(() => cb(null))
                    return grant(name, cb)
                }
                if (!holders.has(name)) return grant(name, cb)
                return new Promise((resolve, reject) => {
                    const entry = { cb, resolve, reject, aborted: false }
                    let q = queues.get(name)
                    if (!q) { q = []; queues.set(name, q) }
                    q.push(entry)
                    opts.signal?.addEventListener('abort', () => {
                        entry.aborted = true
                        reject(new DOMException('aborted', 'AbortError'))
                    }, { once: true })
                })
            }
        }

        vi.stubGlobal('BroadcastChannel', TestBroadcastChannel)
        Object.defineProperty(navigator, 'locks', { value: fakeLocks, configurable: true })

        try {
            const qc1 = new QueryClient()
            const qc2 = new QueryClient()
            const wrap = (client: QueryClient) => ({ children }: { children: ReactNode }) =>
                createElement(QueryClientProvider, { client }, children)

            const events2: string[] = []
            const tab1 = renderHook(() => useSSE({
                enabled: true,
                token: 'tok',
                baseUrl: 'http://hub.test',
                subscription: { all: true },
                scope: 'global',
                summaryOnly: true,
                onEvent: () => {},
            }), { wrapper: wrap(qc1) })

            await act(async () => {
                for (let i = 0; i < 6; i++) await Promise.resolve()
            })
            expect(FakeEventSource.instances).toHaveLength(1)
            expect(tab1.result.current.isSharedFollower).toBe(false)

            const tab2 = renderHook(() => useSSE({
                enabled: true,
                token: 'tok',
                baseUrl: 'http://hub.test',
                subscription: { all: true },
                scope: 'global',
                summaryOnly: true,
                onEvent: (e) => events2.push(e.type),
            }), { wrapper: wrap(qc2) })

            await act(async () => {
                for (let i = 0; i < 6; i++) await Promise.resolve()
            })

            expect(FakeEventSource.instances).toHaveLength(1)
            expect(tab2.result.current.isSharedFollower).toBe(true)

            act(() => {
                FakeEventSource.instances[0]!.simulateOpen()
                FakeEventSource.instances[0]!.simulateMessage({
                    type: 'connection-changed',
                    data: { status: 'connected', subscriptionId: 'sub-leader', resume: 'ok' }
                })
                FakeEventSource.instances[0]!.simulateMessage({
                    type: 'session-updated',
                    sessionId: 's-shared',
                    data: { thinking: true }
                }, 'evt-shared-7')
            })
            expect(tab2.result.current.subscriptionId).toBe('sub-leader')
            expect(events2).toContain('session-updated')

            await act(async () => {
                tab1.unmount()
                for (let i = 0; i < 8; i++) await Promise.resolve()
            })

            expect(tab2.result.current.isSharedFollower).toBe(false)
            expect(FakeEventSource.instances).toHaveLength(2)
            expect(new URL(FakeEventSource.instances[1]!.url).searchParams.get('lastEventId')).toBe('evt-shared-7')

            tab2.unmount()
        } finally {
            TestBroadcastChannel.channels.clear()
            delete (navigator as unknown as { locks?: unknown }).locks
        }
    })

    it('abandons a hung reconnect attempt even after a prior reconnect request', () => {
        const onDisconnect = vi.fn()
        const { unmount } = renderUseSSE({ onDisconnect })

        act(() => { FakeEventSource.instances[0]?.simulateOpen() })
        // First cycle: transport error while the source is up routes through
        // requestReconnect, which is one-shot per EventSource instance.
        act(() => { FakeEventSource.instances[0]?.onerror?.({}) })
        expect(onDisconnect).toHaveBeenCalledWith('transport-error')

        act(() => { vi.advanceTimersByTime(600) })
        expect(FakeEventSource.instances).toHaveLength(2)

        // Second cycle never opens — the connect deadline must still fire
        // (force path) instead of being swallowed by the one-shot guard.
        act(() => { vi.advanceTimersByTime(10_100) })
        expect(onDisconnect).toHaveBeenCalledWith('connect-timeout')
        expect(FakeEventSource.instances[1]?.readyState).toBe(FakeEventSource.CLOSED)

        unmount()
    })
})

describe('useSSE scratchlist status invalidation', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.useRealTimers()
    })

    it('invalidates both the session scratchlist and batch status queries', () => {
        const { unmount, queryClient } = renderUseSSE()
        const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined)

        act(() => {
            FakeEventSource.instances[0]?.simulateMessage({
                type: 'session-updated',
                sessionId: 'session-1',
                data: { scratchlistUpdatedAt: 1234 }
            })
            vi.advanceTimersByTime(20)
        })

        expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.scratchlist('session-1') })
        expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.scratchlistSessionIds })
        unmount()
    })
})

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
    return {
        id: 'session-1',
        active: true,
        thinking: false,
        activeAt: 1_000,
        updatedAt: 2_000,
        metadata: null,
        metadataVersion: 0,
        agentStateVersion: 0,
        todosUpdatedAt: 0,
        todoProgress: null,
        pendingRequestsCount: 0,
        pendingRequestKinds: [],
        pendingRequests: [],
        backgroundTaskCount: 0,
        futureScheduledMessageCount: 0,
        nextScheduledAt: null,
        attachedJob: null,
        attachedJobUpdatedAt: 0,
        model: null,
        effort: null,
        ...overrides
    } as SessionSummary
}

describe('isNewerVersionedPatch (PR #897 review, HAPI Bot 2026-06-16 Major)', () => {
    // Pin the version-monotonicity contract for structured metadata /
    // agentState patches. Without this gate, an SSE reconnect that replays
    // a buffered older patch after a fresh REST refetch would regress the
    // cache (e.g. drop a newer resume id / pending request). Mirrors the
    // hub's CLI room handler check (`incoming.version > currentVersion`).
    it('accepts a strictly newer patch', () => {
        expect(isNewerVersionedPatch(5, 4)).toBe(true)
    })

    it('rejects an older patch (the bug case: stale buffered patch on reconnect)', () => {
        expect(isNewerVersionedPatch(4, 5)).toBe(false)
    })

    it('rejects a same-version patch (idempotent / duplicate replay)', () => {
        expect(isNewerVersionedPatch(5, 5)).toBe(false)
    })

    it('accepts the first write into a freshly-cached session (currentVersion=0)', () => {
        expect(isNewerVersionedPatch(1, 0)).toBe(true)
    })
})

describe('useSSE scope handling', () => {
    it('invalidates the global session list when message ownership changes', () => {
        expect(shouldInvalidateSessionListForEvent('global', 'messages-invalidated')).toBe(true)
        expect(shouldInvalidateSessionListForEvent('full', 'messages-invalidated')).toBe(false)
    })

    it('treats message stream events as global-scoped skips', () => {
        expect(isGlobalScopedMessageStreamEvent('global', 'message-received')).toBe(true)
        expect(isGlobalScopedMessageStreamEvent('global', 'messages-consumed')).toBe(true)
        expect(isGlobalScopedMessageStreamEvent('global', 'message-cancelled')).toBe(true)
        expect(isGlobalScopedMessageStreamEvent('global', 'scheduled-matured')).toBe(true)
    })

    it('does not skip session lifecycle events on the global connection', () => {
        expect(isGlobalScopedMessageStreamEvent('global', 'session-updated')).toBe(false)
        expect(isGlobalScopedMessageStreamEvent('global', 'session-added')).toBe(false)
        expect(isGlobalScopedMessageStreamEvent('global', 'session-removed')).toBe(false)
    })

    it('processes message stream events on full-scoped connections', () => {
        expect(isGlobalScopedMessageStreamEvent('full', 'message-received')).toBe(false)
    })
})

describe('isRenderIrrelevantPatch', () => {
    it('treats a keep-alive that only moves activeAt as irrelevant', () => {
        const current = makeSummary({ activeAt: 1_000 })
        const next = makeSummary({ activeAt: 11_000 })

        expect(isRenderIrrelevantPatch(current, next)).toBe(true)
    })

    it('treats an identical summary as irrelevant', () => {
        expect(isRenderIrrelevantPatch(makeSummary(), makeSummary())).toBe(true)
    })

    it.each([
        ['active', { active: false }],
        ['thinking', { thinking: true }],
        ['updatedAt', { updatedAt: 9_999 }],
        ['backgroundTaskCount', { backgroundTaskCount: 3 }],
        ['model', { model: 'opus' }],
        ['modelReasoningEffort', { modelReasoningEffort: 'high' }],
        ['effort', { effort: 'medium' }],
        ['pendingRequestsCount', { pendingRequestsCount: 2 }],
        ['metadata.path', { metadata: { path: '/other', name: undefined } }],
        ['metadata.flavor', { metadata: { path: '/tmp', flavor: 'claude' as const } }],
        ['metadata.machineId', { metadata: { path: '/tmp', machineId: 'Teemo' } }],
        ['metadata.worktree.branch', {
            metadata: {
                path: '/tmp',
                worktree: {
                    basePath: '/tmp',
                    branch: 'feat/x',
                    name: 'x',
                    worktreePath: '/tmp/x'
                }
            }
        }]
    ] as Array<[string, Partial<SessionSummary>]>)('reports %s changes as relevant', (_field, change) => {
        const current = makeSummary()
        const next = makeSummary({ ...change, activeAt: 11_000 })

        expect(isRenderIrrelevantPatch(current, next)).toBe(false)
    })

    it('reports attachedJob.startedAt changes as relevant', () => {
        const job = {
            key: 'beets',
            label: 'beets',
            status: 'running' as const,
            heartbeatAt: 100,
            startedAt: 100,
            updatedAt: 100
        }
        const current = makeSummary({ attachedJob: job })
        const next = makeSummary({
            attachedJob: { ...job, startedAt: 50 },
            activeAt: 11_000
        })
        expect(isRenderIrrelevantPatch(current, next)).toBe(false)
    })
})

describe('isRenderIrrelevantSessionPatch', () => {
    const session = {
        id: 'session-1',
        active: true,
        thinking: false,
        activeAt: 1_000,
        updatedAt: 2_000,
        model: 'opus',
        effort: null,
        permissionMode: 'default',
        serviceTier: null
    } as unknown as Session

    it('treats a sub-minute activeAt keep-alive as irrelevant', () => {
        // Relative age stays in the `just now` bucket until 60s; accepting
        // every ~10s heartbeat would thrash the full chat tree for no visible change.
        expect(isRenderIrrelevantSessionPatch(session, {
            active: true,
            thinking: false,
            activeAt: 11_000,
            model: 'opus',
            effort: null,
            permissionMode: 'default',
            serviceTier: null
        })).toBe(true)
    })

    it('treats an activeAt move of at least one minute as render-relevant', () => {
        // Live sessions need the cached stamp to advance so the header does
        // not flip from `just now` to `1m ago` while keep-alives continue.
        expect(isRenderIrrelevantSessionPatch(session, {
            active: true,
            thinking: false,
            activeAt: 1_000 + 60_000,
            model: 'opus',
            effort: null,
            permissionMode: 'default',
            serviceTier: null
        })).toBe(false)
    })

    it('reports a changed field as relevant even alongside a new activeAt', () => {
        expect(isRenderIrrelevantSessionPatch(session, {
            thinking: true,
            activeAt: 11_000
        })).toBe(false)
    })

    it('reports a field the session does not carry yet as relevant', () => {
        // scratchlistUpdatedAt is absent from the cached session, so the patch
        // genuinely adds information and must not be dropped.
        expect(isRenderIrrelevantSessionPatch(session, {
            activeAt: 11_000,
            scratchlistUpdatedAt: 5_000
        })).toBe(false)
    })

    it('treats an empty patch as irrelevant', () => {
        expect(isRenderIrrelevantSessionPatch(session, {})).toBe(true)
    })
})

describe('applySessionDetailPatch (PR #897 review, Copilot keep-alive)', () => {
    const session = {
        id: 'session-1',
        active: true,
        thinking: false,
        activeAt: 1_000,
        updatedAt: 2_000,
        model: 'gpt-5',
        effort: null,
        permissionMode: 'default',
        collaborationMode: undefined,
        copilotAgentMode: 'interactive',
        serviceTier: null,
        metadataVersion: 1,
        agentStateVersion: 1,
        todosUpdatedAt: 0,
        teamStateUpdatedAt: 0
    } as unknown as Session

    it('applies a copilotAgentMode keep-alive change to the detail session', () => {
        // Hub emits copilotAgentMode from markSessionActive keep-alives. The
        // field-by-field mapper must copy it — otherwise detailPatched=true
        // suppresses invalidation and SessionChat keeps the stale mode.
        const next = applySessionDetailPatch(session, {
            active: true,
            thinking: false,
            activeAt: 11_000,
            copilotAgentMode: 'plan'
        })
        expect(next).not.toBeNull()
        expect(next?.copilotAgentMode).toBe('plan')
        expect(next?.activeAt).toBe(11_000)
    })

    it('returns null for a keep-alive that only repeats the current Copilot mode', () => {
        expect(applySessionDetailPatch(session, {
            active: true,
            thinking: false,
            activeAt: 11_000,
            copilotAgentMode: 'interactive'
        })).toBeNull()
    })
})

describe('activeTurnStartedAt session patches (#2783)', () => {
    const idle = {
        id: 'session-1',
        active: true,
        thinking: false,
        activeAt: 1_000,
        updatedAt: 11_000,
        activeTurnStartedAt: null,
        metadataVersion: 1,
        agentStateVersion: 1,
        todosUpdatedAt: 0,
        teamStateUpdatedAt: 0
    } as unknown as Session
    const queuedTurnPatch = { thinking: true, activeTurnStartedAt: 20_000, updatedAt: 20_000 }

    beforeEach(() => {
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
    })
    afterEach(() => vi.unstubAllGlobals())

    it('sets the turn start, keeps it when omitted, and clears it on null', () => {
        const started = applySessionDetailPatch(idle, queuedTurnPatch)
        expect(started?.activeTurnStartedAt).toBe(20_000)
        const kept = applySessionDetailPatch(started!, { updatedAt: 21_000 })
        expect(kept?.activeTurnStartedAt).toBe(20_000)
        const cleared = applySessionDetailPatch(kept!, { thinking: false, activeTurnStartedAt: null })
        expect(cleared?.activeTurnStartedAt).toBeNull()
    })

    it('keeps Fork/Branch on the completed turn while a queued prompt has not been invoked yet', () => {
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.session('session-1'), { session: idle })
        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1', data: queuedTurnPatch
        }))
        const cached = queryClient.getQueryData<{ session: Session }>(queryKeys.session('session-1'))!.session
        expect(cached.activeTurnStartedAt).toBe(20_000)
        // The queued prompt is not in the visible blocks yet: only the
        // completed turn is. With a stale null turn start the running check
        // would anchor on u1 and report no safe boundary at all.
        const blocks = [
            { kind: 'user-text', id: 'u1', localId: null, createdAt: 10_000, invokedAt: 10_000, text: 'hi' },
            { kind: 'agent-text', id: 'a1', localId: null, createdAt: 11_000, text: 'done' }
        ] as unknown as VisibleChatBlock[]
        expect(findLatestCompletedBoundaryId(blocks, cached.thinking, cached.activeTurnStartedAt ?? null))
            .toBe('agent-text:a1')
        unmount()
    })
})

describe('useSSE user-activity ordering', () => {
    beforeEach(() => {
        FakeEventSource.instances = []
        vi.stubGlobal('EventSource', FakeEventSource)
    })
    afterEach(() => vi.unstubAllGlobals())

    it('ignores agent/status updates, promotes new input, and rejects stale replay', () => {
        const { queryClient, unmount } = renderUseSSE()
        const sessions = [
            makeSummary({ id: 'new', createdAt: 3_000, lastUserMessageAt: 8_000 }),
            makeSummary({ id: 'old', createdAt: 1_000, lastUserMessageAt: 5_000 })
        ]
        queryClient.setQueryData(queryKeys.sessions, { sessions })
        const patch = (sessionId: string, data: Record<string, unknown>) => act(() => {
            FakeEventSource.instances[0]?.simulateMessage({ type: 'session-updated', sessionId, data })
        })
        const read = () => queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)!.sessions
        for (let i = 0; i < 10; i++) {
            patch('old', { updatedAt: 90_000 + i, thinking: true, active: true })
            patch('new', { updatedAt: 100_000 + i, thinking: false, active: false })
            expect(read().map(s => s.id)).toEqual(['new', 'old'])
        }
        patch('old', { lastUserMessageAt: 200_000 })
        expect(read().map(s => s.id)).toEqual(['old', 'new'])
        patch('old', { lastUserMessageAt: 4_000 })
        expect(read()[0]!.lastUserMessageAt).toBe(200_000)
        expect(read().map(s => s.id)).toEqual(['old', 'new'])
        unmount()
    })

    it('observes an expiry even without a detail row to patch during a cold fetch', async () => {
        const { queryClient, unmount } = renderUseSSE()
        let resolve!: (value: { session: Session }) => void
        const stopped = { active: false, activeAt: 10, thinking: false, activeTurnStartedAt: null } as Session
        const fetch = vi.fn().mockImplementationOnce(() => new Promise(done => { resolve = done })).mockResolvedValue({ session: stopped })
        const read = readSessionWithLiveUpdates(queryClient, 'cold', fetch)
        act(() => FakeEventSource.instances[0]?.simulateMessage({ type: 'session-updated', sessionId: 'cold',
            data: { active: false, activeAt: 10, thinking: false, activeTurnStartedAt: null } }))
        resolve({ session: { active: true, activeAt: 10, thinking: true, activeTurnStartedAt: 5 } as Session })
        expect((await read).session).toMatchObject({ active: false, activeAt: 10, thinking: false, activeTurnStartedAt: null })
        unmount()
    })

    it('preserves the user timestamp through a stale full-session event', () => {
        const { queryClient, unmount } = renderUseSSE()
        queryClient.setQueryData(queryKeys.sessions, { sessions: [makeSummary({ id: 'session-1', lastUserMessageAt: 9_000 })] })
        act(() => FakeEventSource.instances[0]?.simulateMessage({
            type: 'session-updated', sessionId: 'session-1',
            data: {
                ...makeSummary(), id: 'session-1', namespace: 'default', seq: 1,
                createdAt: 1, agentState: null, thinkingAt: 0, lastUserMessageAt: 1_000
            }
        }))
        const data = queryClient.getQueryData<{ sessions: SessionSummary[] }>(queryKeys.sessions)
        expect(data?.sessions[0]?.lastUserMessageAt).toBe(9_000)
        unmount()
    })
})
