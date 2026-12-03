import { queryKeys } from './query-keys'

export type SseConnectInfo = { resumed: boolean }
export type QueryKey = readonly unknown[]

/**
 * When a step of a resync goes out.
 *
 *   high    the session list and the open conversation (its detail, its messages): what the screen waits for
 *   normal  what nothing on screen is held up by this second: the scratchlist, model catalogs
 */
export type GapResyncPriority = 'high' | 'normal'

export type GapResyncRefresh = {
    priority: GapResyncPriority
    queryKey: QueryKey
}

/**
 * Query prefixes a resync only marks out of date, never reads on its account: every conversation's cached
 * detail. Marked, a conversation opened later is read again rather than shown as it was before the gap
 * (its `staleTime` would otherwise vouch for it); read here, they were dozens of session GETs on a line
 * that had only just come back. The open conversation's own is read again by name, below.
 */
export const APP_SSE_STALE_ONLY_PREFIXES: readonly QueryKey[] = [
    ['session'],
]

/**
 * What is read again after a connection the hub could not replay, in the order it matters: the open
 * conversation's detail and the session list first, the scratchlist once nothing of the first lot is
 * waiting. The message window is recovered by `recoverWindowAfterGapResume`, not here.
 */
export function getAppSseResyncRefreshes(
    info: SseConnectInfo,
    isFirstConnect: boolean,
    selectedSessionId: string | null = null
): GapResyncRefresh[] {
    if (info.resumed && !isFirstConnect) {
        return []
    }

    const sessionId = typeof selectedSessionId === 'string' && selectedSessionId.length > 0
        ? selectedSessionId
        : null

    const refreshes: GapResyncRefresh[] = []
    if (sessionId) {
        refreshes.push({ priority: 'high', queryKey: queryKeys.session(sessionId) })
    }
    refreshes.push({ priority: 'high', queryKey: queryKeys.sessions })
    refreshes.push({ priority: 'normal', queryKey: queryKeys.scratchlistSessionIds })
    return refreshes
}

/**
 * How much of the line a resync may hold at once. Everything it has to read used to leave together: on a
 * gap, five requests at one moment (the list, the detail, the model catalogs, the catch-up, then the
 * full page), on a line that had just come back and has the least to spare.
 */
export const GAP_RESYNC_MAX_CONCURRENCY = 3

/**
 * How long one step may hold its place. A request the line never answers keeps its promise pending for as
 * long as the browser does (minutes), and three of those leave no place for the resync that follows. Past
 * this the place is given back, and the step is over for the resync whatever becomes of its request.
 */
export const GAP_RESYNC_STEP_TIMEOUT_MS = 30_000

export type GapResyncTask = {
    /** Starts when a place is its turn. Settled, it gives the place back. */
    run: () => unknown | Promise<unknown>
    priority?: GapResyncPriority
    /**
     * Optional dedupe key: when a task with the same key is already running, a second caller shares that
     * in-flight promise instead of taking a second slot waiting on the same work (both SSE streams can ask
     * to recover the same conversation's message window within a millisecond of each other).
     */
    key?: string
    /**
     * Asked when its turn comes, and by `pruneCancelled`: a task this answers true to is let go without
     * running, and its promise is kept (resolved): the resync that asked for it is over for that step.
     */
    isCancelled?: () => boolean
}

export type GapResyncQueue = {
    /** Queues the task and returns a promise settled when the task is over: done, failed, let go or timed out. */
    enqueue: (task: GapResyncTask) => Promise<void>
    /**
     * Queues every task before any of them starts, then fills the places by priority. Asked for one at a
     * time, each takes a free place as it comes, and the order they were asked in is the order they leave
     * in — priority only orders what is already waiting.
     */
    enqueueBatch: (tasks: GapResyncTask[]) => Promise<void>[]
    stats: () => { inFlight: number; queued: number }
    /** Lets go of every waiting task whose `isCancelled` says so; returns how many. What is running goes on. */
    pruneCancelled: () => number
}

export function createGapResyncQueue(
    options: { maxConcurrency?: number; stepTimeoutMs?: number } = {}
): GapResyncQueue {
    const maxConcurrency = options.maxConcurrency ?? GAP_RESYNC_MAX_CONCURRENCY
    const stepTimeoutMs = options.stepTimeoutMs ?? GAP_RESYNC_STEP_TIMEOUT_MS

    type Waiting = {
        task: GapResyncTask
        promise: Promise<void>
        resolve: () => void
        reject: (error: unknown) => void
    }
    const waiting: Waiting[] = []
    const inFlightByKey = new Map<string, Promise<void>>()
    let inFlight = 0

    /** What was let go without running is over for its resync, as what ran and what failed are for theirs. */
    const letGo = (entry: Waiting): void => {
        entry.resolve()
    }

    /** Starts one task, and gives its place back when it settles, fails, or has held it long enough. */
    const start = (entry: Waiting): void => {
        inFlight += 1
        const key = entry.task.key
        if (key) inFlightByKey.set(key, entry.promise)
        let over = false
        let failure: { error: unknown } | undefined
        let watch: ReturnType<typeof setTimeout> | undefined
        const release = (): void => {
            if (over) return
            over = true
            if (watch !== undefined) clearTimeout(watch)
            if (key && inFlightByKey.get(key) === entry.promise) inFlightByKey.delete(key)
            inFlight -= 1
            if (failure) entry.reject(failure.error)
            else entry.resolve()
            pump()
        }
        try {
            const outcome = entry.task.run()
            Promise.resolve(outcome).then(release, (error: unknown) => {
                failure = { error }
                release()
            })
        } catch (error) {
            failure = { error }
            release()
            return
        }
        if (!over) watch = setTimeout(release, stepTimeoutMs)
    }

    /** Fills the free places: the first lot before the rest, each in the order it was asked for. */
    const pump = (): void => {
        while (inFlight < maxConcurrency) {
            let index = waiting.findIndex((entry) => (entry.task.priority ?? 'normal') === 'high')
            if (index === -1) index = 0
            const entry = waiting[index]
            if (!entry) return
            waiting.splice(index, 1)
            if (entry.task.isCancelled?.()) {
                letGo(entry)
                continue
            }
            const existing = entry.task.key ? inFlightByKey.get(entry.task.key) : undefined
            if (existing) {
                existing.then(entry.resolve, entry.reject)
                continue
            }
            start(entry)
        }
    }

    /** Puts one task in line; returns its promise, or that of the same work already in flight. Starts nothing. */
    const lineUp = (task: GapResyncTask): Promise<void> => {
        if (task.key) {
            const running = inFlightByKey.get(task.key)
            if (running) return running
        }
        let resolve!: () => void
        let reject!: (error: unknown) => void
        const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej })
        waiting.push({ task, promise, resolve, reject })
        return promise
    }

    return {
        enqueue: (task) => {
            const promise = lineUp(task)
            pump()
            return promise
        },
        enqueueBatch: (tasks) => {
            const promises = tasks.map(lineUp)
            pump()
            return promises
        },
        stats: () => ({ inFlight, queued: waiting.length }),
        pruneCancelled: () => {
            let count = 0
            for (let index = waiting.length - 1; index >= 0; index -= 1) {
                const entry = waiting[index]
                if (!entry.task.isCancelled?.()) continue
                waiting.splice(index, 1)
                count += 1
                letGo(entry)
            }
            return count
        },
    }
}

/**
 * The one queue the app's resyncs go through: the global stream's reconnect resync in `App` and the open
 * conversation's own stream handshake. One line, so one queue, whatever asked.
 */
export const appGapResyncQueue: GapResyncQueue = createGapResyncQueue()

