// How the app shell's two streams resync after a connection the hub could not replay, checked through the
// real queue (`appGapResyncQueue`) and a real `QueryClient` against the exact sequence of asks `App` makes.
// `App` itself is not mounted: what is under test is the wiring of its two connect handlers, which is why
// the asks below are the ones `handleSseConnect` and `handleSessionSseConnect` enqueue, in their order.
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { queryKeys } from './query-keys'
import { APP_SSE_STALE_ONLY_PREFIXES, appGapResyncQueue, getAppSseResyncRefreshes } from './sseResync'

/** A request that takes `ms` to answer, counting how many are on the line at once. */
function line(delayMs: number) {
    const state = { inFlight: 0, peak: 0, served: [] as string[] }
    const serve = (name: string) => async () => {
        state.inFlight += 1
        state.peak = Math.max(state.peak, state.inFlight)
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs))
        state.served.push(name)
        state.inFlight -= 1
        return { ok: true }
    }
    return { state, serve }
}

type Token = { current: number }

/** What `App` asks of the queue when its list's stream comes back with a gap. */
function globalStreamResync(queryClient: QueryClient, selectedSessionId: string | null, token: Token, recover: () => Promise<void>) {
    const refreshes = getAppSseResyncRefreshes({ resumed: false }, false, selectedSessionId)
    const mine = ++token.current
    const isCancelled = () => token.current !== mine
    appGapResyncQueue.pruneCancelled()
    // The message window is asked for with the rest, so that the places are filled by priority over the whole resync.
    const tasks = [
        {
            key: selectedSessionId ? 'messages:' + selectedSessionId : undefined,
            priority: 'high' as const,
            // As in `App`: with no conversation open there is no window to recover.
            run: selectedSessionId ? recover : async () => {},
            isCancelled
        },
        ...refreshes.map((refresh) => ({
            priority: refresh.priority,
            // Asked for by a later handshake while this one is still out: the same read, not another.
            key: 'query:' + JSON.stringify(refresh.queryKey),
            run: () => queryClient.invalidateQueries({ queryKey: refresh.queryKey }),
            isCancelled
        })),
        { run: () => queryClient.invalidateQueries({ queryKey: ['machine-agy-models'] }), isCancelled }
    ]
    return [
        ...appGapResyncQueue.enqueueBatch(tasks),
        ...APP_SSE_STALE_ONLY_PREFIXES.map((queryKey) => queryClient.invalidateQueries({ queryKey, refetchType: 'none' }))
    ]
}

/** What `App` asks of the queue when the open conversation's own stream comes back with a gap. */
function sessionStreamResync(sessionId: string, token: Token, recover: () => Promise<void>, reconcile: () => Promise<void>) {
    const mine = ++token.current
    const isCancelled = () => token.current !== mine
    appGapResyncQueue.pruneCancelled()
    const recoverDone = appGapResyncQueue.enqueue({ key: 'messages:' + sessionId, priority: 'high', run: recover, isCancelled })
    // Check queued-state once the message recovery finishes rather than holding a second slot waiting on it.
    const queuedState = recoverDone.then(() => {
        if (isCancelled()) return
        return appGapResyncQueue.enqueue({ run: reconcile, isCancelled })
    })
    return [recoverDone, queuedState]
}

function clientWithObservers(delay: number) {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: false } } })
    const observers: Array<() => void> = []
    const watch = (queryKey: readonly unknown[], queryFn: () => Promise<unknown>) => {
        observers.push(new QueryObserver(client, { queryKey, queryFn }).subscribe(() => {}))
    }
    return { client, watch, unwatch: () => { for (const done of observers) done(); client.clear() } }
}

/** The message window's recovery as a request on the line. */
function recoverOn(wire: ReturnType<typeof line>) {
    return vi.fn(async () => { await wire.serve('messages')() })
}

afterEach(async () => {
    await vi.runAllTimersAsync()
    vi.useRealTimers()
})

describe('the app shell resyncing after a gap, through the one queue', () => {
    it('holds the line to three requests at once, and reads the open conversation and the list before the rest', async () => {
        vi.useFakeTimers()
        const delay = 1_000
        const wire = line(delay)
        const { client, watch, unwatch } = clientWithObservers(delay)
        watch(queryKeys.session('session-1'), wire.serve('detail'))
        watch(queryKeys.sessions, wire.serve('list'))
        watch(queryKeys.scratchlistSessionIds, wire.serve('scratchlist'))
        watch(['machine-agy-models'], wire.serve('agy'))
        // The observers' own first reads are over before the resync is measured.
        await vi.advanceTimersByTimeAsync(delay)
        wire.state.served.length = 0
        wire.state.inFlight = 0
        wire.state.peak = 0

        const global = globalStreamResync(client, 'session-1', { current: 0 }, recoverOn(wire))
        await vi.advanceTimersByTimeAsync(0)

        // The first lot is the open conversation, the list and its message window: three places, all taken.
        // The scratchlist and the model catalogs wait for one.
        expect(wire.state.inFlight).toBe(3)
        expect(appGapResyncQueue.stats()).toMatchObject({ inFlight: 3, queued: 2 })
        expect(new Set(wire.state.served)).toEqual(new Set())

        await vi.advanceTimersByTimeAsync(1_000)
        // First lot answered, the next two take their places at once; nothing is waiting any more.
        expect(wire.state.peak).toBe(3)
        expect(appGapResyncQueue.stats()).toMatchObject({ inFlight: 2, queued: 0 })
        expect(new Set(wire.state.served)).toEqual(new Set(['detail', 'list', 'messages']))

        await vi.advanceTimersByTimeAsync(delay)
        await Promise.all(global)
        expect(wire.state.peak).toBe(3)
        expect(new Set(wire.state.served)).toEqual(new Set(['detail', 'list', 'messages', 'scratchlist', 'agy']))
        expect(appGapResyncQueue.stats()).toMatchObject({ inFlight: 0, queued: 0 })
        unwatch()
    })

    it('serves the message window of both streams with one request, and asks what is queued once it is in', async () => {
        vi.useFakeTimers()
        const delay = 1_000
        const wire = line(delay)
        const { client, watch, unwatch } = clientWithObservers(delay)
        watch(queryKeys.session('session-1'), wire.serve('detail'))
        watch(queryKeys.sessions, wire.serve('list'))
        watch(queryKeys.scratchlistSessionIds, wire.serve('scratchlist'))
        // The observers' own first reads are over before the resync is measured.
        await vi.advanceTimersByTimeAsync(delay)
        wire.state.served.length = 0
        wire.state.inFlight = 0
        wire.state.peak = 0

        const recover = recoverOn(wire)
        const reconcile = vi.fn(async () => { wire.state.served.push('queued') })
        // A gap lands on both streams: the list's handshake and the conversation's own, a moment apart.
        const global = globalStreamResync(client, 'session-1', { current: 0 }, recover)
        const session = sessionStreamResync('session-1', { current: 0 }, recover, reconcile)
        await vi.runAllTimersAsync()

        // Both streams asked; one request was made.
        expect(recover).toHaveBeenCalledTimes(1)
        expect(wire.state.peak).toBeLessThanOrEqual(3)
        // The catch-up page is read before what is queued is asked of the hub.
        expect(wire.state.served.indexOf('queued')).toBeGreaterThan(wire.state.served.indexOf('messages'))
        await Promise.all([...global, ...session])
        await vi.runAllTimersAsync()
        unwatch()
    })

    it('lets go of what an earlier handshake queued when a later one comes, and keeps the two streams\' tokens apart', async () => {
        vi.useFakeTimers()
        const delay = 1_000
        const wire = line(delay)
        const { client, watch, unwatch } = clientWithObservers(delay)
        watch(queryKeys.session('session-1'), wire.serve('detail'))
        watch(queryKeys.session('session-2'), wire.serve('detail-2'))
        watch(queryKeys.sessions, wire.serve('list'))
        watch(queryKeys.scratchlistSessionIds, wire.serve('scratchlist'))
        // The observers' own first reads are over before the resync is measured.
        await vi.advanceTimersByTimeAsync(delay)
        wire.state.served.length = 0
        wire.state.inFlight = 0
        wire.state.peak = 0

        const recover = recoverOn(wire)
        const token = { current: 0 }
        const first = globalStreamResync(client, 'session-1', token, recover)
        await vi.advanceTimersByTimeAsync(0)
        expect(appGapResyncQueue.stats().queued).toBe(2)

        // Connected again before the first resync is through: its waiting steps are not to go out behind it.
        const second = globalStreamResync(client, 'session-2', token, recover)
        await vi.runAllTimersAsync()
        await Promise.all([...first, ...second])

        // Of the first resync, what had left when the second came is served once each: its message window,
        // its conversation's detail and the list. What was still waiting (the scratchlist) is let go of, and
        // read once, for the resync that is current.
        expect(wire.state.served.filter((name) => name === 'messages')).toHaveLength(2)
        expect(wire.state.served.filter((name) => name === 'list')).toHaveLength(1)
        expect(wire.state.served.filter((name) => name === 'detail')).toHaveLength(1)
        // The scratchlist, which was waiting, is read once: for the resync that is still current.
        expect(wire.state.served.filter((name) => name === 'scratchlist')).toHaveLength(1)
        // The conversation opened by the second handshake is read; the one it replaced was not read again.
        expect(wire.state.served).toContain('detail-2')

        // The conversation's own stream has a token of its own: a later handshake of the list's stream does
        // not take away the conversation's catch-up.
        const sessionToken = { current: 0 }
        const lateListHandshake = globalStreamResync(client, null, token, recover)
        const conversation = sessionStreamResync('session-1', sessionToken, recover, async () => {})
        await vi.runAllTimersAsync()
        await Promise.all([...lateListHandshake, ...conversation])
        // The two of the first two handshakes, and this one: the list's late handshake asked for none.
        expect(recover).toHaveBeenCalledTimes(3)
        unwatch()
    })
})
