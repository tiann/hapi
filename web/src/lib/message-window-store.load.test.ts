import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from '@/api/client'
import type { DecryptedMessage, MessagesResponse } from '@/types/api'
import {
    TAIL_SYNC_PAGE_TIMEOUT_MESSAGE,
    TAIL_SYNC_PAGE_TIMEOUT_MS,
    TAIL_SYNC_RETRY_BASE_MS,
    TAIL_SYNC_RETRY_MAX_MS,
    clearMessageWindow,
    getMessageWindowLoadStatus,
    getMessageWindowState,
    recoverWindowAfterGapResume,
    retryTailSyncMessages,
    subscribeMessageWindow,
    syncTailMessages,
    type MessageWindowLoadStatus,
    type MessageWindowState,
} from '@/lib/message-window-store'

/**
 * What a load of the window's messages looks like when the line is weak: a page
 * that never comes, a sync that fails, and what the window does about it.
 */

const touched = new Set<string>()
function sessionId(name: string): string {
    const id = `load-${name}`
    touched.add(id)
    return id
}

type Query = NonNullable<Parameters<ApiClient['getMessages']>[1]>

function rows(from: number, to: number): DecryptedMessage[] {
    return Array.from({ length: to - from + 1 }, (_, index) => {
        const seq = from + index
        return {
            id: `m${seq}`,
            seq,
            localId: null,
            content: { role: 'agent', content: { type: 'text', text: `row ${seq}` } },
            createdAt: seq * 10,
            invokedAt: seq * 10
        } as DecryptedMessage
    })
}

function pageOf(direction: 'latest' | 'after', messages: DecryptedMessage[], epoch = 1, fields: Partial<MessagesResponse['page']> = {}): MessagesResponse {
    return {
        messages,
        page: {
            direction, limit: 200, epoch, reset: false,
            nextBeforeAt: null, nextBeforeSeq: null,
            nextAfterAt: null, nextAfterSeq: null, snapshotHeadAt: null, snapshotHeadSeq: null, hasMore: false,
            ...fields
        }
    }
}

const latest = (messages: DecryptedMessage[], epoch = 1): MessagesResponse => pageOf('latest', messages, epoch)
/** A catch-up's answer: the rows after the cursor, here none. */
const nothingAfter = (at: number, seq: number): MessagesResponse => (
    pageOf('after', [], 1, { nextAfterAt: at, nextAfterSeq: seq, snapshotHeadAt: at, snapshotHeadSeq: seq })
)

function createApi(getMessages: ApiClient['getMessages']): ApiClient {
    return { getMessages, getMessageContext: async () => null } as unknown as ApiClient
}

/** A state with only the fields the status reads; everything else as a new window's. */
function stateOf(overrides: Partial<MessageWindowState>): MessageWindowState {
    return {
        sessionId: 'status',
        messages: [],
        hasMore: false,
        oldestSeq: null,
        newestSeq: null,
        epoch: null,
        isSyncingTail: false,
        preferLatestOnActivation: false,
        isLoadingMore: false,
        warning: null,
        loadFailed: false,
        viewMode: 'tail',
        requiresLatestReset: false,
        pendingGapRecovery: false,
        hasMoreNewer: false,
        messagesVersion: 0,
        historyVersion: 0,
        tailRevision: 0,
        ...overrides
    }
}

/** Fake timers do not move Date here: the tests keep their own clock, advanced with the timers. */
let clock = 0
async function advance(ms: number): Promise<void> {
    clock += ms
    await vi.advanceTimersByTimeAsync(ms)
}

beforeEach(() => {
    sessionStorage.clear()
    clock = 0
})

afterEach(() => {
    for (const id of touched) clearMessageWindow(id)
    touched.clear()
    sessionStorage.clear()
    vi.restoreAllMocks()
    vi.useRealTimers()
})

describe('getMessageWindowLoadStatus', () => {
    const status = (overrides: Partial<MessageWindowState>): MessageWindowLoadStatus => (
        getMessageWindowLoadStatus(stateOf(overrides))
    )

    it('is loading while nothing has been read: a new window, and one whose first page is out', () => {
        expect(status({})).toBe('loading')
        expect(status({ isSyncingTail: true })).toBe('loading')
    })

    it('is empty once the hub answered with no messages, with the sync still running or done', () => {
        // The first page of an empty conversation landed; nothing else is on its way.
        expect(status({ epoch: 0, isSyncingTail: true })).toBe('empty')
        expect(status({ epoch: 0 })).toBe('empty')
    })

    it('is failed after a sync that failed, and retrying while the next one runs', () => {
        expect(status({ loadFailed: true, warning: 'Failed to fetch' })).toBe('failed')
        expect(status({ loadFailed: true, warning: 'Failed to fetch', isSyncingTail: true })).toBe('retrying')
        // With the cache's rows on screen, it is the same failure.
        expect(status({ loadFailed: true, warning: 'x', messages: rows(1, 5), epoch: 1, isSyncingTail: true })).toBe('retrying')
        expect(status({ loadFailed: true, warning: 'x', messages: rows(1, 5), epoch: 1 })).toBe('failed')
    })

    it('is reconciling while rows are on screen and the recovery after a gap, or a cached re-entry, reads the rest', () => {
        expect(status({ messages: rows(1, 5), epoch: 1, isSyncingTail: true, pendingGapRecovery: true })).toBe('reconciling')
        expect(status({ messages: rows(1, 5), epoch: 1, isSyncingTail: true, preferLatestOnActivation: true })).toBe('reconciling')
    })

    it('is ready for a current window, and for a sync the tail ticker asked for', () => {
        expect(status({ messages: rows(1, 5), epoch: 1 })).toBe('ready')
        expect(status({ messages: rows(1, 5), epoch: 1, isSyncingTail: true })).toBe('ready')
    })

    it('does not read the warning of an older-page load as a failed load of the conversation', () => {
        expect(status({ messages: rows(1, 5), epoch: 1, warning: 'Failed to fetch' })).toBe('ready')
    })
})

describe('a page of a tail sync that never comes', () => {
    it('fails the sync once it has taken longer than the timeout, and the load reads as failed', async () => {
        vi.useFakeTimers()
        const id = sessionId('timeout')
        const signals: AbortSignal[] = []
        const api = createApi((_sessionId, _query, signal) => {
            signals.push(signal!)
            // The request stays out: the line is alive and says nothing.
            return new Promise<MessagesResponse>(() => {})
        })

        const sync = syncTailMessages(api, id)
        await advance(0)
        await advance(TAIL_SYNC_PAGE_TIMEOUT_MS - 1)
        expect(getMessageWindowState(id).isSyncingTail).toBe(true)
        expect(getMessageWindowLoadStatus(getMessageWindowState(id))).toBe('loading')

        await advance(1)
        await sync

        expect(getMessageWindowState(id)).toMatchObject({
            isSyncingTail: false,
            loadFailed: true,
            warning: TAIL_SYNC_PAGE_TIMEOUT_MESSAGE
        })
        expect(getMessageWindowLoadStatus(getMessageWindowState(id))).toBe('failed')
        // The request is cut, not only stopped being waited for.
        expect(signals).toHaveLength(1)
        expect(signals[0]!.aborted).toBe(true)
        expect((signals[0]!.reason as Error).message).toBe(TAIL_SYNC_PAGE_TIMEOUT_MESSAGE)
    })

    it('cuts the request on the wire: the window store hands the deadline to fetch through ApiClient', async () => {
        vi.useFakeTimers()
        const originalFetch = globalThis.fetch
        const inits: RequestInit[] = []
        globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
            inits.push(init ?? {})
            return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
            })
        }) as unknown as typeof globalThis.fetch
        const id = sessionId('wire')
        try {
            const sync = syncTailMessages(new ApiClient('test-token'), id)
            await advance(TAIL_SYNC_PAGE_TIMEOUT_MS)
            await sync
            expect(inits).toHaveLength(1)
            expect(inits[0]!.signal?.aborted).toBe(true)
            expect(getMessageWindowState(id)).toMatchObject({
                loadFailed: true,
                warning: TAIL_SYNC_PAGE_TIMEOUT_MESSAGE
            })
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    it('cuts a catch-up page that never comes as well', async () => {
        vi.useFakeTimers()
        const id = sessionId('timeout-catch-up')
        // A window with a cursor: its sync is a catch-up from that cursor.
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: rows(1, 3),
            hasMore: true,
            oldestPositionAt: 10,
            oldestPositionSeq: 1,
            newestPositionAt: 30,
            newestPositionSeq: 3,
            epoch: 1,
            requiresLatestReset: false
        }))
        const api = createApi(() => new Promise<MessagesResponse>(() => {}))

        const sync = syncTailMessages(api, id)
        await advance(TAIL_SYNC_PAGE_TIMEOUT_MS)
        await sync

        expect(getMessageWindowState(id)).toMatchObject({
            isSyncingTail: false,
            loadFailed: true,
            warning: TAIL_SYNC_PAGE_TIMEOUT_MESSAGE
        })
        // The rows the cache held are still on screen: it reads as a failed refresh.
        expect(getMessageWindowLoadStatus(getMessageWindowState(id))).toBe('failed')
    })

    it('a page that lands inside the timeout is applied', async () => {
        vi.useFakeTimers()
        const id = sessionId('in-time')
        const api = createApi(async (_sessionId, _query, signal) => {
            // Lands a moment before the deadline; it ends when the sync stops waiting or the signal aborts.
            const request = signal!
            return await new Promise<MessagesResponse>((resolve, reject) => {
                const timer = setTimeout(() => resolve(latest(rows(1, 5))), TAIL_SYNC_PAGE_TIMEOUT_MS - 1_000)
                request.addEventListener('abort', () => {
                    clearTimeout(timer)
                    reject(request.reason)
                })
            })
        })

        const sync = syncTailMessages(api, id)
        await advance(TAIL_SYNC_PAGE_TIMEOUT_MS)
        await sync

        expect(getMessageWindowState(id)).toMatchObject({ isSyncingTail: false, loadFailed: false, warning: null })
        expect(getMessageWindowState(id).messages).toHaveLength(5)
    })
})

describe('a tail sync that failed', () => {
    /** An api that fails for as long as `line.failing` reads true; records when on the clock each page was asked for. */
    function flakyApi() {
        const askedAt: number[] = []
        const line = { failing: true }
        const api = createApi(async (_sessionId, _query) => {
            askedAt.push(clock)
            if (line.failing) throw new Error('Failed to fetch')
            return latest(rows(1, 5))
        })
        return { askedAt, line, api }
    }

    it('is tried again on its own while someone is watching: after two seconds, then four, then eight', async () => {
        vi.useFakeTimers()
        const id = sessionId('cadence')
        const { askedAt, line, api } = flakyApi()
        subscribeMessageWindow(id, () => {})

        void syncTailMessages(api, id)
        await advance(0)
        expect(askedAt).toEqual([0])
        expect(getMessageWindowLoadStatus(getMessageWindowState(id))).toBe('failed')

        await advance(TAIL_SYNC_RETRY_BASE_MS - 1)
        expect(askedAt).toEqual([0])
        await advance(1)
        expect(askedAt).toEqual([0, 2_000])

        await advance(2 * TAIL_SYNC_RETRY_BASE_MS - 1)
        expect(askedAt).toEqual([0, 2_000])
        await advance(1)
        expect(askedAt).toEqual([0, 2_000, 6_000])

        await advance(4 * TAIL_SYNC_RETRY_BASE_MS - 1)
        expect(askedAt).toHaveLength(3)
        line.failing = false
        await advance(1)
        expect(askedAt).toEqual([0, 2_000, 6_000, 14_000])

        // The fourth attempt landed: the load is over and nothing is asked again.
        expect(getMessageWindowState(id)).toMatchObject({ loadFailed: false, warning: null, isSyncingTail: false })
        expect(getMessageWindowLoadStatus(getMessageWindowState(id))).toBe('ready')
        await advance(2 * TAIL_SYNC_RETRY_MAX_MS)
        expect(askedAt).toHaveLength(4)
    })

    it('is not put off by a sync something else asked for and that failed: the event stream\'s handshake connecting', async () => {
        vi.useFakeTimers()
        const id = sessionId('handshake')
        const askedAt: number[] = []
        const line = { failing: true }
        // The page opens and the first page is refused; the stream's handshake then connects and asks for a recovery.
        const api = createApi(async (_sessionId, _query) => {
            askedAt.push(clock)
            if (line.failing) throw new Error('Failed to fetch')
            return latest(rows(1, 5))
        })
        subscribeMessageWindow(id, () => {})
        void syncTailMessages(api, id)
        await advance(0)
        await advance(500)
        recoverWindowAfterGapResume(api, id)
        await advance(0)
        recoverWindowAfterGapResume(api, id)
        await advance(0)
        expect(askedAt).toEqual([0, 500, 500])

        line.failing = false
        // Two seconds after the first failure, not four or eight after the last.
        await advance(TAIL_SYNC_RETRY_BASE_MS - 500)
        expect(askedAt).toEqual([0, 500, 500, 2_000])
        expect(getMessageWindowLoadStatus(getMessageWindowState(id))).toBe('ready')
    })

    it('waits no longer than the maximum between attempts', async () => {
        vi.useFakeTimers()
        const id = sessionId('cap')
        const { askedAt, api } = flakyApi()
        subscribeMessageWindow(id, () => {})
        void syncTailMessages(api, id)
        // 2 + 4 + 8 + 16: the fifth attempt is the first to wait for the maximum.
        for (const wait of [2_000, 4_000, 8_000, 16_000]) await advance(wait)
        expect(askedAt).toEqual([0, 2_000, 6_000, 14_000, 30_000])
        await advance(TAIL_SYNC_RETRY_MAX_MS - 1)
        expect(askedAt).toHaveLength(5)
        await advance(1)
        expect(askedAt).toEqual([0, 2_000, 6_000, 14_000, 30_000, 60_000])
    })

    it('says the load is retrying while the next attempt is out', async () => {
        vi.useFakeTimers()
        const id = sessionId('retrying')
        const line = { mode: 'refuse' as 'refuse' | 'silent' }
        const api = createApi((_sessionId, _query, signal) => {
            if (line.mode === 'refuse') return Promise.reject(new Error('Failed to fetch'))
            // The line now stays silent instead of refusing.
            return new Promise<MessagesResponse>((_resolve, reject) => {
                signal?.addEventListener('abort', () => reject(signal.reason))
            })
        })
        subscribeMessageWindow(id, () => {})
        void syncTailMessages(api, id)
        await advance(0)
        expect(getMessageWindowLoadStatus(getMessageWindowState(id))).toBe('failed')

        line.mode = 'silent'
        void retryTailSyncMessages(api, id)
        await advance(0)
        expect(getMessageWindowState(id).isSyncingTail).toBe(true)
        expect(getMessageWindowLoadStatus(getMessageWindowState(id))).toBe('retrying')

        // This attempt is given up on too: a failure like the first.
        await advance(TAIL_SYNC_PAGE_TIMEOUT_MS)
        expect(getMessageWindowLoadStatus(getMessageWindowState(id))).toBe('failed')
    })

    it('is not tried again while nobody is watching the window', async () => {
        vi.useFakeTimers()
        const id = sessionId('unwatched')
        const { askedAt, api } = flakyApi()
        void syncTailMessages(api, id)
        await advance(0)
        await advance(2 * TAIL_SYNC_RETRY_MAX_MS)
        expect(askedAt).toEqual([0])
    })

    it('is not tried again while the page is hidden: being shown again is that page\'s own resync', async () => {
        vi.useFakeTimers()
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
        const id = sessionId('hidden')
        const { askedAt, api } = flakyApi()
        subscribeMessageWindow(id, () => {})
        void syncTailMessages(api, id)
        await advance(0)
        visibility.mockReturnValue('hidden')
        await advance(TAIL_SYNC_RETRY_BASE_MS + 1)
        expect(askedAt).toEqual([0])
    })

    it('is tried at once when the reader asks, and the retries that follow start their count over', async () => {
        vi.useFakeTimers()
        const id = sessionId('manual')
        const { askedAt, api } = flakyApi()
        subscribeMessageWindow(id, () => {})
        void syncTailMessages(api, id)
        await advance(0)
        await advance(TAIL_SYNC_RETRY_BASE_MS)
        expect(askedAt).toEqual([0, 2_000])
        // Two in a row: the next automatic attempt would be four seconds out. The reader presses Retry first.
        await advance(500)
        void retryTailSyncMessages(api, id)
        await advance(0)
        expect(askedAt).toEqual([0, 2_000, 2_500])
        // That one failed too, and counts as a first failure.
        await advance(TAIL_SYNC_RETRY_BASE_MS)
        expect(askedAt).toEqual([0, 2_000, 2_500, 4_500])
    })

    it('a failed open is retried as the open it was: its first page, small', async () => {
        vi.useFakeTimers()
        const id = sessionId('retry-open')
        const queries: Query[] = []
        let fail = true
        const api = createApi(async (_sessionId, query) => {
            queries.push(query)
            if (fail) throw new Error('Failed to fetch')
            return query.limit === 20 ? latest(rows(1, 20)) : latest(rows(1, 60))
        })
        subscribeMessageWindow(id, () => {})
        void syncTailMessages(api, id)
        await advance(0)
        expect(queries.map((query) => query.limit)).toEqual([20])
        expect(getMessageWindowLoadStatus(getMessageWindowState(id))).toBe('failed')

        fail = false
        await advance(TAIL_SYNC_RETRY_BASE_MS)
        expect(queries.map((query) => query.limit)).toEqual([20, 20])
        expect(getMessageWindowState(id).messages).toHaveLength(20)
        expect(getMessageWindowLoadStatus(getMessageWindowState(id))).toBe('ready')
    })

    it('a cached window whose open failed is retried as the catch-up that open is, keeping its rows until the page lands', async () => {
        vi.useFakeTimers()
        const id = sessionId('retry-cached')
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: rows(41, 60),
            hasMore: true,
            oldestPositionAt: 410,
            oldestPositionSeq: 41,
            newestPositionAt: 600,
            newestPositionSeq: 60,
            epoch: 1,
            requiresLatestReset: false
        }))
        const queries: Query[] = []
        let fail = true
        const api = createApi(async (_sessionId, query) => {
            queries.push(query)
            if (fail) throw new Error('Failed to fetch')
            return query.afterAt !== undefined ? nothingAfter(query.afterAt!, query.afterSeq!) : latest(rows(41, 60))
        })
        subscribeMessageWindow(id, () => {})
        // Opened as the session page opens it: the cached rows are shown and caught up from their tail.
        activateForOpen(id)
        void syncTailMessages(api, id)
        await advance(0)
        expect(getMessageWindowLoadStatus(getMessageWindowState(id))).toBe('failed')
        expect(getMessageWindowState(id).messages).toHaveLength(20)

        fail = false
        await advance(TAIL_SYNC_RETRY_BASE_MS)
        // The catch-up from the cached tail again: the open it was. The cached rows are kept all along.
        expect(queries.map((query) => query.afterAt)).toEqual([600, 600])
        expect(getMessageWindowState(id).messages).toHaveLength(20)
        expect(getMessageWindowLoadStatus(getMessageWindowState(id))).toBe('ready')
    })
})

/** Hydrates the window's cached rows the way `getState` does on first read, before a sync is asked for. */
function activateForOpen(id: string): void {
    getMessageWindowState(id)
}
