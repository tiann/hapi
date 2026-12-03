import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { queryKeys } from './query-keys'
import {
    APP_SSE_STALE_ONLY_PREFIXES,
    GAP_RESYNC_MAX_CONCURRENCY,
    GAP_RESYNC_STEP_TIMEOUT_MS,
    createGapResyncQueue,
    getAppSseResyncRefreshes,
    type GapResyncPriority
} from './sseResync'

/** Mirrors tanstack-query's default prefix match, without standing up a client. */
function matchesPrefix(key: readonly unknown[], prefix: readonly unknown[]): boolean {
    return prefix.every((part, index) => key[index] === part)
}

describe('getAppSseResyncRefreshes', () => {
    it('reads the open conversation and the session list first, the scratchlist after a non-resumed reconnect', () => {
        expect(getAppSseResyncRefreshes({ resumed: false }, false, 'session-1')).toEqual([
            { priority: 'high', queryKey: queryKeys.session('session-1') },
            { priority: 'high', queryKey: queryKeys.sessions },
            { priority: 'normal', queryKey: queryKeys.scratchlistSessionIds }
        ])
    })

    it('names no other conversation: its detail is not read on this resync\'s account', () => {
        const keys = getAppSseResyncRefreshes({ resumed: false }, false, 'session-1').map((refresh) => refresh.queryKey)
        expect(keys.some((prefix) => matchesPrefix(queryKeys.session('session-1'), prefix))).toBe(true)
        expect(keys.some((prefix) => matchesPrefix(queryKeys.session('session-2'), prefix))).toBe(false)
        // The message window is recovered separately, not by this resync.
        expect(keys.some((prefix) => matchesPrefix(queryKeys.messages('session-1'), prefix))).toBe(false)
        expect(APP_SSE_STALE_ONLY_PREFIXES).toEqual([['session']])
    })

    it('reads only the session list and the scratchlist when no conversation is open', () => {
        expect(getAppSseResyncRefreshes({ resumed: false }, false, null)).toEqual([
            { priority: 'high', queryKey: queryKeys.sessions },
            { priority: 'normal', queryKey: queryKeys.scratchlistSessionIds }
        ])
        expect(getAppSseResyncRefreshes({ resumed: false }, false)).toEqual(
            getAppSseResyncRefreshes({ resumed: false }, false, null)
        )
        expect(getAppSseResyncRefreshes({ resumed: false }, false, '')).toEqual(
            getAppSseResyncRefreshes({ resumed: false }, false, null)
        )
    })

    it('does not force a full resync when a reconnect was replayed', () => {
        expect(getAppSseResyncRefreshes({ resumed: true }, false, 'session-1')).toEqual([])
        expect(getAppSseResyncRefreshes({ resumed: true }, false, null)).toEqual([])
    })

    it('still resyncs on the first connection', () => {
        const first = getAppSseResyncRefreshes({ resumed: true }, true, 'session-1').map((refresh) => refresh.queryKey)
        expect(first).toContainEqual(queryKeys.session('session-1'))
        expect(first).toContainEqual(queryKeys.scratchlistSessionIds)
    })

    it('refetches only the open session while marking other cached sessions stale without fetching them', async () => {
        const client = new QueryClient({
            defaultOptions: { queries: { staleTime: 30_000, retry: false } }
        })
        const fetchSession1 = vi.fn(async () => ({ id: 'session-1' }))
        const fetchSession2 = vi.fn(async () => ({ id: 'session-2' }))

        const watchers = [
            new QueryObserver(client, { queryKey: queryKeys.session('session-1'), queryFn: fetchSession1 }),
            new QueryObserver(client, { queryKey: queryKeys.session('session-2'), queryFn: fetchSession2 })
        ].map((observer) => observer.subscribe(() => {}))
        await vi.waitFor(() => {
            expect(client.getQueryState(queryKeys.session('session-1'))?.status).toBe('success')
            expect(client.getQueryState(queryKeys.session('session-2'))?.status).toBe('success')
        })
        fetchSession1.mockClear()
        fetchSession2.mockClear()

        for (const queryKey of APP_SSE_STALE_ONLY_PREFIXES) {
            await client.invalidateQueries({ queryKey, refetchType: 'none' })
        }
        const refreshes = getAppSseResyncRefreshes({ resumed: false }, false, 'session-1')
        await Promise.all(refreshes.map((refresh) => client.invalidateQueries({ queryKey: refresh.queryKey })))

        expect(fetchSession1).toHaveBeenCalledTimes(1)
        expect(fetchSession2).toHaveBeenCalledTimes(0)
        // Cached session-2 detail is still marked stale so visiting session-2 later refreshes it.
        expect(client.getQueryState(queryKeys.session('session-2'))?.isInvalidated).toBe(true)

        for (const unsubscribe of watchers) unsubscribe()
        client.clear()
    })
})

describe('createGapResyncQueue', () => {
    function createDeferredTasks(priorities: GapResyncPriority[], isCancelledFor?: (index: number) => boolean) {
        const queue = createGapResyncQueue()
        const started: number[] = []
        const finished: number[] = []
        const resolvers = new Map<number, () => void>()
        let inFlight = 0
        let peakInFlight = 0

        const promises = priorities.map((priority, index) => queue.enqueue({
            priority,
            isCancelled: isCancelledFor ? () => isCancelledFor(index) : undefined,
            run: () => {
                started.push(index)
                inFlight += 1
                peakInFlight = Math.max(peakInFlight, inFlight)
                return new Promise<void>((resolve) => {
                    resolvers.set(index, () => {
                        inFlight -= 1
                        finished.push(index)
                        resolve()
                    })
                })
            }
        }))

        return {
            queue,
            started,
            finished,
            promises,
            peak: () => peakInFlight,
            resolve: (index: number) => {
                resolvers.get(index)?.()
                resolvers.delete(index)
            }
        }
    }

    it('caps concurrent gap resync tasks at 3 across 6 tasks and immediately starts the next as each finishes', async () => {
        expect(GAP_RESYNC_MAX_CONCURRENCY).toBe(3)
        const batch = createDeferredTasks(['high', 'high', 'high', 'normal', 'normal', 'normal'])

        expect(batch.started).toEqual([0, 1, 2])
        expect(batch.queue.stats()).toEqual({ inFlight: 3, queued: 3 })

        batch.resolve(1)
        await vi.waitFor(() => expect(batch.started).toEqual([0, 1, 2, 3]))
        expect(batch.peak()).toBe(3)

        batch.resolve(0)
        batch.resolve(2)
        await vi.waitFor(() => expect(batch.started).toEqual([0, 1, 2, 3, 4, 5]))
        expect(batch.peak()).toBe(3)

        batch.resolve(3)
        batch.resolve(4)
        batch.resolve(5)
        await Promise.all(batch.promises)

        expect(batch.peak()).toBe(3)
        expect(batch.finished).toEqual([1, 0, 2, 3, 4, 5])
        expect(batch.queue.stats()).toEqual({ inFlight: 0, queued: 0 })
    })

    it('fills the places of a batch by priority over the whole batch, whatever order it was asked in', async () => {
        // Asked for one at a time, each takes a free place as it comes: a read of the second lot asked for
        // third would leave before the message window asked for fourth, priority or no priority.
        const queue = createGapResyncQueue()
        const started: string[] = []
        const resolvers = new Map<string, () => void>()
        const task = (label: string, priority: GapResyncPriority) => ({
            priority,
            run: () => {
                started.push(label)
                return new Promise<void>((resolve) => { resolvers.set(label, resolve) })
            }
        })
        const promises = queue.enqueueBatch([task('detail', 'high'), task('list', 'high'), task('scratchlist', 'normal'), task('messages', 'high')])

        expect(started).toEqual(['detail', 'list', 'messages'])
        expect(queue.stats()).toEqual({ inFlight: 3, queued: 1 })

        resolvers.get('messages')?.()
        await vi.waitFor(() => expect(started).toEqual(['detail', 'list', 'messages', 'scratchlist']))
        resolvers.get('detail')?.()
        resolvers.get('list')?.()
        resolvers.get('scratchlist')?.()
        await Promise.all(promises)
        expect(queue.stats()).toEqual({ inFlight: 0, queued: 0 })
    })

    it('drains high-priority tasks ahead of queued normal-priority tasks', async () => {
        const queue = createGapResyncQueue()
        const started: string[] = []
        const resolvers = new Map<string, () => void>()
        const enqueue = (label: string, priority: GapResyncPriority) => queue.enqueue({
            priority,
            run: () => {
                started.push(label)
                return new Promise<void>((resolve) => { resolvers.set(label, resolve) })
            }
        })

        // Fill all 3 slots, then enqueue normal tasks followed by a high-priority task.
        const tasks = [
            enqueue('slot-1', 'high'),
            enqueue('slot-2', 'high'),
            enqueue('slot-3', 'high'),
            enqueue('normal-1', 'normal'),
            enqueue('normal-2', 'normal'),
            enqueue('urgent-4', 'high'),
        ]
        expect(started).toEqual(['slot-1', 'slot-2', 'slot-3'])

        resolvers.get('slot-1')?.()
        await vi.waitFor(() => expect(started).toEqual(['slot-1', 'slot-2', 'slot-3', 'urgent-4']))

        resolvers.get('slot-2')?.()
        await vi.waitFor(() => expect(started).toEqual(['slot-1', 'slot-2', 'slot-3', 'urgent-4', 'normal-1']))

        for (const label of ['slot-3', 'urgent-4', 'normal-1']) resolvers.get(label)?.()
        await vi.waitFor(() => expect(started).toEqual(['slot-1', 'slot-2', 'slot-3', 'urgent-4', 'normal-1', 'normal-2']))
        resolvers.get('normal-2')?.()
        await Promise.all(tasks)
    })

    it('cancels queued tasks when superseded by a newer sync token without disturbing tasks already in flight', async () => {
        let activeToken = 1
        const oldBatch = createDeferredTasks(
            ['high', 'high', 'high', 'normal', 'normal', 'normal'],
            () => activeToken !== 1
        )
        expect(oldBatch.started).toEqual([0, 1, 2])
        expect(oldBatch.queue.stats()).toEqual({ inFlight: 3, queued: 3 })

        // A newer reconnect supersedes token 1: queued tasks 3, 4, 5 are dropped and never started.
        activeToken = 2
        expect(oldBatch.queue.pruneCancelled()).toBe(3)
        expect(oldBatch.queue.stats()).toEqual({ inFlight: 3, queued: 0 })
        await Promise.all([oldBatch.promises[3], oldBatch.promises[4], oldBatch.promises[5]])

        const token2Started: number[] = []
        const nextTask = oldBatch.queue.enqueue({
            priority: 'high',
            isCancelled: () => activeToken !== 2,
            run: async () => { token2Started.push(1) }
        })

        oldBatch.resolve(0)
        oldBatch.resolve(1)
        oldBatch.resolve(2)
        await Promise.all([...oldBatch.promises, nextTask])

        expect(oldBatch.started).toEqual([0, 1, 2])
        expect(token2Started).toEqual([1])
        expect(oldBatch.queue.stats()).toEqual({ inFlight: 0, queued: 0 })
    })

    it('skips a queued task whose isCancelled flipped true even without an explicit prune', async () => {
        let cancelled = false
        const batch = createDeferredTasks(
            ['high', 'high', 'high', 'normal'],
            (index) => index === 3 && cancelled
        )
        expect(batch.started).toEqual([0, 1, 2])

        cancelled = true
        batch.resolve(0)
        batch.resolve(1)
        batch.resolve(2)
        await Promise.all(batch.promises)

        expect(batch.started).toEqual([0, 1, 2])
        expect(batch.queue.stats()).toEqual({ inFlight: 0, queued: 0 })
    })

    it('releases a slot when a task throws synchronously or rejects so later tasks still run', async () => {
        const queue = createGapResyncQueue({ maxConcurrency: 1 })
        const ran = vi.fn(async () => {})

        const syncFail = queue.enqueue({ run: () => { throw new Error('sync boom') } })
        const asyncFail = queue.enqueue({ run: async () => { throw new Error('async boom') } })
        const ok = queue.enqueue({ run: ran })

        await expect(syncFail).rejects.toThrow('sync boom')
        await expect(asyncFail).rejects.toThrow('async boom')
        await expect(ok).resolves.toBeUndefined()
        expect(ran).toHaveBeenCalledTimes(1)
        expect(queue.stats()).toEqual({ inFlight: 0, queued: 0 })
    })

    it('releases a wedged slot after stepTimeoutMs so a hanging GET cannot deadlock future resyncs', async () => {
        vi.useFakeTimers()
        try {
            const queue = createGapResyncQueue()
            const ranAfter = vi.fn(async () => {})
            const wedged = [
                queue.enqueue({ run: () => new Promise<void>(() => {}) }),
                queue.enqueue({ run: () => new Promise<void>(() => {}) }),
                queue.enqueue({ run: () => new Promise<void>(() => {}) }),
            ]
            const next = queue.enqueue({ run: ranAfter })

            expect(queue.stats()).toEqual({ inFlight: 3, queued: 1 })
            expect(ranAfter).not.toHaveBeenCalled()

            await vi.advanceTimersByTimeAsync(GAP_RESYNC_STEP_TIMEOUT_MS + 1)
            await Promise.all([...wedged, next])

            expect(ranAfter).toHaveBeenCalledTimes(1)
            expect(queue.stats()).toEqual({ inFlight: 0, queued: 0 })
        } finally {
            vi.useRealTimers()
        }
    })

    it('shares one slot when two streams enqueue the same dedupe key while it is in flight', async () => {
        const queue = createGapResyncQueue()
        let finishMessages: () => void = () => {}
        const messagesRun = vi.fn(() => new Promise<void>((resolve) => { finishMessages = resolve }))
        const detailRun = vi.fn(async () => {})
        const listRun = vi.fn(async () => {})

        // Session stream asks for message recovery first; global stream asks for the same key 1 ms later
        // alongside detail + list. Sharing the key leaves both other slots free for detail + list at once.
        const fromSession = queue.enqueue({ key: 'messages:s1', priority: 'high', run: messagesRun })
        const fromGlobal = queue.enqueue({ key: 'messages:s1', priority: 'high', run: messagesRun })
        const detail = queue.enqueue({ priority: 'high', run: detailRun })
        const list = queue.enqueue({ priority: 'high', run: listRun })

        expect(messagesRun).toHaveBeenCalledTimes(1)
        expect(detailRun).toHaveBeenCalledTimes(1)
        expect(listRun).toHaveBeenCalledTimes(1)
        expect(queue.stats()).toEqual({ inFlight: 3, queued: 0 })

        finishMessages()
        await Promise.all([fromSession, fromGlobal, detail, list])
        expect(queue.stats()).toEqual({ inFlight: 0, queued: 0 })
    })
})
