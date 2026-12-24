import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import { clearMessageWindow, syncTailMessages } from '@/lib/message-window-store'
import { useConsumedMessageTarget } from '@/lib/useConsumedMessageTarget'
import { useMessages } from './useMessages'

const sessionId = 'use-messages-search-target-cache'

afterEach(() => {
    clearMessageWindow(sessionId)
    sessionStorage.clear()
    vi.restoreAllMocks()
})

describe('useMessages search-target initialization', () => {
    it('enters history mode before skipping the initial tail for a legacy cached window', async () => {
        const cachedMessage = {
            id: 'cached-message',
            role: 'agent',
            content: { type: 'text', text: 'cached message' },
            createdAt: 1_000,
            seq: 1,
            invokedAt: 1_000,
        } as unknown as DecryptedMessage
        sessionStorage.setItem(`hapi:message-window:v2:${sessionId}`, JSON.stringify({
            messages: [cachedMessage],
            hasMore: true,
            oldestPositionAt: 1_000,
            oldestPositionSeq: 1,
            newestPositionAt: 1_000,
            newestPositionSeq: 1,
            epoch: 1,
            requiresLatestReset: true,
        }))
        const api = { getMessages: vi.fn() } as unknown as ApiClient

        const { result } = renderHook(() => useMessages(api, sessionId, {
            skipInitialTailSync: true,
        }))

        await waitFor(() => expect(result.current.isSyncingTail).toBe(false))
        expect(result.current.viewMode).toBe('history')
        expect(result.current.messages).toEqual([cachedMessage])
        expect(api.getMessages).not.toHaveBeenCalled()
    })
})

describe('useMessages cachedTailFirstFrame composition', () => {
    const tailSessionId = 'use-messages-cached-tail-first-frame'

    afterEach(() => {
        clearMessageWindow(tailSessionId)
        sessionStorage.clear()
        vi.restoreAllMocks()
    })

    function seedTailWindow(options: { requiresLatestReset?: boolean } = {}) {
        const cachedMessage = {
            id: 'cached-tail-message',
            role: 'agent',
            content: { type: 'text', text: 'cached tail message' },
            createdAt: 2_000,
            seq: 2,
            invokedAt: 2_000,
        } as unknown as DecryptedMessage
        sessionStorage.setItem(`hapi:message-window:v2:${tailSessionId}`, JSON.stringify({
            messages: [cachedMessage],
            hasMore: false,
            oldestPositionAt: 2_000,
            oldestPositionSeq: 2,
            newestPositionAt: 2_000,
            newestPositionSeq: 2,
            epoch: 1,
            ...(options.requiresLatestReset ? { requiresLatestReset: true } : {}),
        }))
    }

    it('marks a hydrated tail window while the authoritative sync is in flight', async () => {
        seedTailWindow()
        // The latest-page fetch never settles: the fast-path signal must not
        // depend on the sync resolving.
        const api = { getMessages: vi.fn(() => new Promise(() => {})) } as unknown as ApiClient

        const { result } = renderHook(() => useMessages(api, tailSessionId))

        await waitFor(() => expect(result.current.isCatchingUpFromCache).toBe(true))
        expect(result.current.cachedTailFirstFrame).toBe(true)
        expect(result.current.isSyncingTail).toBe(true)
        expect(result.current.viewMode).toBe('tail')
    })

    it('excludes a window that still requires the authoritative latest reset', async () => {
        seedTailWindow({ requiresLatestReset: true })
        const api = { getMessages: vi.fn(() => new Promise(() => {})) } as unknown as ApiClient

        const { result } = renderHook(() => useMessages(api, tailSessionId))

        // Activation never offers a usable tail cursor (forceLatest), so no
        // signal may claim the rendered rows are the tail.
        await waitFor(() => expect(result.current.viewMode).toBe('tail'))
        expect(result.current.cachedTailFirstFrame).toBe(false)
        expect(result.current.isCatchingUpFromCache).toBe(false)
        expect(result.current.isSyncingTail).toBe(true)
    })

    it('keeps a loaded context through background resyncs until the reader returns to the tail', async () => {
        const row = (id: string, seq: number) => ({
            id, seq, localId: null, createdAt: seq * 1_000, invokedAt: seq * 1_000,
            content: { role: 'agent', content: { type: 'text', text: id } },
        }) as unknown as DecryptedMessage
        const page = (messages: DecryptedMessage[]) => ({
            messages,
            page: {
                direction: 'latest', limit: 20, epoch: 1, reset: false, hasMore: true,
                nextBeforeAt: messages[0]!.createdAt, nextBeforeSeq: messages[0]!.seq,
                nextAfterAt: null, nextAfterSeq: null, snapshotHeadAt: 100_000, snapshotHeadSeq: 100,
            },
        })
        const api = {
            getMessages: vi.fn(async () => page([row('latest', 100)])),
            getMessageContext: vi.fn(async () => ({ ...page([row('target', 40)]), targetMessageId: 'target' })),
        } as unknown as ApiClient
        const { result } = renderHook(() => useMessages(api, tailSessionId))
        await waitFor(() => expect(result.current.isSyncingTail).toBe(false))

        await act(async () => { expect(await result.current.loadMessageContext('target')).toBe(true) })
        // HappyThread announces the landed jump by asserting history again.
        await act(async () => { result.current.setViewMode('history') })
        await act(async () => { await result.current.refetch() })
        // Store notifications are throttled, so judge by the request itself.
        expect(api.getMessages).toHaveBeenCalledTimes(1)
        expect(result.current.messages.map((message) => message.id)).toEqual(['target'])

        await act(async () => { result.current.setViewMode('tail') })
        await waitFor(() => expect(result.current.messages.map((message) => message.id)).toEqual(['latest']))
    })

    it('does not lock a session that was left while its context was loading', async () => {
        const latest = {
            messages: [],
            page: {
                direction: 'latest', limit: 20, epoch: 1, reset: false, hasMore: false,
                nextBeforeAt: null, nextBeforeSeq: null, nextAfterAt: null, nextAfterSeq: null,
                snapshotHeadAt: null, snapshotHeadSeq: null,
            },
        }
        const target = {
            id: 'target', seq: 40, localId: null, createdAt: 40_000, invokedAt: 40_000,
            content: { role: 'agent', content: { type: 'text', text: 'target' } },
        } as unknown as DecryptedMessage
        let respond!: () => void
        const api = {
            getMessages: vi.fn(async () => latest),
            getMessageContext: vi.fn(() => new Promise((resolve) => {
                respond = () => resolve({ messages: [target], targetMessageId: 'target', page: { ...latest.page, hasMore: true } })
            })),
        } as unknown as ApiClient
        const { result, unmount } = renderHook(() => useMessages(api, tailSessionId))
        await waitFor(() => expect(result.current.isSyncingTail).toBe(false))
        const loading = result.current.loadMessageContext('target')
        await waitFor(() => expect(api.getMessageContext).toHaveBeenCalled())
        unmount()
        respond()
        expect(await loading).toBe(true)

        const requests = vi.mocked(api.getMessages).mock.calls.length
        await syncTailMessages(api, tailSessionId)
        expect(api.getMessages).toHaveBeenCalledTimes(requests + 1)
    })
})

describe('useMessages search target retained by an outline click', () => {
    const outlineSessionId = 'use-messages-outline-search-target'

    afterEach(() => {
        clearMessageWindow(outlineSessionId)
        sessionStorage.clear()
        vi.restoreAllMocks()
    })

    const row = (id: string, seq: number) => ({
        id, seq, localId: null, createdAt: seq * 1_000, invokedAt: seq * 1_000,
        content: { role: 'agent', content: { type: 'text', text: id } },
    }) as unknown as DecryptedMessage

    type TargetProps = { messageId?: string; messageQuery?: string }

    function mountPendingContext() {
        const contextRows = [row('context-35', 35), row('target', 40), row('context-45', 45)]
        // A context window ending well before the latest message.
        sessionStorage.setItem(`hapi:message-window:v2:${outlineSessionId}`, JSON.stringify({
            messages: contextRows,
            hasMore: true,
            oldestPositionAt: 35_000,
            oldestPositionSeq: 35,
            newestPositionAt: 100_000,
            newestPositionSeq: 100,
            contextNewestAt: 45_000,
            contextNewestSeq: 45,
            epoch: 1,
            requiresLatestReset: true,
        }))
        const target = row('target', 40)
        let respondContext!: () => void
        const page = (messages: DecryptedMessage[]) => ({
            direction: 'latest', limit: 20, epoch: 1, reset: false, hasMore: true,
            nextBeforeAt: messages[0]!.createdAt, nextBeforeSeq: messages[0]!.seq,
            nextAfterAt: null, nextAfterSeq: null, snapshotHeadAt: 100_000, snapshotHeadSeq: 100,
        })
        const api = {
            getMessages: vi.fn(async () => ({ messages: [row('latest', 100)], page: page([row('latest', 100)]) })),
            getMessageContext: vi.fn(() => new Promise((resolve) => {
                respondContext = () => resolve({
                    messages: [target],
                    targetMessageId: 'target',
                    page: { ...page([target]), hasMore: true },
                })
            })),
        } as unknown as ApiClient
        const { result, rerender } = renderHook((props: TargetProps) => {
            const {
                effectiveMessageId,
                effectiveMessageQuery,
                consume,
                clear,
            } = useConsumedMessageTarget(outlineSessionId, props.messageId, props.messageQuery)
            const messages = useMessages(api, outlineSessionId, {
                skipInitialTailSync: Boolean(effectiveMessageId?.trim() && effectiveMessageQuery?.trim()),
            })
            return { ...messages, consume, clear }
        }, { initialProps: { messageId: 'target', messageQuery: 'needle' } as TargetProps })

        return { api, contextRows, result, rerender, respondContext: () => respondContext() }
    }

    it('keeps the context window when an outline click consumes a pending search target', async () => {
        const { api, contextRows, result, rerender, respondContext } = mountPendingContext()
        await waitFor(() => expect(result.current.isSyncingTail).toBe(false))
        const loading = result.current.loadMessageContext('target')
        await waitFor(() => expect(api.getMessageContext).toHaveBeenCalled())

        await act(async () => {
            result.current.cancelLoadMore()
            result.current.consume()
        })
        // The route removes the URL message id once the target is consumed.
        rerender({ messageId: undefined, messageQuery: undefined })

        expect(result.current.messages.map((message) => message.id)).toEqual(contextRows.map((m) => m.id))
        expect(result.current.isSyncingTail).toBe(false)
        expect(api.getMessages).not.toHaveBeenCalled()

        await act(async () => { respondContext() })
        expect(await loading).toBe(false)
        expect(result.current.messages.map((message) => message.id)).toEqual(contextRows.map((m) => m.id))
        expect(api.getMessages).not.toHaveBeenCalled()
    })

    it('replaces the window with the latest page when a dismissed search target is cleared', async () => {
        const { api, result, rerender, respondContext } = mountPendingContext()
        await waitFor(() => expect(result.current.isSyncingTail).toBe(false))
        const loading = result.current.loadMessageContext('target')
        await waitFor(() => expect(api.getMessageContext).toHaveBeenCalled())

        await act(async () => {
            result.current.cancelLoadMore()
            result.current.clear()
        })
        rerender({ messageId: undefined, messageQuery: undefined })

        await waitFor(() => expect(result.current.messages.map((message) => message.id)).toEqual(['latest']))
        await act(async () => { respondContext() })
        expect(await loading).toBe(false)
        expect(result.current.messages.map((message) => message.id)).toEqual(['latest'])
    })
})
