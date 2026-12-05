import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from '@/api/client'
import type { DecryptedMessage, MessagesResponse } from '@/types/api'
import {
    TAIL_SYNC_PAGE_TIMEOUT_MESSAGE,
    TAIL_SYNC_PAGE_TIMEOUT_MS,
    activateMessageWindow,
    cancelOlderMessageLoad,
    clearMessageWindow,
    fetchNewerMessages,
    fetchOlderMessages,
    getMessageWindowLoadStatus,
    getMessageWindowState,
    loadMessageContext,
    recoverWindowAfterGapResume,
    setMessageWindowTargetLock,
    subscribeMessageWindow,
    syncTailMessages,
} from '@/lib/message-window-store'

/**
 * A request nobody is waiting for any more is cut where it is, instead of
 * going on reading the line: what the window store does when one sync takes
 * the place of another, when a targeted load takes the window, and when the
 * reader stops an older page.
 */

const touched = new Set<string>()
function sessionId(name: string): string {
    const id = `supersede-${name}`
    touched.add(id)
    return id
}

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

function pageOf(direction: 'latest' | 'after' | 'before', messages: DecryptedMessage[], epoch = 1, fields: Partial<MessagesResponse['page']> = {}): MessagesResponse {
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

const cachedTail = (epoch = 1): MessagesResponse => pageOf('latest', rows(41, 60), epoch, {
    hasMore: true, nextBeforeAt: 410, nextBeforeSeq: 41, snapshotHeadAt: 600, snapshotHeadSeq: 60
})

function createApi(getMessages: ApiClient['getMessages']): ApiClient {
    return { getMessages, getMessageContext: async () => null } as unknown as ApiClient
}

/** A cached window of rows 41..60 read under `epoch`, as a reader comes back to it. */
function persist(id: string, epoch = 1): void {
    sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
        messages: rows(41, 60),
        hasMore: true,
        oldestPositionAt: 410,
        oldestPositionSeq: 41,
        newestPositionAt: 600,
        newestPositionSeq: 60,
        epoch,
        requiresLatestReset: false
    }))
}

/** The window a landed cold open leaves: rows 41..60, with an older page still to read. */
async function landedWindow(id: string): Promise<ApiClient> {
    const api = createApi(async () => cachedTail())
    await syncTailMessages(api, id)
    return api
}

/** A line that holds every page until it is cut, and notes when each was asked and with what signal. */
function heldLine() {
    const askedAt: number[] = []
    const signals: Array<AbortSignal | undefined> = []
    const api = createApi((_sessionId, _query, signal) => {
        askedAt.push(clock)
        signals.push(signal)
        return new Promise<MessagesResponse>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    })
    return { api, askedAt, signals }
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
    vi.useFakeTimers()
})

afterEach(() => {
    for (const id of touched) clearMessageWindow(id)
    touched.clear()
    sessionStorage.clear()
    vi.restoreAllMocks()
    vi.useRealTimers()
})

describe('a tail sync that something supersedes', () => {
    it('has its request cut at once when a gap recovery supersedes it', async () => {
        const id = sessionId('gap')
        persist(id)
        const { api, askedAt, signals } = heldLine()
        void syncTailMessages(api, id)
        await advance(0)

        // The event stream's handshake reports a gap while that sync is out.
        void recoverWindowAfterGapResume(api, id)
        await advance(0)

        // The request nothing can use any more is cut where it is.
        expect(signals[0]?.aborted).toBe(true)
        // It is not read as a page that never came: it is the supersession that ended it.
        expect((signals[0]?.reason as { superseded?: unknown } | undefined)?.superseded).toBe(true)
        expect((signals[0]?.reason as Error | undefined)?.message).not.toBe(TAIL_SYNC_PAGE_TIMEOUT_MESSAGE)
        // The recovery's own request left at once, not once the old one had come back on its own.
        expect(askedAt).toEqual([0, 0])
        expect(getMessageWindowState(id)).toMatchObject({
            isSyncingTail: true,
            pendingGapRecovery: true,
            loadFailed: false,
            warning: null
        })
    })

    it('has its request cut when a targeted load takes the window, leaving neither a failure nor a pending activation', async () => {
        const id = sessionId('targeted')
        persist(id)
        activateMessageWindow(id)
        const { api, signals } = heldLine()
        void syncTailMessages(api, id)
        await advance(0)

        // A search hit is opened on this session: its load takes the window.
        setMessageWindowTargetLock(id, true)
        expect(signals[0]?.aborted).toBe(true)
        await advance(0)

        expect(getMessageWindowState(id)).toMatchObject({
            isSyncingTail: false,
            loadFailed: false,
            warning: null
        })
        expect(getMessageWindowLoadStatus(getMessageWindowState(id))).toBe('ready')
        setMessageWindowTargetLock(id, false)
    })

    it('goes on reading for a window nobody is watching: a re-entry finds the rows it asked for', async () => {
        const id = sessionId('unwatched')
        let land: (response: MessagesResponse) => void = () => {}
        const signals: Array<AbortSignal | undefined> = []
        const api = createApi((_sessionId, _query, signal) => {
            signals.push(signal)
            return new Promise<MessagesResponse>((resolve, reject) => {
                land = resolve
                signal?.addEventListener('abort', () => reject(signal!.reason), { once: true })
            })
        })
        const unsubscribe = subscribeMessageWindow(id, () => {})
        void syncTailMessages(api, id)
        await advance(0)

        // The reader leaves the page while the first page is out.
        unsubscribe()
        expect(signals[0]?.aborted).toBe(false)

        // The page lands all the same and is kept for the next visit.
        land(pageOf('latest', rows(1, 5)))
        await advance(0)
        expect(getMessageWindowState(id).messages).toHaveLength(5)
        expect(getMessageWindowState(id)).toMatchObject({ isSyncingTail: false, loadFailed: false })
    })

    it('on the wire: the superseded request\'s fetch is cut, and the one after it goes out at once', async () => {
        const originalFetch = globalThis.fetch
        const inits: RequestInit[] = []
        globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
            inits.push(init ?? {})
            return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
            })
        }) as unknown as typeof globalThis.fetch
        const id = sessionId('wire')
        try {
            persist(id)
            const api = new ApiClient('test-token')
            void syncTailMessages(api, id)
            await advance(0)
            void recoverWindowAfterGapResume(api, id)
            await advance(0)

            expect(inits).toHaveLength(2)
            expect(inits[0]!.signal?.aborted).toBe(true)
            expect(inits[1]!.signal?.aborted).toBe(false)
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    it('does not turn a superseded sync into a failed load', async () => {
        const id = sessionId('not-failed')
        const { api } = heldLine()
        subscribeMessageWindow(id, () => {})
        void syncTailMessages(api, id)
        await advance(0)
        setMessageWindowTargetLock(id, true)
        await advance(TAIL_SYNC_PAGE_TIMEOUT_MS + 1)
        // Past the timeout, the cut request is not read as a page that never came.
        expect(getMessageWindowState(id)).toMatchObject({ loadFailed: false, warning: null })
        setMessageWindowTargetLock(id, false)
    })
})

describe('a paging request that nothing is waiting for any more', () => {
    it('is cut when a tail sync supersedes the older page, and the load ends as stopped without it', async () => {
        const id = sessionId('older-superseded')
        await landedWindow(id)
        const { api, signals } = heldLine()

        const loading = fetchOlderMessages(api, id)
        await advance(0)
        expect(getMessageWindowState(id).isLoadingMore).toBe(true)

        // A sync of the window's tail (the ticker's, or the one made on coming back to the page)
        // spends the older page's generation: nothing of that page can be applied now.
        void syncTailMessages(api, id)
        await advance(0)

        expect(signals[0]?.aborted).toBe(true)
        expect(await loading).toEqual({ kind: 'stopped', reason: 'invalidated' })
        expect(getMessageWindowState(id)).toMatchObject({ isLoadingMore: false, warning: null, loadFailed: false })
    })

    it('is cut when the reader stops the older page', async () => {
        const id = sessionId('older-stopped')
        await landedWindow(id)
        const { api, signals } = heldLine()

        const loading = fetchOlderMessages(api, id)
        await advance(0)
        cancelOlderMessageLoad(id)

        expect(signals[0]?.aborted).toBe(true)
        expect(await loading).toEqual({ kind: 'stopped', reason: 'invalidated' })
        expect(getMessageWindowState(id)).toMatchObject({ isLoadingMore: false, warning: null })
    })

    it('is cut when the reader stops a search context load or a newer page', async () => {
        const id = sessionId('context-and-newer')
        const contextSignals: Array<AbortSignal | undefined> = []
        const contextApi = {
            getMessages: vi.fn(),
            getMessageContext: vi.fn((_sessionId: string, _messageId: string, options?: { signal?: AbortSignal }) => {
                contextSignals.push(options?.signal)
                return new Promise((_resolve, reject) => {
                    options?.signal?.addEventListener('abort', () => reject(options.signal!.reason), { once: true })
                })
            })
        } as unknown as ApiClient

        const loadingContext = loadMessageContext(contextApi, id, 'm10')
        await advance(0)
        expect(getMessageWindowState(id).isLoadingMore).toBe(true)
        cancelOlderMessageLoad(id)

        expect(contextSignals[0]?.aborted).toBe(true)
        expect(await loadingContext).toBe(false)
        expect(getMessageWindowState(id)).toMatchObject({ isLoadingMore: false, warning: null })

        // Now land a context window that has newer rows ahead, then stop a forward page of it.
        const landedContextApi = {
            getMessages: vi.fn(),
            getMessageContext: vi.fn(async () => ({
                targetMessageId: 'm10',
                messages: rows(8, 12),
                page: {
                    direction: 'before' as const,
                    limit: 5,
                    epoch: 1,
                    reset: false,
                    nextBeforeAt: 80,
                    nextBeforeSeq: 8,
                    nextAfterAt: 120,
                    nextAfterSeq: 12,
                    snapshotHeadAt: 600,
                    snapshotHeadSeq: 60,
                    hasMore: true
                }
            }))
        } as unknown as ApiClient
        const loaded = loadMessageContext(landedContextApi, id, 'm10')
        await advance(0)
        expect(await loaded).toBe(true)

        const { api: newerApi, signals: newerSignals } = heldLine()
        const loadingNewer = fetchNewerMessages(newerApi, id)
        await advance(0)
        cancelOlderMessageLoad(id)

        expect(newerSignals[0]?.aborted).toBe(true)
        expect(await loadingNewer).toEqual({ kind: 'stopped', reason: 'invalidated' })
        expect(getMessageWindowState(id)).toMatchObject({ isLoadingMore: false, warning: null })
    })
})

describe('the initial context page of a cold open', () => {
    it('is cut when a targeted load takes the window while it is out', async () => {
        const id = sessionId('context-cut')
        // A cold page of tool activity only, with more before it: the context page is asked for.
        const tail = pageOf('latest', [], 1, { hasMore: true, nextBeforeAt: 1_000, nextBeforeSeq: 1 })
        const signals: Array<AbortSignal | undefined> = []
        const api = createApi(async (_sessionId, query, signal) => {
            if (query.beforeAt !== undefined) {
                signals.push(signal)
                return await new Promise<MessagesResponse>((_resolve, reject) => {
                    signal?.addEventListener('abort', () => reject(signal!.reason), { once: true })
                })
            }
            return tail
        })
        subscribeMessageWindow(id, () => {})
        void syncTailMessages(api, id)
        await advance(0)
        expect(signals).toHaveLength(1)

        // A search hit is opened on this session while the context page is out: its load takes the window.
        setMessageWindowTargetLock(id, true)
        await advance(0)

        expect(signals[0]?.aborted).toBe(true)
        // The superseded sync did not fail the load.
        await advance(TAIL_SYNC_PAGE_TIMEOUT_MS + 1)
        expect(getMessageWindowState(id)).toMatchObject({ loadFailed: false, warning: null })
        setMessageWindowTargetLock(id, false)
    })
})
