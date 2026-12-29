import { afterEach, describe, expect, it, vi } from 'vitest'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import { reduceChatBlocks } from '@/chat/reducer'
import type { NormalizedMessage } from '@/chat/types'
import { aggregateResponseGroups } from '@/lib/assistant-runtime'
import { buildVisibleChatBlocks } from '@/chat/toolGroups'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage, MessageContextResponse, MessagesResponse } from '@/types/api'
import {
    HISTORY_WINDOW_SIZE,
    INITIAL_PAGE_SIZE,
    MAX_RETAINED_INACTIVE_WINDOWS,
    VISIBLE_WINDOW_SIZE,
    activateMessageWindow,
    appendOptimisticMessage,
    clearMessageWindow,
    fetchOlderMessages,
    OLDER_LOAD_WINDOW_SIZE,
    getMessageWindowState,
    getQueuedReconcileCandidateLocalIds,
    ingestIncomingMessages,
    invalidateMessageWindow,
    fetchNewerMessages,
    loadMessageContext,
    markMessagesConsumed,
    reconcileQueuedLocalIds,
    removeOptimisticMessage,
    rewindMessageWindow,
    setMessageWindowTargetLock,
    setMessageViewMode,
    subscribeMessageWindow,
    syncTailMessages,
    recoverWindowAfterGapResume,
    updateMessageStatus,
} from '@/lib/message-window-store'

const touchedSessions = new Set<string>()

function sessionId(name: string): string {
    const id = `message-window-v2-${name}`
    touchedSessions.add(id)
    return id
}

function makeUserMessage(props: {
    id: string
    seq?: number | null
    localId?: string | null
    createdAt?: number
    invokedAt?: number | null
    status?: DecryptedMessage['status']
    scheduledAt?: number | null
}): DecryptedMessage {
    return {
        id: props.id,
        seq: props.seq ?? null,
        localId: props.localId ?? null,
        content: {
            role: 'user',
            content: { type: 'text', text: props.id }
        },
        createdAt: props.createdAt ?? 1_000,
        invokedAt: props.invokedAt,
        scheduledAt: props.scheduledAt,
        status: props.status,
        originalText: props.id
    } as DecryptedMessage
}

function makeAgentMessage(props: {
    id: string
    seq: number
    at: number
    invokedAt?: number | null
}): DecryptedMessage {
    return {
        id: props.id,
        seq: props.seq,
        localId: null,
        content: {
            role: 'agent',
            content: {
                type: 'text',
                text: props.id
            }
        },
        createdAt: props.at,
        invokedAt: props.invokedAt !== undefined ? props.invokedAt : props.at
    } as DecryptedMessage
}

function makeHiddenAgentMessage(props: { id: string; seq: number; at: number }): DecryptedMessage {
    return {
        id: props.id,
        seq: props.seq,
        localId: null,
        content: {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'system', isMeta: true }
            }
        },
        createdAt: props.at,
        invokedAt: props.at
    } as DecryptedMessage
}

function makeReasoningMessage(id: string, streamId: string, seq: number, at: number, live = true): DecryptedMessage {
    return {
        id,
        seq,
        localId: null,
        content: {
            role: 'agent',
            content: {
                type: 'codex',
                data: { type: 'reasoning', message: id, id: streamId, ...(live ? { live: true } : {}) }
            }
        },
        createdAt: at,
        invokedAt: at
    } as DecryptedMessage
}

function makeAgentRunMessage(id: string, seq: number, at: number): DecryptedMessage {
    return {
        id,
        seq,
        localId: null,
        content: {
            role: 'agent',
            content: {
                type: 'codex',
                data: {
                    type: 'agent-run-update',
                    cardId: 'card-1',
                    agentId: 'agent-1',
                    status: 'running',
                    activity: id
                }
            }
        },
        createdAt: at,
        invokedAt: at
    } as DecryptedMessage
}

/** A row written by Claude: a step of the subagent that `parentToolUseId`
 *  started, or of the conversation. It calls a subagent, holds the result of
 *  such a call, or says its id. */
function makeClaudeMessage(props: {
    id: string
    seq: number
    parentToolUseId?: string
    startsToolUseId?: string
    resultOfToolUseId?: string | string[]
}): DecryptedMessage {
    const role = props.resultOfToolUseId ? 'user' : 'assistant'
    const content = props.resultOfToolUseId
        ? [props.resultOfToolUseId].flat().map((id) => ({ type: 'tool_result', tool_use_id: id, content: props.id }))
        : props.startsToolUseId
            ? [{ type: 'tool_use', id: props.startsToolUseId, name: 'Agent', input: { prompt: props.id } }]
            : [{ type: 'text', text: props.id }]
    return {
        id: props.id,
        seq: props.seq,
        localId: null,
        content: {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: role,
                    uuid: props.id,
                    parentUuid: `before-${props.id}`,
                    ...(props.parentToolUseId
                        ? { isSidechain: true, parentToolUseId: props.parentToolUseId }
                        : {}),
                    message: { role, content }
                }
            }
        },
        createdAt: props.seq * 1_000,
        invokedAt: props.seq * 1_000
    } as DecryptedMessage
}

function latestResponse(
    messages: DecryptedMessage[],
    options: {
        limit?: number
        epoch?: number
        hasMore?: boolean
        reset?: boolean
        nextBeforeAt?: number | null
        nextBeforeSeq?: number | null
        snapshotHeadAt?: number | null
        snapshotHeadSeq?: number | null
    } = {}
): MessagesResponse {
    const newest = [...messages]
        .filter((message) => typeof message.seq === 'number')
        .sort((left, right) => (left.invokedAt ?? left.createdAt) - (right.invokedAt ?? right.createdAt))
        .at(-1)
    return {
        messages,
        page: {
            direction: 'latest',
            limit: options.limit ?? 200,
            epoch: options.epoch ?? 0,
            reset: options.reset ?? false,
            nextBeforeAt: options.nextBeforeAt ?? null,
            nextBeforeSeq: options.nextBeforeSeq ?? null,
            nextAfterAt: null,
            nextAfterSeq: null,
            snapshotHeadAt: options.snapshotHeadAt
                ?? (newest ? newest.invokedAt ?? newest.createdAt : null),
            snapshotHeadSeq: options.snapshotHeadSeq
                ?? (typeof newest?.seq === 'number' ? newest.seq : null),
            hasMore: options.hasMore ?? false
        }
    }
}

function afterResponse(
    messages: DecryptedMessage[],
    options: {
        epoch?: number
        rewriteEpoch?: number
        hasMore?: boolean
        nextAfterAt: number
        nextAfterSeq: number
        snapshotHeadAt: number
        snapshotHeadSeq: number
    }
): MessagesResponse {
    return {
        messages,
        page: {
            direction: 'after',
            limit: 200,
            epoch: options.epoch ?? 0,
            rewriteEpoch: options.rewriteEpoch,
            reset: false,
            nextBeforeAt: null,
            nextBeforeSeq: null,
            nextAfterAt: options.nextAfterAt,
            nextAfterSeq: options.nextAfterSeq,
            snapshotHeadAt: options.snapshotHeadAt,
            snapshotHeadSeq: options.snapshotHeadSeq,
            hasMore: options.hasMore ?? false
        }
    }
}

function beforeResponse(
    messages: DecryptedMessage[],
    options: {
        epoch?: number
        rewriteEpoch?: number
        hasMore?: boolean
        nextBeforeAt: number | null
        nextBeforeSeq: number | null
    }
): MessagesResponse {
    return {
        messages,
        page: {
            direction: 'before',
            limit: 200,
            epoch: options.epoch ?? 0,
            rewriteEpoch: options.rewriteEpoch,
            reset: false,
            nextBeforeAt: options.nextBeforeAt,
            nextBeforeSeq: options.nextBeforeSeq,
            nextAfterAt: null,
            nextAfterSeq: null,
            snapshotHeadAt: null,
            snapshotHeadSeq: null,
            hasMore: options.hasMore ?? false
        }
    }
}

function createApi(
    getMessages: ApiClient['getMessages'],
    getMessageContext: ApiClient['getMessageContext'] = async () => null
): ApiClient {
    return { getMessages, getMessageContext } as unknown as ApiClient
}

function contextResponse(
    messages: DecryptedMessage[],
    options: {
        epoch?: number
        hasMore?: boolean
        nextBeforeAt: number
        nextBeforeSeq: number
        snapshotHeadAt: number
        snapshotHeadSeq: number
        targetMessageId: string
    }
): MessageContextResponse {
    return {
        messages,
        targetMessageId: options.targetMessageId,
        page: {
            epoch: options.epoch ?? 0,
            hasMore: options.hasMore ?? false,
            nextBeforeAt: options.nextBeforeAt,
            nextBeforeSeq: options.nextBeforeSeq,
            snapshotHeadAt: options.snapshotHeadAt,
            snapshotHeadSeq: options.snapshotHeadSeq
        }
    }
}

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise
        reject = rejectPromise
    })
    return { promise, resolve, reject }
}

afterEach(() => {
    for (const id of touchedSessions) {
        setMessageWindowTargetLock(id, false)
        clearMessageWindow(id)
    }
    touchedSessions.clear()
    sessionStorage.clear()
    vi.restoreAllMocks()
})

function makeToolMessages(count: number, firstSeq: number): DecryptedMessage[] {
    return Array.from({ length: count }, (_, index) => {
        const seq = firstSeq + index
        const callId = `call-${Math.floor(index / 2)}`
        return {
            id: `tool-${seq}`,
            seq,
            localId: null,
            content: {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: index % 2 === 0
                        ? { type: 'tool-call', callId, name: 'Read', input: { file_path: `/f${index}` } }
                        : { type: 'tool-call-result', callId, output: 'ok' }
                }
            },
            createdAt: seq * 1_000,
            invokedAt: seq * 1_000
        } as DecryptedMessage
    })
}

describe('message tail synchronization', () => {

    it('lets a historical target cancel and block background tail synchronization', async () => {
        const id = sessionId('target-lock')
        const response = deferred<MessagesResponse>()
        const getMessages = vi.fn(async () => await response.promise)
        const syncing = syncTailMessages(createApi(getMessages), id)

        setMessageWindowTargetLock(id, true)
        expect(getMessageWindowState(id).isSyncingTail).toBe(false)
        await syncTailMessages(createApi(vi.fn(async () => latestResponse([]))), id)
        expect(getMessages).toHaveBeenCalledTimes(1)

        response.resolve(latestResponse([
            makeAgentMessage({ id: 'stale-tail', seq: 1, at: 1_000 })
        ]))
        await syncing
        expect(getMessageWindowState(id).messages).toEqual([])

        setMessageWindowTargetLock(id, false)
    })

    it('does not reactivate a retained historical window into tail mode while locked', () => {
        const id = sessionId('target-lock-preserves-history')
        ingestIncomingMessages(id, [
            makeAgentMessage({ id: 'historical', seq: 1, at: 1_000 })
        ])
        setMessageViewMode(id, 'history')
        setMessageWindowTargetLock(id, true)

        activateMessageWindow(id)

        expect(getMessageWindowState(id).viewMode).toBe('history')
        setMessageWindowTargetLock(id, false)
    })

it('fetches one older context page before first paint when the cold page is tool-only', async () => {
        const id = sessionId('cold-tool-only-context')
        const tools = makeToolMessages(INITIAL_PAGE_SIZE, 10)
        const context = makeAgentMessage({ id: 'context', seq: 9, at: 9_000 })
        const older = deferred<MessagesResponse>()
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse(tools, {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 10_000,
                nextBeforeSeq: 10
            }))
            .mockReturnValueOnce(older.promise)

        const syncing = syncTailMessages(createApi(getMessages), id)
        await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(2))
        expect(getMessages.mock.calls[1]?.[1]).toEqual({ beforeAt: 10_000, beforeSeq: 10, limit: 200 })
        expect(getMessageWindowState(id)).toMatchObject({ isSyncingTail: true, messages: [] })

        older.resolve(beforeResponse([context], {
            epoch: 1,
            hasMore: true,
            nextBeforeAt: 9_000,
            nextBeforeSeq: 9
        }))
        await syncing

        const state = getMessageWindowState(id)
        expect(state.isSyncingTail).toBe(false)
        expect(state.hasMore).toBe(true)
        expect(state.messages.map((message) => message.id)).toEqual([
            'context',
            ...tools.map((message) => message.id)
        ])
    })

    it('releases a tool-only cold page when the context page exceeds the wait budget', async () => {
        vi.useFakeTimers()
        try {
            const id = sessionId('cold-tool-only-timeout')
            const tools = makeToolMessages(INITIAL_PAGE_SIZE, 10)
            const getMessages = vi.fn()
                .mockResolvedValueOnce(latestResponse(tools, {
                    epoch: 1,
                    hasMore: true,
                    nextBeforeAt: 10_000,
                    nextBeforeSeq: 10
                }))
                .mockReturnValueOnce(new Promise(() => {}))

            const syncing = syncTailMessages(createApi(getMessages), id)
            await vi.advanceTimersByTimeAsync(500)
            await syncing

            const state = getMessageWindowState(id)
            expect(state.isSyncingTail).toBe(false)
            expect(state.messages).toHaveLength(INITIAL_PAGE_SIZE)
        } finally {
            vi.useRealTimers()
        }
    })

    it('ignores queued prompts when classifying a tool-only cold page', async () => {
        const id = sessionId('cold-tool-only-queued')
        const tools = makeToolMessages(INITIAL_PAGE_SIZE, 10)
        const queued = makeUserMessage({ id: 'queued', localId: 'queued', createdAt: 99_000, invokedAt: null })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([...tools, queued], {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 10_000,
                nextBeforeSeq: 10
            }))
            .mockResolvedValueOnce(beforeResponse([], { epoch: 1, nextBeforeAt: null, nextBeforeSeq: null }))

        await syncTailMessages(createApi(getMessages), id)

        expect(getMessages).toHaveBeenCalledTimes(2)
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toContain('queued')
    })

    it('does not fetch context on cached re-entry with a tool-only latest page', async () => {
        const id = sessionId('reentry-tool-only')
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: [makeAgentMessage({ id: 'cached', seq: 5, at: 5_000 })],
            hasMore: true,
            oldestPositionAt: 5_000,
            oldestPositionSeq: 5,
            newestPositionAt: 5_000,
            newestPositionSeq: 5,
            epoch: 1
        }))
        activateMessageWindow(id)
        const getMessages = vi.fn().mockResolvedValueOnce(latestResponse(makeToolMessages(INITIAL_PAGE_SIZE, 10), {
            epoch: 1,
            hasMore: true,
            nextBeforeAt: 10_000,
            nextBeforeSeq: 10
        }))

        await syncTailMessages(createApi(getMessages), id)

        expect(getMessages).toHaveBeenCalledTimes(1)
        expect(getMessages).toHaveBeenCalledWith(id, { limit: 20 })
    })

    it('does not fetch context when the cold page has conversation text', async () => {
        const id = sessionId('cold-text-no-context')
        const messages = [
            makeAgentMessage({ id: 'text', seq: 9, at: 9_000 }),
            ...makeToolMessages(INITIAL_PAGE_SIZE - 1, 10)
        ]
        const getMessages = vi.fn().mockResolvedValueOnce(latestResponse(messages, {
            epoch: 1,
            hasMore: true,
            nextBeforeAt: 9_000,
            nextBeforeSeq: 9
        }))

        await syncTailMessages(createApi(getMessages), id)

        expect(getMessages).toHaveBeenCalledTimes(1)
        expect(getMessageWindowState(id).messages).toHaveLength(INITIAL_PAGE_SIZE)

    })

    it('uses a small cold latest page while keeping older loads at full page size', async () => {
        const id = sessionId('cold-initial-page')
        const latestMessages = Array.from({ length: INITIAL_PAGE_SIZE }, (_, index) =>
            makeAgentMessage({
                id: `latest-${index + 1}`,
                seq: index + 1,
                at: (index + 1) * 1_000
            })
        )
        const older = makeAgentMessage({ id: 'older', seq: 0, at: 0 })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse(latestMessages, {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 1_000,
                nextBeforeSeq: 1
            }))
            .mockResolvedValueOnce(beforeResponse([older], {
                epoch: 1,
                hasMore: false,
                nextBeforeAt: 0,
                nextBeforeSeq: 0
            }))
        const api = createApi(getMessages)

        await syncTailMessages(api, id)

        expect(getMessages).toHaveBeenCalledWith(id, { limit: INITIAL_PAGE_SIZE })
        expect(getMessageWindowState(id).messages).toHaveLength(INITIAL_PAGE_SIZE)

        await fetchOlderMessages(api, id)

        expect(getMessages).toHaveBeenLastCalledWith(id, {
            beforeAt: 1_000,
            beforeSeq: 1,
            limit: 200
        })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual([
            'older',
            ...latestMessages.map((message) => message.id)
        ])
    })

    it('removes the rewound suffix immediately and applies duplicate invalidations once', async () => {
        const id = sessionId('rewind-suffix')
        const prefix = makeAgentMessage({ id: 'prefix', seq: 1, at: 1_000 })
        const target = makeUserMessage({
            id: 'target',
            seq: 2,
            localId: 'target-local-id',
            createdAt: 2_000,
            invokedAt: 2_000
        })
        const suffix = makeAgentMessage({ id: 'suffix', seq: 3, at: 3_000 })
        const getMessages = vi.fn(async () => latestResponse([prefix, target, suffix], { epoch: 1 }))

        await syncTailMessages(createApi(getMessages), id)
        rewindMessageWindow(id, 'target-local-id')
        rewindMessageWindow(id, 'target-local-id')

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['prefix'])
        expect(getMessageWindowState(id).isSyncingTail).toBe(true)
    })

    it('lets an authoritative rewind refresh through a historical target lock', async () => {
        const id = sessionId('rewind-target-lock')
        const prefix = makeAgentMessage({ id: 'prefix', seq: 1, at: 1_000 })
        const target = makeUserMessage({
            id: 'target',
            seq: 2,
            localId: 'rewind-target-lock-local-id',
            createdAt: 2_000,
            invokedAt: 2_000
        })
        const suffix = makeAgentMessage({ id: 'suffix', seq: 3, at: 3_000 })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([prefix, target, suffix], { epoch: 1 }))
            .mockResolvedValueOnce(latestResponse([prefix], { epoch: 2 }))
        const api = createApi(getMessages)

        await syncTailMessages(api, id)
        setMessageWindowTargetLock(id, true)
        rewindMessageWindow(id, 'rewind-target-lock-local-id')
        await syncTailMessages(api, id)

        expect(getMessages).toHaveBeenCalledTimes(2)
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['prefix'])
        expect(getMessageWindowState(id).isSyncingTail).toBe(false)
    })

    it('lets an epoch-change refresh through a historical target lock', async () => {
        const id = sessionId('epoch-target-lock')
        const current = makeAgentMessage({ id: 'current', seq: 10, at: 10_000 })
        const fresh = makeAgentMessage({ id: 'fresh', seq: 20, at: 20_000 })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([current], {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 10_000,
                nextBeforeSeq: 10
            }))
            .mockResolvedValueOnce(beforeResponse([], {
                epoch: 2,
                hasMore: false,
                nextBeforeAt: null,
                nextBeforeSeq: null
            }))
            .mockResolvedValueOnce(latestResponse([fresh], { epoch: 2 }))
        const api = createApi(getMessages)

        await syncTailMessages(api, id)
        setMessageWindowTargetLock(id, true)
        await fetchOlderMessages(api, id)

        expect(getMessages).toHaveBeenCalledTimes(3)
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['fresh'])
        expect(getMessageWindowState(id).isSyncingTail).toBe(false)
    })

    it('clears the window when the rewind boundary is outside the loaded page', async () => {
        const id = sessionId('rewind-boundary-not-loaded')
        const current = makeAgentMessage({ id: 'current', seq: 40, at: 40_000 })
        const getMessages = vi.fn(async () => latestResponse([current], { epoch: 1 }))

        await syncTailMessages(createApi(getMessages), id)
        rewindMessageWindow(id, 'boundary-not-loaded')

        expect(getMessageWindowState(id).messages).toEqual([])
    })

    it('deduplicates delayed rewind events across consecutive boundaries', async () => {
        const id = sessionId('rewind-delayed-event')
        const prefix = makeAgentMessage({ id: 'prefix', seq: 1, at: 1_000 })
        const firstBoundary = makeUserMessage({
            id: 'first-boundary',
            seq: 2,
            localId: 'first-boundary-local-id',
            createdAt: 2_000,
            invokedAt: 2_000
        })
        const secondBoundary = makeUserMessage({
            id: 'second-boundary',
            seq: 3,
            localId: 'second-boundary-local-id',
            createdAt: 3_000,
            invokedAt: 3_000
        })
        const suffix = makeAgentMessage({ id: 'suffix', seq: 4, at: 4_000 })
        const getMessages = vi.fn(async () => latestResponse(
            [prefix, firstBoundary, secondBoundary, suffix],
            { epoch: 1 }
        ))

        await syncTailMessages(createApi(getMessages), id)
        rewindMessageWindow(id, 'second-boundary-local-id')
        rewindMessageWindow(id, 'first-boundary-local-id')
        rewindMessageWindow(id, 'second-boundary-local-id')

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['prefix'])
    })

    it('retains the current window while a latest reset is in flight', async () => {
        const id = sessionId('invalidation-preserves-window')
        const current = makeAgentMessage({ id: 'current', seq: 10, at: 10_000 })
        const latest = makeAgentMessage({ id: 'latest', seq: 20, at: 20_000 })
        const response = deferred<MessagesResponse>()
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([current], { epoch: 1 }))
            .mockImplementationOnce(async () => await response.promise)
        const api = createApi(getMessages)

        await syncTailMessages(api, id)
        invalidateMessageWindow(id)

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['current'])
        expect(getMessageWindowState(id).isSyncingTail).toBe(true)

        const syncing = syncTailMessages(api, id)
        await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(2))
        expect(getMessages.mock.calls[1]?.[1]).toEqual({ limit: 200 })

        response.resolve(latestResponse([latest], { epoch: 2 }))
        await syncing

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['latest'])
        expect(getMessageWindowState(id).isSyncingTail).toBe(false)
    })

    it('renders a persisted window immediately, then requests a small latest tail on re-entry', async () => {
        const id = sessionId('reentry')
        const cached = makeAgentMessage({ id: 'cached', seq: 40, at: 40_000 })
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: [cached],
            hasMore: true,
            oldestPositionAt: 40_000,
            oldestPositionSeq: 40,
            newestPositionAt: 40_000,
            newestPositionSeq: 40,
            epoch: 3,
            requiresLatestReset: false
        }))

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['cached'])
        setMessageViewMode(id, 'history')
        activateMessageWindow(id)
        expect(getMessageWindowState(id).viewMode).toBe('tail')

        const response = deferred<MessagesResponse>()
        const getMessages = vi.fn(async () => await response.promise)
        const syncing = syncTailMessages(createApi(getMessages), id)

        expect(getMessages).toHaveBeenCalledWith(id, { limit: INITIAL_PAGE_SIZE })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['cached'])
        expect(getMessageWindowState(id).isSyncingTail).toBe(true)
        // Cached re-entry exposes the in-flight catch-up window so the view
        // can render a "fetching latest messages" affordance over the stale
        // rows instead of silently swapping them for fresh ones.
        expect(getMessageWindowState(id).preferLatestOnActivation).toBe(true)

        const latest = makeAgentMessage({ id: 'latest', seq: 2_040, at: 2_040_000 })
        response.resolve(latestResponse([latest], {
            limit: 20,
            epoch: 3,
            hasMore: true,
            nextBeforeAt: 1_841_000,
            nextBeforeSeq: 1_841
        }))
        await syncing

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['latest'])
        expect(getMessageWindowState(id).hasMore).toBe(true)
        expect('pending' in getMessageWindowState(id)).toBe(false)
        // The catch-up window closes once the authoritative tail lands.
        expect(getMessageWindowState(id).preferLatestOnActivation).toBe(false)
    })

    it('keeps the catch-up flag across a failed re-entry sync and clears it once a retry lands', async () => {
        const id = sessionId('reentry-failure')
        const cached = makeAgentMessage({ id: 'cached', seq: 40, at: 40_000 })
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: [cached],
            hasMore: true,
            oldestPositionAt: 40_000,
            oldestPositionSeq: 40,
            newestPositionAt: 40_000,
            newestPositionSeq: 40,
            epoch: 3,
            requiresLatestReset: false
        }))
        setMessageViewMode(id, 'history')
        activateMessageWindow(id)
        expect(getMessageWindowState(id).preferLatestOnActivation).toBe(true)

        await syncTailMessages(createApi(vi.fn(async () => {
            throw new Error('offline')
        })), id)
        // The failed tail sync settles (no endless spinner state), surfaces a
        // warning, and deliberately retains the catch-up flag so the next
        // sync still prefers the authoritative latest page over the stale
        // cache.
        expect(getMessageWindowState(id).isSyncingTail).toBe(false)
        expect(getMessageWindowState(id).preferLatestOnActivation).toBe(true)
        expect(getMessageWindowState(id).warning).toBeTruthy()

        const latest = makeAgentMessage({ id: 'latest', seq: 2_040, at: 2_040_000 })
        await syncTailMessages(createApi(vi.fn(async () => await latestResponse([latest], {
            limit: 20,
            epoch: 3,
            hasMore: true,
            nextBeforeAt: 1_841_000,
            nextBeforeSeq: 1_841
        }))), id)
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['latest'])
        expect(getMessageWindowState(id).preferLatestOnActivation).toBe(false)
        expect(getMessageWindowState(id).isSyncingTail).toBe(false)
    })

    it('retains Codex round duration through persisted re-entry and a user-free latest tail', async () => {
        const id = sessionId('codex-round-duration')
        const tail: DecryptedMessage[] = [
            { type: 'message', message: 'completed answer' },
            { type: 'token_count', flavor: 'codex', model: 'gpt-5.4',
                info: { last_token_usage: { input_tokens: 100, output_tokens: 10 } } },
            { type: 'turn_duration', flavor: 'codex', durationMs: 39_426 }
        ].map((data, index) => ({ id: `round-${index}`, seq: 40 + index, localId: null,
            createdAt: 40_000 + index, content: { role: 'agent', content: { type: 'codex', data: { ...data, turn_id: 'round' } } } }))
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: tail, hasMore: true, oldestPositionAt: 40_000, oldestPositionSeq: 40,
            newestPositionAt: 40_002, newestPositionSeq: 42, epoch: 3
        }))
        const assertDuration = () => {
            const messages = getMessageWindowState(id).messages
            expect(messages.map(message => message.id)).toEqual(['round-0', 'round-1', 'round-2'])
            const normalized = messages.map(normalizeDecryptedMessage).filter((message): message is NormalizedMessage => message !== null)
            const { blocks } = reduceChatBlocks(normalized, null)
            const visible = buildVisibleChatBlocks(blocks, { hasMoreMessages: true })
            expect(aggregateResponseGroups(visible).get('round-0:0')?.roundSummary).toMatchObject({
                durationMs: 39_426, numTurns: 1, usage: { input_tokens: 100, output_tokens: 10 }
            })
        }
        assertDuration()
        activateMessageWindow(id)
        const getMessages = vi.fn(async () => latestResponse(JSON.parse(JSON.stringify(tail)) as DecryptedMessage[], {
            epoch: 3, limit: 20, hasMore: true, nextBeforeAt: 40_000, nextBeforeSeq: 40
        }))
        await syncTailMessages(createApi(getMessages), id)
        expect(getMessages).toHaveBeenCalledWith(id, { limit: 20 })
        assertDuration()
    })

    it('preserves queued rows while replacing stale server rows on re-entry', async () => {
        const id = sessionId('reentry-queued')
        const cached = makeAgentMessage({ id: 'cached', seq: 40, at: 4_000 })
        const queued = makeUserMessage({
            id: 'local-1',
            localId: 'local-1',
            createdAt: 4_100,
            invokedAt: null,
            status: 'queued'
        })
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: [cached, queued],
            hasMore: true,
            oldestPositionAt: 4_000,
            oldestPositionSeq: 40,
            newestPositionAt: 4_000,
            newestPositionSeq: 40,
            epoch: 3
        }))

        activateMessageWindow(id)
        const latest = makeAgentMessage({ id: 'latest', seq: 2_000, at: 200_000 })
        const getMessages = vi.fn(async () => latestResponse([latest], { epoch: 3 }))
        await syncTailMessages(createApi(getMessages), id)

        expect(getMessages).toHaveBeenCalledWith(id, { limit: 20 })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual([
            'local-1',
            'latest'
        ])
        expect(getMessageWindowState(id).messages).toContainEqual(expect.objectContaining({
            id: 'local-1',
            status: 'queued'
        }))
    })

    it('keeps the latest page cursor available for older history after re-entry', async () => {
        const id = sessionId('reentry-older-history')
        const cached = makeAgentMessage({ id: 'cached', seq: 40, at: 40_000 })
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: [cached],
            hasMore: true,
            oldestPositionAt: 40_000,
            oldestPositionSeq: 40,
            newestPositionAt: 40_000,
            newestPositionSeq: 40,
            epoch: 3
        }))

        activateMessageWindow(id)
        const latest = [
            makeAgentMessage({ id: 'latest-1', seq: 2_039, at: 2_039_000 }),
            makeAgentMessage({ id: 'latest-2', seq: 2_040, at: 2_040_000 })
        ]
        const older = makeAgentMessage({ id: 'older', seq: 2_038, at: 2_038_000 })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse(latest, {
                limit: INITIAL_PAGE_SIZE,
                epoch: 3,
                hasMore: true,
                nextBeforeAt: 2_039_000,
                nextBeforeSeq: 2_039
            }))
            .mockResolvedValueOnce(beforeResponse([older], {
                epoch: 3,
                hasMore: false,
                nextBeforeAt: 2_038_000,
                nextBeforeSeq: 2_038
            }))
        const api = createApi(getMessages)

        await syncTailMessages(api, id)
        await fetchOlderMessages(api, id)

        expect(getMessages.mock.calls[0]?.[1]).toEqual({ limit: INITIAL_PAGE_SIZE })
        expect(getMessages.mock.calls[1]?.[1]).toEqual({
            beforeAt: 2_039_000,
            beforeSeq: 2_039,
            limit: 200
        })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual([
            'older',
            'latest-1',
            'latest-2'
        ])
    })

    it('keeps cached messages visible when the re-entry refresh fails', async () => {
        const id = sessionId('reentry-refresh-failure')
        const cached = makeAgentMessage({ id: 'cached', seq: 40, at: 40_000 })
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: [cached],
            hasMore: true,
            oldestPositionAt: 40_000,
            oldestPositionSeq: 40,
            newestPositionAt: 40_000,
            newestPositionSeq: 40,
            epoch: 3
        }))

        activateMessageWindow(id)
        const getMessages = vi.fn(async () => {
            throw new Error('latest tail unavailable')
        })

        await syncTailMessages(createApi(getMessages), id)

        expect(getMessages).toHaveBeenCalledWith(id, { limit: INITIAL_PAGE_SIZE })
        expect(getMessageWindowState(id)).toMatchObject({
            messages: [cached],
            isSyncingTail: false,
            warning: 'latest tail unavailable'
        })
    })

    it('preserves live and optimistic rows that arrive during a re-entry refresh', async () => {
        const id = sessionId('reentry-concurrent-rows')
        const cached = makeAgentMessage({ id: 'cached', seq: 40, at: 40_000 })
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: [cached],
            hasMore: true,
            oldestPositionAt: 40_000,
            oldestPositionSeq: 40,
            newestPositionAt: 40_000,
            newestPositionSeq: 40,
            epoch: 3
        }))

        activateMessageWindow(id)
        const response = deferred<MessagesResponse>()
        const getMessages = vi.fn(async () => await response.promise)
        const syncing = syncTailMessages(createApi(getMessages), id)
        await vi.waitFor(() => expect(getMessages).toHaveBeenCalledWith(id, { limit: INITIAL_PAGE_SIZE }))

        const optimistic = makeUserMessage({
            id: 'local-1',
            localId: 'local-1',
            createdAt: 41_000,
            invokedAt: null,
            status: 'sending'
        })
        appendOptimisticMessage(id, optimistic)
        const live = makeAgentMessage({ id: 'live', seq: 41, at: 41_000 })
        ingestIncomingMessages(id, [live])

        response.resolve(latestResponse([
            makeAgentMessage({ id: 'latest', seq: 2_040, at: 2_040_000 })
        ], { limit: INITIAL_PAGE_SIZE, epoch: 3 }))
        await syncing

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual([
            'live',
            'local-1',
            'latest'
        ])
    })

    it('keeps incremental synchronization for non-activation refreshes', async () => {
        const id = sessionId('incremental-refresh')
        const cached = makeAgentMessage({ id: 'cached', seq: 40, at: 40_000 })
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: [cached],
            hasMore: true,
            oldestPositionAt: 40_000,
            oldestPositionSeq: 40,
            newestPositionAt: 40_000,
            newestPositionSeq: 40,
            epoch: 3,
            requiresLatestReset: false
        }))

        const latest = makeAgentMessage({ id: 'latest', seq: 41, at: 41_000 })
        const getMessages = vi.fn(async () => afterResponse([latest], {
            epoch: 3,
            nextAfterAt: 41_000,
            nextAfterSeq: 41,
            snapshotHeadAt: 41_000,
            snapshotHeadSeq: 41
        }))
        await syncTailMessages(createApi(getMessages), id)

        expect(getMessages).toHaveBeenCalledWith(id, {
            afterAt: 40_000,
            afterSeq: 40,
            untilAt: null,
            untilSeq: null,
            epoch: 3,
            limit: 200
        })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual([
            'cached',
            'latest'
        ])
    })

    it('preserves SSE rows that arrive while the latest snapshot is in flight', async () => {
        const id = sessionId('latest-sse-race')
        const response = deferred<MessagesResponse>()
        const getMessages = vi.fn(async () => await response.promise)
        const syncing = syncTailMessages(createApi(getMessages), id)

        ingestIncomingMessages(id, [
            makeAgentMessage({ id: 'concurrent', seq: 2, at: 2_000 })
        ])
        response.resolve(latestResponse([
            makeAgentMessage({ id: 'snapshot', seq: 1, at: 1_000 })
        ], { epoch: 1 }))
        await syncing

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual([
            'snapshot',
            'concurrent'
        ])
        expect(getMessageWindowState(id).newestSeq).toBe(2)
    })

    it('reconciles an optimistic send echoed by an in-flight latest response', async () => {
        const id = sessionId('latest-optimistic-echo')
        const response = deferred<MessagesResponse>()
        const syncing = syncTailMessages(createApi(vi.fn(async () => await response.promise)), id)
        appendOptimisticMessage(id, makeUserMessage({
            id: 'local-1',
            localId: 'local-1',
            createdAt: 1_000,
            invokedAt: null,
            status: 'sending'
        }))

        response.resolve(latestResponse([
            makeUserMessage({
                id: 'server-1',
                seq: 1,
                localId: 'local-1',
                createdAt: 1_000,
                invokedAt: null
            })
        ], { epoch: 1 }))
        await syncing

        expect(getMessageWindowState(id).messages).toEqual([
            expect.objectContaining({
                id: 'server-1',
                localId: 'local-1',
                status: 'sending'
            })
        ])
    })

    it('uses the oldest retained row after a latest and SSE merge trims the window', async () => {
        const id = sessionId('latest-sse-trim-cursor')
        const response = deferred<MessagesResponse>()
        const getMessages = vi.fn()
            .mockImplementationOnce(async () => await response.promise)
            .mockResolvedValueOnce(beforeResponse([], {
                epoch: 1,
                hasMore: false,
                nextBeforeAt: null,
                nextBeforeSeq: null
            }))
        const api = createApi(getMessages)
        const syncing = syncTailMessages(api, id)

        ingestIncomingMessages(id, Array.from({ length: 450 }, (_, index) => {
            const seq = index + 201
            return makeAgentMessage({ id: `concurrent-${seq}`, seq, at: seq })
        }))
        response.resolve(latestResponse(
            Array.from({ length: 200 }, (_, index) => {
                const seq = index + 1
                return makeAgentMessage({ id: `snapshot-${seq}`, seq, at: seq })
            }),
            {
                epoch: 1,
                hasMore: false,
                nextBeforeAt: 1,
                nextBeforeSeq: 1
            }
        ))
        await syncing

        await fetchOlderMessages(api, id)

        expect(getMessages.mock.calls[1]?.[1]).toEqual({
            beforeAt: 251,
            beforeSeq: 251,
            limit: 200
        })
    })

    it('commits each forward page before the next page resolves', async () => {
        const id = sessionId('page-commit')
        const initial = makeAgentMessage({ id: 'initial', seq: 1, at: 1_000 })
        const firstDelta = makeAgentMessage({ id: 'delta-1', seq: 2, at: 2_000 })
        const secondDelta = makeAgentMessage({ id: 'delta-2', seq: 3, at: 3_000 })
        const secondPage = deferred<MessagesResponse>()
        let call = 0
        const getMessages = vi.fn(async () => {
            call += 1
            if (call === 1) return latestResponse([initial], { epoch: 1 })
            if (call === 2) {
                return afterResponse([firstDelta], {
                    epoch: 1,
                    nextAfterAt: 2_000,
                    nextAfterSeq: 2,
                    snapshotHeadAt: 3_000,
                    snapshotHeadSeq: 3,
                    hasMore: true
                })
            }
            return await secondPage.promise
        })
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        const syncing = syncTailMessages(api, id)
        await vi.waitFor(() => {
            expect(getMessageWindowState(id).messages.map((message) => message.id)).toContain('delta-1')
            expect(getMessages).toHaveBeenCalledTimes(3)
        })
        expect(getMessageWindowState(id).isSyncingTail).toBe(true)

        secondPage.resolve(afterResponse([secondDelta], {
            epoch: 1,
            nextAfterAt: 3_000,
            nextAfterSeq: 3,
            snapshotHeadAt: 3_000,
            snapshotHeadSeq: 3
        }))
        await syncing

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual([
            'initial',
            'delta-1',
            'delta-2'
        ])
    })

    it('keeps the newest SSE cursor when a forward page finishes behind it', async () => {
        const id = sessionId('forward-sse-cursor')
        const initial = makeAgentMessage({ id: 'initial', seq: 10, at: 1_000 })
        const stalePage = deferred<MessagesResponse>()
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([initial], { epoch: 5 }))
            .mockImplementationOnce(async () => await stalePage.promise)
            .mockResolvedValueOnce(afterResponse([], {
                epoch: 5,
                nextAfterAt: 1_200,
                nextAfterSeq: 12,
                snapshotHeadAt: 1_200,
                snapshotHeadSeq: 12
            }))
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        const syncing = syncTailMessages(api, id)
        await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(2))
        ingestIncomingMessages(id, [
            makeAgentMessage({ id: 'concurrent', seq: 12, at: 1_200 })
        ])
        stalePage.resolve(afterResponse([
            makeAgentMessage({ id: 'page', seq: 11, at: 1_100 })
        ], {
            epoch: 5,
            nextAfterAt: 1_100,
            nextAfterSeq: 11,
            snapshotHeadAt: 1_100,
            snapshotHeadSeq: 11
        }))
        await syncing

        await syncTailMessages(api, id)

        expect(getMessages.mock.calls[2]?.[1]).toEqual({
            afterAt: 1_200,
            afterSeq: 12,
            untilAt: null,
            untilSeq: null,
            epoch: 5,
            limit: 200
        })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual([
            'initial',
            'page',
            'concurrent'
        ])
    })

    it('invalidates an in-flight incremental request when re-entry prioritizes latest', async () => {
        const id = sessionId('reentry-in-flight')
        const cached = makeAgentMessage({ id: 'cached', seq: 40, at: 40_000 })
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: [cached],
            hasMore: true,
            oldestPositionAt: 40_000,
            oldestPositionSeq: 40,
            newestPositionAt: 40_000,
            newestPositionSeq: 40,
            epoch: 3,
            requiresLatestReset: false
        }))

        const staleResponse = deferred<MessagesResponse>()
        const latest = makeAgentMessage({ id: 'latest', seq: 2_040, at: 2_040_000 })
        const getMessages = vi.fn()
            .mockImplementationOnce(async () => await staleResponse.promise)
            .mockResolvedValueOnce(latestResponse([latest], { epoch: 3 }))
        const api = createApi(getMessages)
        const initialSync = syncTailMessages(api, id)
        await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(1))

        activateMessageWindow(id)
        const reentrySync = syncTailMessages(api, id)
        await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(2))
        expect(getMessages.mock.calls[1]?.[1]).toEqual({ limit: 20 })
        staleResponse.resolve(afterResponse([
            makeAgentMessage({ id: 'stale-page', seq: 41, at: 41_000 })
        ], {
            epoch: 3,
            nextAfterAt: 41_000,
            nextAfterSeq: 41,
            snapshotHeadAt: 2_040_000,
            snapshotHeadSeq: 2_040,
            hasMore: true
        }))

        await initialSync
        await reentrySync

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['latest'])
    })

    it('deduplicates SSE and REST delivery while preserving the authoritative invocation timestamp', async () => {
        const id = sessionId('dedupe')
        const initial = makeAgentMessage({ id: 'initial', seq: 1, at: 1_000 })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([initial], { epoch: 2 }))
            .mockResolvedValueOnce(afterResponse([
                makeAgentMessage({ id: 'same', seq: 2, at: 1_500, invokedAt: null })
            ], {
                epoch: 2,
                nextAfterAt: 2_000,
                nextAfterSeq: 2,
                snapshotHeadAt: 2_000,
                snapshotHeadSeq: 2
            }))
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        ingestIncomingMessages(id, [makeAgentMessage({ id: 'same', seq: 2, at: 1_500, invokedAt: 2_000 })])
        await syncTailMessages(api, id)

        const matches = getMessageWindowState(id).messages.filter((message) => message.id === 'same')
        expect(matches).toHaveLength(1)
        expect(matches[0]?.invokedAt).toBe(2_000)
    })

    it('does not advance the tail cursor from an out-of-band consumed update', async () => {
        const id = sessionId('consumed-cursor-gap')
        const queued = makeUserMessage({
            id: 'queued',
            seq: 1,
            localId: 'local-1',
            createdAt: 1_000,
            invokedAt: null,
            status: 'queued'
        })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([queued], { epoch: 1 }))
            .mockResolvedValueOnce(afterResponse([
                makeAgentMessage({ id: 'missed', seq: 2, at: 2_000 })
            ], {
                epoch: 1,
                nextAfterAt: 3_000,
                nextAfterSeq: 1,
                snapshotHeadAt: 3_000,
                snapshotHeadSeq: 1
            }))
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        markMessagesConsumed(id, ['local-1'], 3_000)
        await syncTailMessages(api, id)

        expect(getMessages.mock.calls[1]?.[1]).toEqual({
            afterAt: 1_000,
            afterSeq: 1,
            untilAt: null,
            untilSeq: null,
            epoch: 1,
            limit: 200
        })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual([
            'missed',
            'queued'
        ])
    })

    it('runs a guaranteed trailing request after an in-flight synchronization', async () => {
        const id = sessionId('trailing')
        const firstRequest = deferred<MessagesResponse>()
        const secondRequest = deferred<MessagesResponse>()
        const getMessages = vi.fn()
            .mockImplementationOnce(async () => await firstRequest.promise)
            .mockImplementationOnce(async () => await secondRequest.promise)
        const api = createApi(getMessages)

        const first = syncTailMessages(api, id)
        const trailing = syncTailMessages(api, id, { ensureAfterCurrent: true })
        expect(getMessages).toHaveBeenCalledTimes(1)

        firstRequest.resolve(latestResponse([
            makeAgentMessage({ id: 'first', seq: 1, at: 1_000 })
        ], { epoch: 1 }))
        await first
        await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(2))

        let trailingResolved = false
        void trailing.then(() => {
            trailingResolved = true
        })
        await Promise.resolve()
        expect(trailingResolved).toBe(false)

        secondRequest.resolve(afterResponse([], {
            epoch: 1,
            nextAfterAt: 1_000,
            nextAfterSeq: 1,
            snapshotHeadAt: 1_000,
            snapshotHeadSeq: 1
        }))
        await trailing
        expect(trailingResolved).toBe(true)
    })

    it('replaces stale server rows on epoch reset and preserves a not-yet-echoed optimistic send', async () => {
        const id = sessionId('epoch-reset')
        const old = makeAgentMessage({ id: 'old', seq: 1, at: 1_000 })
        const fresh = makeAgentMessage({ id: 'fresh', seq: 2, at: 2_000 })
        const optimistic = makeUserMessage({
            id: 'local-1',
            localId: 'local-1',
            createdAt: 1_500,
            invokedAt: null,
            status: 'sending'
        })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([old], { epoch: 1 }))
            .mockResolvedValueOnce(latestResponse([fresh], { epoch: 2, reset: true }))
        const api = createApi(getMessages)
        await syncTailMessages(api, id)
        appendOptimisticMessage(id, optimistic)

        await syncTailMessages(api, id)

        const state = getMessageWindowState(id)
        expect(state.messages.map((message) => message.id)).toEqual(['local-1', 'fresh'])
        expect(state.epoch).toBe(2)
    })

    it('preserves concurrent SSE and optimistic rows while applying an epoch reset', async () => {
        const id = sessionId('epoch-reset-sse-race')
        const old = makeAgentMessage({ id: 'old', seq: 1, at: 1_000 })
        const reset = deferred<MessagesResponse>()
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([old], { epoch: 1 }))
            .mockImplementationOnce(async () => await reset.promise)
        const api = createApi(getMessages)
        await syncTailMessages(api, id)
        appendOptimisticMessage(id, makeUserMessage({
            id: 'local-reset',
            localId: 'local-reset',
            createdAt: 1_500,
            invokedAt: null,
            status: 'sending'
        }))

        const syncing = syncTailMessages(api, id)
        await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(2))
        ingestIncomingMessages(id, [
            makeAgentMessage({ id: 'concurrent', seq: 3, at: 3_000 })
        ])
        reset.resolve(latestResponse([
            makeAgentMessage({ id: 'fresh', seq: 2, at: 2_000 })
        ], { epoch: 2, reset: true }))
        await syncing

        const state = getMessageWindowState(id)
        expect(state.messages.map((message) => message.id)).toEqual([
            'local-reset',
            'fresh',
            'concurrent'
        ])
        expect(state.epoch).toBe(2)
        expect(state.newestSeq).toBe(3)
    })

    it('removes earlier HTTP pages when the epoch resets later in the same catch-up', async () => {
        const id = sessionId('mid-catch-up-reset')
        const reset = deferred<MessagesResponse>()
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([
                makeAgentMessage({ id: 'initial', seq: 1, at: 1_000 })
            ], { epoch: 1 }))
            .mockResolvedValueOnce(afterResponse([
                makeAgentMessage({ id: 'stale-page', seq: 2, at: 2_000 })
            ], {
                epoch: 1,
                nextAfterAt: 2_000,
                nextAfterSeq: 2,
                snapshotHeadAt: 3_000,
                snapshotHeadSeq: 3,
                hasMore: true
            }))
            .mockImplementationOnce(async () => await reset.promise)
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        const syncing = syncTailMessages(api, id)
        await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(3))
        ingestIncomingMessages(id, [
            makeAgentMessage({ id: 'concurrent', seq: 11, at: 11_000 })
        ])
        reset.resolve(latestResponse([
            makeAgentMessage({ id: 'fresh', seq: 10, at: 10_000 })
        ], { epoch: 2, reset: true }))
        await syncing

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual([
            'fresh',
            'concurrent'
        ])
        expect(getMessageWindowState(id).epoch).toBe(2)
    })

    it('invalidates an old request when the window is cleared and reloaded', async () => {
        const id = sessionId('clear-generation')
        const stale = deferred<MessagesResponse>()
        const getMessages = vi.fn()
            .mockImplementationOnce(async () => await stale.promise)
            .mockResolvedValueOnce(latestResponse([
                makeAgentMessage({ id: 'fresh', seq: 2, at: 2_000 })
            ], { epoch: 0 }))
        const api = createApi(getMessages)

        const oldSync = syncTailMessages(api, id)
        clearMessageWindow(id)
        await syncTailMessages(api, id)
        stale.reject(new Error('stale failure'))
        await oldSync

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['fresh'])
        expect(getMessageWindowState(id).warning).toBeNull()
    })

    it('releases a historical target lock when the window is cleared', async () => {
        const id = sessionId('clear-target-lock')
        const getMessages = vi.fn(async () => latestResponse([
            makeAgentMessage({ id: 'fresh-after-clear', seq: 1, at: 1_000 })
        ]))
        const api = createApi(getMessages)

        setMessageWindowTargetLock(id, true)
        clearMessageWindow(id)
        await syncTailMessages(api, id)

        expect(getMessages).toHaveBeenCalledTimes(1)
        expect(getMessageWindowState(id).messages.map((message) => message.id))
            .toEqual(['fresh-after-clear'])
    })

    it('does not backfill older pages during the latest-tail request', async () => {
        const id = sessionId('no-cold-backfill')
        const traceRows = Array.from({ length: 200 }, (_, index) =>
            makeAgentRunMessage(`trace-${index}`, index + 101, index + 10_000)
        )
        const getMessages = vi.fn(async () => latestResponse(traceRows, {
            epoch: 0,
            hasMore: true,
            nextBeforeAt: 10_000,
            nextBeforeSeq: 101
        }))

        await syncTailMessages(createApi(getMessages), id)

        expect(getMessages).toHaveBeenCalledTimes(1)
        expect(getMessages).toHaveBeenCalledWith(id, { limit: INITIAL_PAGE_SIZE })
        expect(getMessageWindowState(id).hasMore).toBe(true)
    })
})

describe('history view and older pagination', () => {
    it('appends while reading history, then compacts at the tail', () => {
        const id = sessionId('history-unseen')
        const initial = Array.from({ length: VISIBLE_WINDOW_SIZE }, (_, index) =>
            makeAgentMessage({ id: `initial-${index}`, seq: index + 1, at: index + 1 })
        )
        ingestIncomingMessages(id, initial)
        setMessageViewMode(id, 'history')

        ingestIncomingMessages(id, [
            makeAgentMessage({ id: 'new-1', seq: 401, at: 401 }),
            makeAgentMessage({ id: 'new-2', seq: 402, at: 402 })
        ])

        expect(getMessageWindowState(id).viewMode).toBe('history')
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toContain('new-2')

        setMessageViewMode(id, 'tail')
        const state = getMessageWindowState(id)
        expect(state.viewMode).toBe('tail')
        expect(state.messages).toHaveLength(VISIBLE_WINDOW_SIZE)
        expect(state.messages.at(-1)?.id).toBe('new-2')
    })

    it('keeps rows dropped during tail compaction available to older pagination', async () => {
        const id = sessionId('tail-compaction-cursor')
        ingestIncomingMessages(id, Array.from({ length: VISIBLE_WINDOW_SIZE }, (_, index) => {
            const seq = index + 1
            return makeAgentMessage({ id: `initial-${seq}`, seq, at: seq })
        }))
        setMessageViewMode(id, 'history')
        ingestIncomingMessages(id, [
            makeAgentMessage({ id: 'new-401', seq: 401, at: 401 }),
            makeAgentMessage({ id: 'new-402', seq: 402, at: 402 })
        ])

        setMessageViewMode(id, 'tail')
        expect(getMessageWindowState(id).hasMore).toBe(true)

        const getMessages = vi.fn(async () => beforeResponse([
            makeAgentMessage({ id: 'initial-1', seq: 1, at: 1 }),
            makeAgentMessage({ id: 'initial-2', seq: 2, at: 2 })
        ], {
            epoch: 0,
            hasMore: false,
            nextBeforeAt: 1,
            nextBeforeSeq: 1
        }))
        await fetchOlderMessages(createApi(getMessages), id)

        expect(getMessages).toHaveBeenCalledWith(id, {
            beforeAt: 3,
            beforeSeq: 3,
            limit: 200
        })
        expect(getMessageWindowState(id).messages).toHaveLength(VISIBLE_WINDOW_SIZE + 2)
    })

    it('falls back to a latest request after the bounded history window overflows', async () => {
        const id = sessionId('history-overflow')
        const initial = makeAgentMessage({ id: 'initial', seq: 1, at: 1 })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([initial], { epoch: 1 }))
            .mockResolvedValueOnce(latestResponse([
                makeAgentMessage({ id: 'latest', seq: 1_000, at: 1_000 })
            ], { epoch: 1 }))
        const api = createApi(getMessages)
        await syncTailMessages(api, id)
        setMessageViewMode(id, 'history')

        ingestIncomingMessages(id, Array.from({ length: HISTORY_WINDOW_SIZE + 10 }, (_, index) =>
            makeAgentMessage({ id: `overflow-${index}`, seq: index + 2, at: index + 2 })
        ))
        expect(getMessageWindowState(id).messages).toHaveLength(HISTORY_WINDOW_SIZE)

        setMessageViewMode(id, 'tail')
        await syncTailMessages(api, id)

        expect(getMessages.mock.calls[1]?.[1]).toEqual({ limit: 200 })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toContain('latest')
    })

    it('loads exactly one raw older page with the paired composite cursor', async () => {
        const id = sessionId('older-page')
        const latest = makeAgentMessage({ id: 'latest', seq: 10, at: 10_000 })
        const older = makeAgentMessage({ id: 'older', seq: 9, at: 9_000 })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([latest], {
                epoch: 4,
                hasMore: true,
                nextBeforeAt: 10_000,
                nextBeforeSeq: 10
            }))
            .mockResolvedValueOnce(beforeResponse([older], {
                epoch: 4,
                hasMore: false,
                nextBeforeAt: 9_000,
                nextBeforeSeq: 9
            }))
        const api = createApi(getMessages)
        await syncTailMessages(api, id)
        await fetchOlderMessages(api, id)

        expect(getMessages).toHaveBeenCalledTimes(2)
        expect(getMessages.mock.calls[1]?.[1]).toEqual({
            beforeAt: 10_000,
            beforeSeq: 10,
            limit: 200
        })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['older', 'latest'])
    })

    it('advances the tail revision for live messages but not older-page loads', async () => {
        const id = sessionId('tail-revision')
        const latest = makeAgentMessage({ id: 'latest', seq: 10, at: 10_000 })
        const older = makeAgentMessage({ id: 'older', seq: 9, at: 9_000 })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([latest], {
                epoch: 4,
                hasMore: true,
                nextBeforeAt: 10_000,
                nextBeforeSeq: 10
            }))
            .mockResolvedValueOnce(beforeResponse([older], {
                epoch: 4,
                hasMore: false,
                nextBeforeAt: 9_000,
                nextBeforeSeq: 9
            }))
        const api = createApi(getMessages)

        await syncTailMessages(api, id)
        const afterTailSync = getMessageWindowState(id).tailRevision
        setMessageViewMode(id, 'history')
        await fetchOlderMessages(api, id)

        expect(getMessageWindowState(id).tailRevision).toBe(afterTailSync)

        ingestIncomingMessages(id, [
            makeAgentMessage({ id: 'new-live', seq: 11, at: 11_000 })
        ])

        expect(getMessageWindowState(id).tailRevision).toBe(afterTailSync + 1)
    })

    it('leaves the window unchanged when the final older-page apply check rejects', async () => {
        const id = sessionId('older-page-apply-rejected')
        const latest = makeAgentMessage({ id: 'latest', seq: 10, at: 10_000 })
        const older = makeAgentMessage({ id: 'older', seq: 9, at: 9_000 })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([latest], {
                epoch: 4,
                hasMore: true,
                nextBeforeAt: 10_000,
                nextBeforeSeq: 10
            }))
            .mockResolvedValueOnce(beforeResponse([older], {
                epoch: 4,
                hasMore: false,
                nextBeforeAt: 9_000,
                nextBeforeSeq: 9
            }))
        const api = createApi(getMessages)
        await syncTailMessages(api, id)
        const before = getMessageWindowState(id)

        const onBeforeApply = vi.fn(() => false)
        const outcome = await fetchOlderMessages(api, id, { onBeforeApply })

        expect(onBeforeApply).toHaveBeenCalledWith(before.historyVersion + 1)
        expect(outcome).toEqual({ kind: 'stopped', reason: 'invalidated' })
        expect(getMessageWindowState(id)).toMatchObject({
            messages: [latest],
            isLoadingMore: false,
            historyVersion: before.historyVersion
        })
    })

    it('advances through hidden older rows without retaining them in the visible window', async () => {
        const id = sessionId('hidden-older-page')
        const latest = makeAgentMessage({ id: 'latest', seq: 10, at: 10_000 })
        const hidden = makeHiddenAgentMessage({ id: 'hidden', seq: 9, at: 9_000 })
        const older = makeAgentMessage({ id: 'older', seq: 8, at: 8_000 })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([latest], {
                epoch: 4,
                hasMore: true,
                nextBeforeAt: 10_000,
                nextBeforeSeq: 10
            }))
            .mockResolvedValueOnce(beforeResponse([hidden], {
                epoch: 4,
                hasMore: true,
                nextBeforeAt: 9_000,
                nextBeforeSeq: 9
            }))
            .mockResolvedValueOnce(beforeResponse([older], {
                epoch: 4,
                hasMore: false,
                nextBeforeAt: 8_000,
                nextBeforeSeq: 8
            }))
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        const hiddenOutcome = await fetchOlderMessages(api, id)
        expect(hiddenOutcome).toMatchObject({
            kind: 'applied',
            addedRenderableCount: 0
        })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['latest'])

        const visibleOutcome = await fetchOlderMessages(api, id)
        expect(visibleOutcome).toMatchObject({
            kind: 'applied',
            addedRenderableCount: 1
        })
        expect(getMessages.mock.calls[2]?.[1]).toMatchObject({
            beforeAt: 9_000,
            beforeSeq: 9
        })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['older', 'latest'])
    })

    it('discards an older response invalidated by a concurrent epoch reset', async () => {
        const id = sessionId('older-reset-race')
        const older = deferred<MessagesResponse>()
        const getMessages = vi.fn(async (_sessionId: string, options?: Parameters<ApiClient['getMessages']>[1]) => {
            if (options?.beforeAt !== undefined) {
                return await older.promise
            }
            if (options?.afterAt !== undefined) {
                return latestResponse([
                    makeAgentMessage({ id: 'fresh', seq: 20, at: 20_000 })
                ], { epoch: 2, reset: true })
            }
            return latestResponse([
                makeAgentMessage({ id: 'initial', seq: 10, at: 10_000 })
            ], {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 10_000,
                nextBeforeSeq: 10
            })
        }) as ApiClient['getMessages']
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        const loadingOlder = fetchOlderMessages(api, id)
        await vi.waitFor(() => expect(getMessageWindowState(id).isLoadingMore).toBe(true))
        await syncTailMessages(api, id)
        expect(getMessageWindowState(id)).toMatchObject({
            epoch: 2,
            isLoadingMore: false
        })

        older.resolve(beforeResponse([
            makeAgentMessage({ id: 'stale-older', seq: 9, at: 9_000 })
        ], {
            epoch: 1,
            hasMore: false,
            nextBeforeAt: 9_000,
            nextBeforeSeq: 9
        }))
        expect(await loadingOlder).toEqual({ kind: 'stopped', reason: 'invalidated' })

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['fresh'])
        expect(getMessageWindowState(id).epoch).toBe(2)
    })

    it('treats an invalidated older request rejection as a stopped load', async () => {
        const id = sessionId('older-rejection-after-reset')
        const older = deferred<MessagesResponse>()
        const getMessages = vi.fn(async (_sessionId: string, options?: Parameters<ApiClient['getMessages']>[1]) => {
            if (options?.beforeAt !== undefined) {
                return await older.promise
            }
            if (options?.afterAt !== undefined) {
                return latestResponse([
                    makeAgentMessage({ id: 'fresh', seq: 20, at: 20_000 })
                ], { epoch: 2, reset: true })
            }
            return latestResponse([
                makeAgentMessage({ id: 'initial', seq: 10, at: 10_000 })
            ], {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 10_000,
                nextBeforeSeq: 10
            })
        }) as ApiClient['getMessages']
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        const loadingOlder = fetchOlderMessages(api, id)
        await vi.waitFor(() => expect(getMessageWindowState(id).isLoadingMore).toBe(true))
        await syncTailMessages(api, id)

        older.reject(new Error('stale transport failure'))

        expect(await loadingOlder).toEqual({ kind: 'stopped', reason: 'invalidated' })
        expect(getMessageWindowState(id).warning).toBeNull()
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['fresh'])
    })

    it('rejects an older page that resolves after a reset request starts but before it applies', async () => {
        const id = sessionId('older-before-reset-response')
        const older = deferred<MessagesResponse>()
        const reset = deferred<MessagesResponse>()
        const getMessages = vi.fn(async (_sessionId: string, options?: Parameters<ApiClient['getMessages']>[1]) => {
            if (options?.beforeAt !== undefined) {
                return await older.promise
            }
            if (options?.afterAt !== undefined) {
                return await reset.promise
            }
            return latestResponse([
                makeAgentMessage({ id: 'initial', seq: 10, at: 10_000 })
            ], {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 10_000,
                nextBeforeSeq: 10
            })
        }) as ApiClient['getMessages']
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        const loadingOlder = fetchOlderMessages(api, id)
        await vi.waitFor(() => expect(getMessageWindowState(id).isLoadingMore).toBe(true))
        const syncing = syncTailMessages(api, id)
        await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(3))

        older.resolve(beforeResponse([
            makeAgentMessage({ id: 'stale-older', seq: 9, at: 9_000 })
        ], {
            epoch: 1,
            hasMore: false,
            nextBeforeAt: 9_000,
            nextBeforeSeq: 9
        }))
        expect(await loadingOlder).toEqual({ kind: 'stopped', reason: 'invalidated' })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['initial'])

        reset.resolve(latestResponse([
            makeAgentMessage({ id: 'fresh', seq: 20, at: 20_000 })
        ], { epoch: 2, reset: true }))
        await syncing

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['fresh'])
        expect(getMessageWindowState(id).epoch).toBe(2)
    })

    it.each([
        { change: 'a new epoch', epoch: 2 },
        { change: 'late rows after a rewrite', epoch: 4, rewriteEpoch: 2 },
        { change: 'an earlier epoch', epoch: 0 }
    ])('ends the current coverage run when an older page discovers $change', async ({ epoch, rewriteEpoch }) => {
        const id = sessionId(`older-epoch-mismatch-${epoch}`)
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([
                makeAgentMessage({ id: 'initial', seq: 10, at: 10_000 })
            ], {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 10_000,
                nextBeforeSeq: 10
            }))
            .mockResolvedValueOnce(beforeResponse([], {
                epoch,
                rewriteEpoch,
                hasMore: false,
                nextBeforeAt: null,
                nextBeforeSeq: null
            }))
            .mockResolvedValueOnce(latestResponse([
                makeAgentMessage({ id: 'fresh', seq: 20, at: 20_000 })
            ], { epoch }))
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        const loadedOlderPage = await fetchOlderMessages(api, id)

        expect(loadedOlderPage).toEqual({ kind: 'stopped', reason: 'epoch-reset' })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['fresh'])
        expect(getMessageWindowState(id).epoch).toBe(epoch)
    })

    it('keeps reading back when rows were only stored late', async () => {
        const id = sessionId('older-late-rows')
        const row = (seq: number) => makeAgentMessage({ id: `row-${seq}`, seq, at: seq * 1_000 })
        const getMessages = vi.fn()
            .mockResolvedValueOnce(latestResponse([row(10)], {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: 10_000,
                nextBeforeSeq: 10
            }))
            .mockResolvedValueOnce(beforeResponse([row(9)], {
                epoch: 2,
                rewriteEpoch: 1,
                hasMore: true,
                nextBeforeAt: 9_000,
                nextBeforeSeq: 9
            }))
            .mockResolvedValueOnce(beforeResponse([row(8)], {
                epoch: 4,
                rewriteEpoch: 1,
                hasMore: true,
                nextBeforeAt: 8_000,
                nextBeforeSeq: 8
            }))
            .mockResolvedValueOnce(latestResponse([
                makeAgentMessage({ id: 'missed', seq: 11, at: 9_500 }),
                row(10)
            ], { epoch: 4, reset: true }))
        const api = createApi(getMessages)
        await syncTailMessages(api, id)

        expect(await fetchOlderMessages(api, id)).toMatchObject({ kind: 'applied', hasMore: true })
        expect(await fetchOlderMessages(api, id)).toMatchObject({ kind: 'applied', hasMore: true })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['row-8', 'row-9', 'row-10'])

        // The tail sync still names the epoch of the loaded rows, so the hub
        // sends the late rows this client may have missed.
        await syncTailMessages(api, id)
        expect(getMessages).toHaveBeenLastCalledWith(id, expect.objectContaining({ afterSeq: 10, epoch: 1 }))
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['missed', 'row-10'])
        expect(getMessageWindowState(id).epoch).toBe(4)
    })

    it('protects regular conversation rows from an agent-run flood', () => {
        const id = sessionId('agent-run-budget')
        const root = makeUserMessage({ id: 'root', seq: 1, invokedAt: 1, createdAt: 1 })
        ingestIncomingMessages(id, [
            root,
            ...Array.from({ length: VISIBLE_WINDOW_SIZE + 1 }, (_, index) =>
                makeAgentRunMessage(`run-${index}`, index + 2, index + 2)
            )
        ])

        expect(getMessageWindowState(id).messages.some((message) => message.id === 'root')).toBe(true)
    })

    describe('with more subagent rows than the window holds', () => {
        const makeRows = (count: number, firstSeq: number, parentToolUseId?: string) => (
            Array.from({ length: count }, (_, index) => makeClaudeMessage({
                id: `row-${firstSeq + index}`,
                seq: firstSeq + index,
                parentToolUseId
            }))
        )
        const shownSeqs = (id: string) => getMessageWindowState(id).messages.map((message) => message.seq)

        it('keeps the conversation and the newest rows of the subagent', () => {
            const id = sessionId('subagent-flood')
            const conversation = makeRows(50, 1)
            const steps = makeRows(VISIBLE_WINDOW_SIZE * 2, 51, 'toolu_agent')

            ingestIncomingMessages(id, conversation)
            for (let index = 0; index < steps.length; index += 100) {
                ingestIncomingMessages(id, steps.slice(index, index + 100))
            }

            expect(shownSeqs(id)).toEqual(
                [...conversation, ...steps.slice(-(VISIBLE_WINDOW_SIZE - 50))].map((message) => message.seq)
            )
            expect(getMessageWindowState(id).hasMore).toBe(false)
        })

        it('trims the conversation once the subagent is down to half of the window', () => {
            const id = sessionId('subagent-half')
            const conversation = makeRows(VISIBLE_WINDOW_SIZE, 1)
            const steps = makeRows(VISIBLE_WINDOW_SIZE, VISIBLE_WINDOW_SIZE + 1, 'toolu_agent')

            ingestIncomingMessages(id, [...conversation, ...steps])

            const half = VISIBLE_WINDOW_SIZE / 2
            expect(shownSeqs(id)).toEqual(
                [...conversation.slice(-half), ...steps.slice(-half)].map((message) => message.seq)
            )
            expect(getMessageWindowState(id).hasMore).toBe(true)
        })

        it('leaves a quiet subagent its rows while another one floods the window', () => {
            const id = sessionId('subagent-quiet')
            const quiet = makeRows(10, 1, 'toolu_quiet')

            ingestIncomingMessages(id, [...quiet, ...makeRows(VISIBLE_WINDOW_SIZE * 2, 11, 'toolu_busy')])

            expect(shownSeqs(id).slice(0, 10)).toEqual(quiet.map((message) => message.seq))
        })

        it('keeps the call of a nested subagent and its result as long as its rows', () => {
            const id = sessionId('subagent-nested-call')
            const call = makeClaudeMessage({
                id: 'inner-call',
                seq: 1,
                parentToolUseId: 'toolu_outer',
                startsToolUseId: 'toolu_inner'
            })
            const launched = makeClaudeMessage({
                id: 'inner-launched',
                seq: 2,
                parentToolUseId: 'toolu_outer',
                resultOfToolUseId: 'toolu_inner'
            })

            ingestIncomingMessages(id, [
                call,
                launched,
                ...makeRows(VISIBLE_WINDOW_SIZE, 3, 'toolu_outer'),
                ...makeRows(VISIBLE_WINDOW_SIZE, VISIBLE_WINDOW_SIZE + 3, 'toolu_inner')
            ])

            expect(shownSeqs(id).slice(0, 2)).toEqual([1, 2])
        })

        it('drops a call together with its result', () => {
            const id = sessionId('subagent-call-pair')
            const inOuter = { parentToolUseId: 'toolu_outer' }

            ingestIncomingMessages(id, [
                makeClaudeMessage({ id: 'call', seq: 1, startsToolUseId: 'toolu_tool', ...inOuter }),
                makeClaudeMessage({ id: 'text', seq: 2, ...inOuter }),
                makeClaudeMessage({ id: 'result', seq: 3, resultOfToolUseId: 'toolu_tool', ...inOuter }),
                ...makeRows(VISIBLE_WINDOW_SIZE - 2, 4, 'toolu_outer')
            ])

            expect(shownSeqs(id).slice(0, 2)).toEqual([2, 4])
        })

        it('drops a call together with a result that sorts before it', () => {
            const id = sessionId('subagent-result-before-call')
            const inOuter = { parentToolUseId: 'toolu_outer' }

            ingestIncomingMessages(id, [
                makeClaudeMessage({ id: 'result', seq: 1, resultOfToolUseId: 'toolu_tool', ...inOuter }),
                makeClaudeMessage({ id: 'call', seq: 2, startsToolUseId: 'toolu_tool', ...inOuter }),
                ...makeRows(VISIBLE_WINDOW_SIZE - 1, 3, 'toolu_outer')
            ])

            expect(shownSeqs(id)[0]).toBe(3)
        })

        it('keeps a row with several results as long as one of the calls', () => {
            const id = sessionId('subagent-shared-result')
            const inOuter = { parentToolUseId: 'toolu_outer' }

            ingestIncomingMessages(id, [
                makeClaudeMessage({ id: 'call-1', seq: 1, startsToolUseId: 'toolu_1', ...inOuter }),
                makeClaudeMessage({ id: 'call-2', seq: 2, startsToolUseId: 'toolu_2', ...inOuter }),
                makeClaudeMessage({ id: 'results', seq: 3, resultOfToolUseId: ['toolu_1', 'toolu_2'], ...inOuter }),
                ...makeRows(VISIBLE_WINDOW_SIZE - 2, 4, 'toolu_outer')
            ])

            expect(shownSeqs(id).slice(0, 3)).toEqual([2, 3, 4])
        })

        it('keeps a result until its call is loaded', async () => {
            const id = sessionId('subagent-result-first')
            const inOuter = { parentToolUseId: 'toolu_outer' }
            const result = makeClaudeMessage({ id: 'result', seq: 10, resultOfToolUseId: 'toolu_inner', ...inOuter })

            ingestIncomingMessages(id, [result, ...makeRows(VISIBLE_WINDOW_SIZE * 2, 11, 'toolu_outer')])
            expect(shownSeqs(id)[0]).toBe(10)

            ingestIncomingMessages(id, [
                makeClaudeMessage({ id: 'call', seq: 1, startsToolUseId: 'toolu_inner', ...inOuter }),
                ...makeRows(5, 2, 'toolu_inner')
            ])
            expect(shownSeqs(id).slice(0, 7)).toEqual([1, 2, 3, 4, 5, 6, 10])
        })

        const pageOf = (messages: DecryptedMessage[], epoch = 4) => beforeResponse(messages, {
            epoch,
            hasMore: true,
            nextBeforeAt: messages[0]!.createdAt,
            nextBeforeSeq: messages[0]!.seq
        })
        const openAt = async (id: string, getMessages: ReturnType<typeof vi.fn>, seq = 900) => {
            const latest = makeClaudeMessage({ id: 'latest', seq })
            getMessages.mockResolvedValueOnce({ ...pageOf([latest]), page: { ...pageOf([latest]).page, direction: 'latest' } })
            const api = createApi(getMessages as ApiClient['getMessages'])
            await syncTailMessages(api, id)
            return api
        }

        it('reads on past pages that hold nothing else, up to the conversation', async () => {
            const id = sessionId('subagent-read-on')
            const getMessages = vi.fn()
            const api = await openAt(id, getMessages)
            const { historyVersion } = getMessageWindowState(id)
            getMessages
                .mockResolvedValueOnce(pageOf([
                    ...makeRows(3, 800, 'toolu_agent'),
                    makeHiddenAgentMessage({ id: 'hidden', seq: 803, at: 803_000 })
                ]))
                .mockResolvedValueOnce(pageOf(makeRows(3, 700, 'toolu_agent')))
                .mockResolvedValueOnce(pageOf(makeRows(1, 600)))

            const outcome = await fetchOlderMessages(api, id)

            expect(getMessages.mock.calls.slice(1).map(([, query]) => query.beforeSeq)).toEqual([900, 800, 700])
            expect(outcome).toMatchObject({ kind: 'applied', hasMore: true, addedRenderableCount: 7 })
            expect(getMessageWindowState(id).historyVersion).toBe(historyVersion + 1)
            expect(shownSeqs(id)).toEqual([600, 700, 701, 702, 800, 801, 802, 900])

            getMessages.mockResolvedValueOnce(pageOf(makeRows(1, 500)))
            await fetchOlderMessages(api, id)
            expect(getMessages.mock.lastCall?.[1]).toMatchObject({ beforeSeq: 600 })
        })

        it('stops reading on at the start of the history', async () => {
            const id = sessionId('subagent-read-on-start')
            const getMessages = vi.fn()
            const api = await openAt(id, getMessages)
            const page = pageOf(makeRows(3, 1, 'toolu_agent'))
            getMessages.mockResolvedValue({ ...page, page: { ...page.page, hasMore: false } })

            expect(await fetchOlderMessages(api, id)).toMatchObject({ kind: 'applied', hasMore: false })
            expect(getMessages).toHaveBeenCalledTimes(2)
        })

        it('stops reading on after five pages', async () => {
            const id = sessionId('subagent-read-on-limit')
            const getMessages = vi.fn()
            const api = await openAt(id, getMessages)
            getMessages.mockImplementation(async (_sessionId, query) => (
                pageOf(makeRows(3, query.beforeSeq - 3, 'toolu_agent'))
            ))

            await fetchOlderMessages(api, id)

            expect(getMessages).toHaveBeenCalledTimes(6)
            expect(shownSeqs(id)[0]).toBe(885)
        })

        it.each([
            { loaded: 'five full pages of a subagent', conversation: 0, steps: 200 },
            { loaded: 'a page of conversation behind them', conversation: 200, steps: 0 }
        ])('keeps the loaded conversation when it reads $loaded', async ({ conversation, steps }) => {
            const id = sessionId(`subagent-read-on-full-${conversation}`)
            const getMessages = vi.fn()
            const api = await openAt(id, getMessages, 2_001)
            setMessageViewMode(id, 'history')
            ingestIncomingMessages(id, makeRows(HISTORY_WINDOW_SIZE - 1, 2_002))
            const shown = shownSeqs(id)
            getMessages.mockImplementation(async (_sessionId, query) => {
                const isLast = getMessages.mock.calls.length === 6
                return pageOf(makeRows(200, query.beforeSeq - 200, isLast && conversation ? undefined : 'toolu_agent'))
            })

            await fetchOlderMessages(api, id)

            const added = [...makeRows(conversation, 1_001), ...makeRows(steps, 2_001 - steps)]
            expect(shownSeqs(id)).toEqual([...added.map((message) => message.seq), ...shown])
            expect(getMessageWindowState(id).requiresLatestReset).toBe(false)

            await fetchOlderMessages(api, id)
            expect(getMessages.mock.calls[6]?.[1]).toMatchObject({ beforeSeq: 1_001 })
        })

        it('fills the free room when it reads the steps of nested subagents', async () => {
            const id = sessionId('subagent-read-on-nested')
            const getMessages = vi.fn()
            const api = await openAt(id, getMessages, 2_001)
            setMessageViewMode(id, 'history')
            ingestIncomingMessages(id, makeRows(HISTORY_WINDOW_SIZE - 1, 2_002))
            const shown = shownSeqs(id)
            const inOuter = { parentToolUseId: 'toolu_outer' }
            getMessages.mockImplementation(async (_sessionId, query) => (
                pageOf(Array.from({ length: 50 }, (_, index) => {
                    const seq = query.beforeSeq - 200 + index * 4
                    return [
                        makeClaudeMessage({ id: `call-${seq}`, seq, startsToolUseId: `toolu_${seq}`, ...inOuter }),
                        ...makeRows(2, seq + 1, `toolu_${seq}`),
                        makeClaudeMessage({ id: `result-${seq}`, seq: seq + 3, resultOfToolUseId: `toolu_${seq}`, ...inOuter })
                    ]
                }).flat())
            ))

            await fetchOlderMessages(api, id)

            expect(getMessages).toHaveBeenCalledTimes(6)
            expect(shownSeqs(id)).toEqual([...makeRows(200, 1_801).map((message) => message.seq), ...shown])
        })

        it('keeps the result of a call on the last page, even over the limit', async () => {
            const id = sessionId('subagent-read-on-split')
            const getMessages = vi.fn()
            const api = await openAt(id, getMessages, 2_001)
            setMessageViewMode(id, 'history')
            ingestIncomingMessages(id, makeRows(HISTORY_WINDOW_SIZE - 1, 2_002))
            const shown = shownSeqs(id)
            const inOuter = { parentToolUseId: 'toolu_outer' }
            getMessages
                .mockResolvedValueOnce(pageOf([
                    makeClaudeMessage({ id: 'result', seq: 1_801, resultOfToolUseId: 'toolu_tool', ...inOuter }),
                    ...makeRows(199, 1_802, 'toolu_outer')
                ]))
                .mockResolvedValueOnce(pageOf([
                    ...makeRows(199, 1_601),
                    makeClaudeMessage({ id: 'call', seq: 1_800, startsToolUseId: 'toolu_tool', ...inOuter })
                ]))

            await fetchOlderMessages(api, id)

            const loaded = [...makeRows(201, 1_601).map((message) => message.seq), ...shown]
            expect(shownSeqs(id)).toEqual(loaded)
            expect(getMessageWindowState(id).requiresLatestReset).toBe(false)

            getMessages.mockImplementation(async (_sessionId, query) => (
                pageOf(makeRows(200, query.beforeSeq - 200, 'toolu_outer'))
            ))
            await fetchOlderMessages(api, id)

            expect(shownSeqs(id)).toEqual(loaded)
            expect(getMessageWindowState(id).requiresLatestReset).toBe(false)

            getMessages
                .mockResolvedValueOnce(pageOf(makeRows(200, 401, 'toolu_outer')))
                .mockResolvedValueOnce(pageOf(makeRows(1, 400)))
            await fetchOlderMessages(api, id)

            expect(shownSeqs(id)).toEqual([400, ...loaded.slice(0, 799)])
        })

        it('does not grow with the results that are loaded before their calls', async () => {
            const id = sessionId('subagent-read-on-again')
            const getMessages = vi.fn()
            const api = await openAt(id, getMessages, 10_001)
            setMessageViewMode(id, 'history')
            ingestIncomingMessages(id, makeRows(HISTORY_WINDOW_SIZE - 1, 10_002))
            getMessages.mockResolvedValueOnce(pageOf(makeRows(200, 9_801)))
            await fetchOlderMessages(api, id)
            const full = shownSeqs(id)
            // Every other load starts with the results of two calls that only the next one brings.
            getMessages.mockImplementation(async (_sessionId, query) => pageOf(Array.from({ length: 200 }, (_, index) => {
                const seq = query.beforeSeq - 200 + index
                const isCall = [799, 800].includes(seq % 2_000)
                const isResult = [801, 802].includes(seq % 2_000)
                return makeClaudeMessage({
                    id: `r-${seq}`,
                    seq,
                    parentToolUseId: 'toolu_agent',
                    startsToolUseId: isCall ? `toolu_${seq}` : undefined,
                    resultOfToolUseId: isResult ? `toolu_${seq - 2}` : undefined
                })
            })))

            for (const results of [[8_801, 8_802], [], [6_801, 6_802], []]) {
                await fetchOlderMessages(api, id)
                expect(shownSeqs(id)).toEqual([...results, ...full])
            }
            expect(full).toHaveLength(800)
        })

        it('keeps a hundred results at most while their calls do not come', async () => {
            const id = sessionId('subagent-read-on-without-calls')
            const getMessages = vi.fn()
            const api = await openAt(id, getMessages, 10_001)
            setMessageViewMode(id, 'history')
            ingestIncomingMessages(id, makeRows(HISTORY_WINDOW_SIZE - 1, 10_002))
            getMessages.mockResolvedValueOnce(pageOf(makeRows(200, 9_801)))
            await fetchOlderMessages(api, id)
            const full = shownSeqs(id)
            getMessages.mockImplementation(async (_sessionId, query) => pageOf(Array.from({ length: 200 }, (_, index) => {
                const seq = query.beforeSeq - 200 + index
                const resultOfToolUseId = index < 15 ? `toolu_${seq}` : undefined
                return makeClaudeMessage({ id: `r-${seq}`, seq, parentToolUseId: 'toolu_agent', resultOfToolUseId })
            })))

            for (const results of [75, 100, 100]) {
                await fetchOlderMessages(api, id)
                expect(shownSeqs(id)).toHaveLength(results + 800)
                expect(shownSeqs(id).slice(results)).toEqual(full)
            }
        })

        describe('after the newest rows were cut off', () => {
            const openCut = async (id: string) => {
                const getMessages = vi.fn()
                const api = await openAt(id, getMessages, 2_001)
                setMessageViewMode(id, 'history')
                ingestIncomingMessages(id, makeRows(HISTORY_WINDOW_SIZE - 1, 2_002))
                getMessages.mockImplementation(async (_sessionId, query) => pageOf([
                    ...makeRows(1, query.beforeSeq - 200),
                    ...makeRows(199, query.beforeSeq - 199, 'toolu_agent')
                ]))
                await fetchOlderMessages(api, id)
                await fetchOlderMessages(api, id)
                expect(shownSeqs(id)).toEqual(makeRows(800, 1_601).map((message) => message.seq))
                expect(getMessageWindowState(id).requiresLatestReset).toBe(true)
                return api
            }

            it('leaves out live rows, which would leave a gap', async () => {
                const id = sessionId('subagent-cut-live')
                await openCut(id)

                ingestIncomingMessages(id, [...makeRows(1, 5_000, 'toolu_other'), ...makeRows(1, 5_001)])

                expect(shownSeqs(id)).toEqual(makeRows(HISTORY_WINDOW_SIZE, 1_601).map((message) => message.seq))
            })

            it('still trims subagent rows first when it loads older messages', async () => {
                const id = sessionId('subagent-cut-older')
                const api = await openCut(id)

                await fetchOlderMessages(api, id)

                expect(shownSeqs(id).at(-1)).toBe(2_397)
            })
        })

        it('keeps the pages it has when a later one fails', async () => {
            const id = sessionId('subagent-read-on-fails')
            const getMessages = vi.fn()
            const api = await openAt(id, getMessages)
            getMessages
                .mockResolvedValueOnce(pageOf(makeRows(3, 800, 'toolu_agent')))
                .mockRejectedValue(new Error('offline'))

            expect(await fetchOlderMessages(api, id)).toMatchObject({ kind: 'applied', hasMore: true })
            expect(shownSeqs(id)).toEqual([800, 801, 802, 900])

            expect(await fetchOlderMessages(api, id)).toMatchObject({ kind: 'failed' })
            expect(getMessages.mock.lastCall?.[1]).toMatchObject({ beforeSeq: 800 })
        })

        it('stops reading on when the window is reset meanwhile', async () => {
            const id = sessionId('subagent-read-on-invalidated')
            const getMessages = vi.fn()
            const api = await openAt(id, getMessages)
            getMessages.mockImplementation(async () => {
                clearMessageWindow(id)
                return pageOf(makeRows(3, 800, 'toolu_agent'))
            })

            expect(await fetchOlderMessages(api, id)).toEqual({ kind: 'stopped', reason: 'invalidated' })
            expect(getMessages).toHaveBeenCalledTimes(2)
        })

        it('stops reading on when the epoch changes, so that no page is skipped', async () => {
            const id = sessionId('subagent-read-on-epoch')
            const getMessages = vi.fn()
            const api = await openAt(id, getMessages)
            getMessages
                .mockResolvedValueOnce(pageOf(makeRows(3, 800, 'toolu_agent')))
                .mockResolvedValue(pageOf(makeRows(3, 700, 'toolu_agent'), 5))

            expect(await fetchOlderMessages(api, id)).toMatchObject({ kind: 'applied', hasMore: true })
            expect(shownSeqs(id)).toEqual([800, 801, 802, 900])

            expect(await fetchOlderMessages(api, id)).toEqual({ kind: 'stopped', reason: 'epoch-reset' })
            expect(getMessages.mock.calls[3]?.[1]).toMatchObject({ beforeSeq: 800 })
        })
    })

    it('keeps the Agent tool call whose sidechain rows survive the trim', async () => {
        const id = sessionId('subagent-parent')
        const claudeOutput = (msgId: string, seq: number, data: Record<string, unknown>) => ({
            id: msgId,
            seq,
            localId: null,
            content: { role: 'agent', content: { type: 'output', data } },
            createdAt: seq,
            invokedAt: seq
        } as DecryptedMessage)
        const parent = claudeOutput('agent-call', 1, {
            type: 'assistant',
            uuid: 'agent-call',
            message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_agent', name: 'Agent', input: { prompt: 'work' } }] }
        })
        const conversation = Array.from({ length: VISIBLE_WINDOW_SIZE }, (_, index) => (
            makeAgentMessage({ id: `answer-${index}`, seq: index + 2, at: index + 2 })
        ))
        const sidechain = Array.from({ length: 5 }, (_, index) => claudeOutput(`side-${index}`, VISIBLE_WINDOW_SIZE + index + 2, {
            type: 'assistant',
            uuid: `side-${index}`,
            isSidechain: true,
            parentToolUseId: 'toolu_agent',
            message: { role: 'assistant', content: [{ type: 'text', text: `step ${index}` }] }
        }))
        ingestIncomingMessages(id, [parent, ...conversation, ...sidechain])

        const state = getMessageWindowState(id)
        expect(state.messages[0]?.id).toBe('agent-call')
        expect(state.messages).toHaveLength(VISIBLE_WINDOW_SIZE + 1)

        // Paging older resumes at the window edge, not at the pinned parent.
        setMessageViewMode(id, 'history')
        const getMessages = vi.fn().mockResolvedValue(beforeResponse(
            [parent, ...conversation.slice(0, 5)],
            { nextBeforeAt: null, nextBeforeSeq: null }
        ))
        await fetchOlderMessages(createApi(getMessages), id)
        expect(getMessages.mock.calls[0]?.[1]).toMatchObject({ beforeSeq: 7 })
        expect(getMessageWindowState(id).messages).toHaveLength(VISIBLE_WINDOW_SIZE + 6)

        // Compacting back to the tail and trimming again keeps both invariants.
        setMessageViewMode(id, 'tail')
        ingestIncomingMessages(id, [claudeOutput('side-next', VISIBLE_WINDOW_SIZE + 7, {
            type: 'assistant',
            uuid: 'side-next',
            isSidechain: true,
            parentToolUseId: 'toolu_agent',
            message: { role: 'assistant', content: [{ type: 'text', text: 'next step' }] }
        })])
        const compacted = getMessageWindowState(id)
        expect(compacted.messages[0]?.id).toBe('agent-call')
        expect(compacted.messages[1]?.seq).toBe(8)
        expect(compacted.messages).toHaveLength(VISIBLE_WINDOW_SIZE + 1)

        await fetchOlderMessages(createApi(getMessages), id)
        expect(getMessages.mock.calls[1]?.[1]).toMatchObject({ beforeSeq: 8 })
    })
})

describe('reading forward from a context window', () => {
    it('reports more newer messages when the context stops short of the head', async () => {
        const id = sessionId('context-forward-flag')
        const target = makeAgentMessage({ id: 'target', seq: 40, at: 40_000 })
        const api = createApi(vi.fn(async () => latestResponse([])))
        api.getMessageContext = vi.fn(async () => contextResponse([target], {
            epoch: 7,
            hasMore: false,
            nextBeforeAt: 40_000,
            nextBeforeSeq: 40,
            snapshotHeadAt: 100_000,
            snapshotHeadSeq: 100,
            targetMessageId: 'target'
        }))

        await expect(loadMessageContext(api, id, 'target')).resolves.toBe(true)

        // The head is recorded for tail sync, but the window itself ends at 40.
        expect(getMessageWindowState(id).hasMoreNewer).toBe(true)
    })

    it('does not offer forward loading when the context already reaches the head', async () => {
        const id = sessionId('context-forward-at-head')
        const target = makeAgentMessage({ id: 'target', seq: 100, at: 100_000 })
        const api = createApi(vi.fn(async () => latestResponse([])))
        api.getMessageContext = vi.fn(async () => contextResponse([target], {
            epoch: 7,
            hasMore: false,
            nextBeforeAt: 100_000,
            nextBeforeSeq: 100,
            snapshotHeadAt: 100_000,
            snapshotHeadSeq: 100,
            targetMessageId: 'target'
        }))

        await expect(loadMessageContext(api, id, 'target')).resolves.toBe(true)
        expect(getMessageWindowState(id).hasMoreNewer).toBe(false)
    })

    it('loads a bounded newer page and keeps going until the head is reached', async () => {
        const id = sessionId('context-forward-paging')
        const target = makeAgentMessage({ id: 'target', seq: 40, at: 40_000 })
        const getMessages = vi.fn()
        const api = createApi(getMessages)
        api.getMessageContext = vi.fn(async () => contextResponse([target], {
            epoch: 7,
            hasMore: false,
            nextBeforeAt: 40_000,
            nextBeforeSeq: 40,
            snapshotHeadAt: 100_000,
            snapshotHeadSeq: 100,
            targetMessageId: 'target'
        }))
        await expect(loadMessageContext(api, id, 'target')).resolves.toBe(true)

        // First forward page stops mid-gap: still short of seq 100.
        getMessages.mockResolvedValueOnce(afterResponse([
            makeAgentMessage({ id: 'mid', seq: 60, at: 60_000 })
        ], {
            epoch: 7,
            hasMore: true,
            nextAfterAt: 60_000,
            nextAfterSeq: 60,
            snapshotHeadAt: 100_000,
            snapshotHeadSeq: 100
        }))
        const first = await fetchNewerMessages(api, id)

        expect(getMessages.mock.calls[0]?.[1]).toMatchObject({ afterAt: 40_000, afterSeq: 40 })
        expect(first.kind).toBe('loaded')
        expect(getMessageWindowState(id).messages.map((m) => m.id)).toEqual(['target', 'mid'])
        expect(getMessageWindowState(id).hasMoreNewer).toBe(true)

        // Second page reaches the head: forward loading is done.
        getMessages.mockResolvedValueOnce(afterResponse([
            makeAgentMessage({ id: 'head', seq: 100, at: 100_000 })
        ], {
            epoch: 7,
            hasMore: false,
            nextAfterAt: 100_000,
            nextAfterSeq: 100,
            snapshotHeadAt: 100_000,
            snapshotHeadSeq: 100
        }))
        const second = await fetchNewerMessages(api, id)

        expect(getMessages.mock.calls[1]?.[1]).toMatchObject({ afterAt: 60_000, afterSeq: 60 })
        expect(second.kind).toBe('caught-up')
        expect(getMessageWindowState(id).hasMoreNewer).toBe(false)
        expect(getMessageWindowState(id).messages.map((m) => m.id)).toEqual(['target', 'mid', 'head'])
    })

    it('keeps paging forward when rows were only stored late', async () => {
        const id = sessionId('context-forward-late-rows')
        const getMessages = vi.fn().mockResolvedValueOnce(afterResponse([
            makeAgentMessage({ id: 'mid', seq: 60, at: 60_000 })
        ], {
            epoch: 9,
            rewriteEpoch: 7,
            hasMore: true,
            nextAfterAt: 60_000,
            nextAfterSeq: 60,
            snapshotHeadAt: 100_000,
            snapshotHeadSeq: 100
        }))
        const api = createApi(getMessages, async () => contextResponse([
            makeAgentMessage({ id: 'target', seq: 40, at: 40_000 })
        ], {
            epoch: 7,
            hasMore: false,
            nextBeforeAt: 40_000,
            nextBeforeSeq: 40,
            snapshotHeadAt: 100_000,
            snapshotHeadSeq: 100,
            targetMessageId: 'target'
        }))
        await loadMessageContext(api, id, 'target')

        expect(await fetchNewerMessages(api, id)).toEqual({ kind: 'loaded', added: 1 })
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['target', 'mid'])
    })

    it('ignores a concurrently streamed head row when advancing the cursor', async () => {
        const id = sessionId('context-forward-sse-race')
        const target = makeAgentMessage({ id: 'target', seq: 40, at: 40_000 })
        const getMessages = vi.fn()
        const api = createApi(getMessages)
        api.getMessageContext = vi.fn(async () => contextResponse([target], {
            epoch: 7,
            hasMore: false,
            nextBeforeAt: 40_000,
            nextBeforeSeq: 40,
            snapshotHeadAt: 100_000,
            snapshotHeadSeq: 100,
            targetMessageId: 'target'
        }))
        await expect(loadMessageContext(api, id, 'target')).resolves.toBe(true)

        // A live row lands at the head while the reader is still mid-history.
        ingestIncomingMessages(id, [
            makeAgentMessage({ id: 'live', seq: 1_001, at: 1_001_000 })
        ])

        getMessages.mockResolvedValueOnce(afterResponse([
            makeAgentMessage({ id: 'mid', seq: 60, at: 60_000 })
        ], {
            epoch: 7,
            hasMore: true,
            nextAfterAt: 60_000,
            nextAfterSeq: 60,
            snapshotHeadAt: 100_000,
            snapshotHeadSeq: 100
        }))
        const outcome = await fetchNewerMessages(api, id)

        // The cursor follows the page boundary, not the streamed row, so the
        // gap between 60 and the head is still reachable.
        expect(outcome.kind).toBe('loaded')
        expect(getMessageWindowState(id).hasMoreNewer).toBe(true)
        getMessages.mockResolvedValueOnce(afterResponse([], {
            epoch: 7,
            hasMore: true,
            nextAfterAt: 80_000,
            nextAfterSeq: 80,
            snapshotHeadAt: 100_000,
            snapshotHeadSeq: 100
        }))
        await fetchNewerMessages(api, id)
        expect(getMessages.mock.calls[1]?.[1]).toMatchObject({ afterAt: 60_000, afterSeq: 60 })
    })

    it('keeps forward loading available when the context carries a queued prompt', async () => {
        const id = sessionId('context-forward-queued')
        const target = makeAgentMessage({ id: 'target', seq: 40, at: 40_000 })
        // The hub appends pending prompts to context responses out-of-band;
        // they carry a real seq at the session head and must not be mistaken
        // for the bounded window's own pagination boundary.
        const queued = makeUserMessage({
            id: 'queued-server',
            localId: 'queued-server',
            seq: 1_001,
            createdAt: 1_001_000,
            invokedAt: null,
            status: 'queued'
        })
        const api = createApi(vi.fn(async () => latestResponse([])))
        api.getMessageContext = vi.fn(async () => contextResponse([target, queued], {
            epoch: 7,
            hasMore: false,
            nextBeforeAt: 40_000,
            nextBeforeSeq: 40,
            snapshotHeadAt: 100_000,
            snapshotHeadSeq: 100,
            targetMessageId: 'target'
        }))

        await expect(loadMessageContext(api, id, 'target')).resolves.toBe(true)

        // Without excluding the queued row the cursor would jump to 1001 and
        // report caught-up, stranding messages 41-100.
        expect(getMessageWindowState(id).hasMoreNewer).toBe(true)
    })

    it('clamps the forward cursor when older loading evicts newer rows', async () => {
        const id = sessionId('context-forward-evicted')
        const target = makeAgentMessage({ id: 'target', seq: 1_000, at: 1_000_000 })
        const getMessages = vi.fn()
        const api = createApi(getMessages)
        api.getMessageContext = vi.fn(async () => contextResponse([
            target,
            makeAgentMessage({ id: 'ctx-newest', seq: 1_020, at: 1_020_000 })
        ], {
            epoch: 7,
            hasMore: true,
            nextBeforeAt: 1_000_000,
            nextBeforeSeq: 1_000,
            snapshotHeadAt: 2_000_000,
            snapshotHeadSeq: 2_000,
            targetMessageId: 'target'
        }))
        await expect(loadMessageContext(api, id, 'target')).resolves.toBe(true)
        expect(getMessageWindowState(id).hasMoreNewer).toBe(true)

        // An older page large enough to push the context rows out of the window.
        const older = Array.from({ length: OLDER_LOAD_WINDOW_SIZE }, (_, index) => (
            makeAgentMessage({
                id: `older-${index}`,
                seq: index + 1,
                at: (index + 1) * 1_000
            })
        ))
        getMessages.mockResolvedValueOnce(beforeResponse(older, {
            epoch: 7,
            hasMore: true,
            nextBeforeAt: 1_000,
            nextBeforeSeq: 1
        }))
        await fetchOlderMessages(api, id)

        const state = getMessageWindowState(id)
        expect(state.messages.some((message) => message.id === 'ctx-newest')).toBe(false)
        expect(state.hasMoreNewer).toBe(true)

        // Forward loading must resume from what is retained, not from 1020.
        getMessages.mockResolvedValueOnce(afterResponse([], {
            epoch: 7,
            hasMore: true,
            nextAfterAt: 1_500_000,
            nextAfterSeq: 1_500,
            snapshotHeadAt: 2_000_000,
            snapshotHeadSeq: 2_000
        }))
        await fetchNewerMessages(api, id)
        const forwardCall = getMessages.mock.calls.at(-1)?.[1] as { afterSeq?: number }
        expect(forwardCall?.afterSeq).toBeLessThan(1_020)
    })

    it('keeps the session head when live updates trim the history window', async () => {
        const id = sessionId('context-forward-sse-trim')
        const target = makeAgentMessage({ id: 'target', seq: 800, at: 800_000 })
        const getMessages = vi.fn()
        const api = createApi(getMessages)
        api.getMessageContext = vi.fn(async () => contextResponse([target], {
            epoch: 7,
            hasMore: true,
            nextBeforeAt: 800_000,
            nextBeforeSeq: 800,
            snapshotHeadAt: 2_000_000,
            snapshotHeadSeq: 2_000,
            targetMessageId: 'target'
        }))
        await expect(loadMessageContext(api, id, 'target')).resolves.toBe(true)

        // Enough live rows to overflow the window and force a prepend trim,
        // which used to replace the session head with the retained boundary.
        ingestIncomingMessages(id, Array.from({ length: 620 }, (_, index) => (
            makeAgentMessage({
                id: `live-${index}`,
                seq: 900 + index,
                at: (900 + index) * 1_000
            })
        )))

        // The real head is 2000, so a page that reports more remaining must
        // not be treated as caught up.
        // The trim leaves a retained boundary near seq 1498. A forward page
        // landing past that but short of the real head at 2000 is exactly
        // where a clobbered head would wrongly report caught-up.
        getMessages.mockResolvedValueOnce(afterResponse([], {
            epoch: 7,
            hasMore: true,
            nextAfterAt: 1_600_000,
            nextAfterSeq: 1_600,
            snapshotHeadAt: 2_000_000,
            snapshotHeadSeq: 2_000
        }))
        const outcome = await fetchNewerMessages(api, id)

        expect(outcome.kind).toBe('loaded')
        expect(getMessageWindowState(id).hasMoreNewer).toBe(true)
    })

    it('follows the head the response reports when the session grew', async () => {
        const id = sessionId('context-forward-grown-head')
        const target = makeAgentMessage({ id: 'target', seq: 1_800, at: 1_800_000 })
        const getMessages = vi.fn()
        const api = createApi(getMessages)
        api.getMessageContext = vi.fn(async () => contextResponse([target], {
            epoch: 7,
            hasMore: true,
            nextBeforeAt: 1_800_000,
            nextBeforeSeq: 1_800,
            snapshotHeadAt: 2_000_000,
            snapshotHeadSeq: 2_000,
            targetMessageId: 'target'
        }))
        await expect(loadMessageContext(api, id, 'target')).resolves.toBe(true)

        // The session grew past the head recorded at context load, and the
        // page says so. Reaching the old head must not end forward reading.
        getMessages.mockResolvedValueOnce(afterResponse([], {
            epoch: 7,
            hasMore: true,
            nextAfterAt: 2_000_000,
            nextAfterSeq: 2_000,
            snapshotHeadAt: 2_001_000,
            snapshotHeadSeq: 2_001
        }))
        const outcome = await fetchNewerMessages(api, id)

        expect(outcome.kind).toBe('loaded')
        expect(getMessageWindowState(id).hasMoreNewer).toBe(true)
    })

    it('keeps the anchored row when a forward page would trim it away', async () => {
        const id = sessionId('context-forward-anchor-kept')
        const target = makeAgentMessage({ id: 'target', seq: 1, at: 1_000 })
        const getMessages = vi.fn()
        const api = createApi(getMessages)
        api.getMessageContext = vi.fn(async () => contextResponse([
            target,
            ...Array.from({ length: 599 }, (_, index) => makeAgentMessage({
                id: `ctx-${index}`,
                seq: index + 2,
                at: (index + 2) * 1_000
            }))
        ], {
            epoch: 7,
            hasMore: true,
            nextBeforeAt: 1_000,
            nextBeforeSeq: 1,
            snapshotHeadAt: 9_000_000,
            snapshotHeadSeq: 9_000,
            targetMessageId: 'target'
        }))
        await expect(loadMessageContext(api, id, 'target')).resolves.toBe(true)

        // A full page arrives while the reader sits on the oldest row.
        getMessages.mockResolvedValueOnce(afterResponse(
            Array.from({ length: 200 }, (_, index) => makeAgentMessage({
                id: `fwd-${index}`,
                seq: 1_000 + index,
                at: (1_000 + index) * 1_000
            })),
            {
                epoch: 7,
                hasMore: true,
                nextAfterAt: 1_199_000,
                nextAfterSeq: 1_199,
                snapshotHeadAt: 9_000_000,
                snapshotHeadSeq: 9_000
            }
        ))
        await fetchNewerMessages(api, id, { resolvePreserveMessageId: () => 'target' })

        // Without the guard the oldest rows are trimmed and the reader is
        // dropped somewhere else entirely.
        expect(getMessageWindowState(id).messages.some((m) => m.id === 'target')).toBe(true)
    })

    it('protects the row the reader moved to, not the one they started from', async () => {
        const id = sessionId('context-forward-anchor-moves')
        const target = makeAgentMessage({ id: 'target', seq: 1, at: 1_000 })
        const getMessages = vi.fn()
        const api = createApi(getMessages)
        api.getMessageContext = vi.fn(async () => contextResponse([
            target,
            ...Array.from({ length: 599 }, (_, i) => makeAgentMessage({
                id: `ctx-${i}`, seq: i + 2, at: (i + 2) * 1_000
            }))
        ], {
            epoch: 7,
            hasMore: true,
            nextBeforeAt: 1_000,
            nextBeforeSeq: 1,
            snapshotHeadAt: 9_000_000,
            snapshotHeadSeq: 9_000,
            targetMessageId: 'target'
        }))
        await expect(loadMessageContext(api, id, 'target')).resolves.toBe(true)

        // The reader starts at the bottom, then scrolls back to the oldest row
        // while the page is still in flight.
        let anchored = 'ctx-598'
        getMessages.mockImplementationOnce(async () => {
            anchored = 'target'
            return afterResponse(
                Array.from({ length: 200 }, (_, i) => makeAgentMessage({
                    id: `fwd-${i}`, seq: 1_000 + i, at: (1_000 + i) * 1_000
                })),
                {
                    epoch: 7,
                    hasMore: true,
                    nextAfterAt: 1_199_000,
                    nextAfterSeq: 1_199,
                    snapshotHeadAt: 9_000_000,
                    snapshotHeadSeq: 9_000
                }
            )
        })
        await fetchNewerMessages(api, id, { resolvePreserveMessageId: () => anchored })

        // A value captured at request time would have protected 'ctx-598' and
        // trimmed 'target' out from under the reader.
        expect(getMessageWindowState(id).messages.some((m) => m.id === 'target')).toBe(true)
    })

    it('drops the forward cursor when the window returns to the tail', async () => {
        const id = sessionId('context-forward-tail-return')
        const target = makeAgentMessage({ id: 'target', seq: 40, at: 40_000 })
        const api = createApi(vi.fn(async () => latestResponse([])))
        api.getMessageContext = vi.fn(async () => contextResponse([target], {
            epoch: 7,
            hasMore: true,
            nextBeforeAt: 40_000,
            nextBeforeSeq: 40,
            snapshotHeadAt: 100_000,
            snapshotHeadSeq: 100,
            targetMessageId: 'target'
        }))
        await expect(loadMessageContext(api, id, 'target')).resolves.toBe(true)
        expect(getMessageWindowState(id).hasMoreNewer).toBe(true)

        setMessageViewMode(id, 'tail')

        // Otherwise a later hit already inside the latest window would page
        // from the stale historical cursor and splice in disconnected rows.
        expect(getMessageWindowState(id).hasMoreNewer).toBe(false)
        expect(await fetchNewerMessages(api, id))
            .toEqual({ kind: 'stopped', reason: 'exhausted' })
    })

    it('seeds the forward cursor when older paging trims a search-locked window', async () => {
        const id = sessionId('context-forward-already-loaded')
        // A hit already inside the rendered window: loadMessageContext is
        // skipped, so there is no cursor, but the search lock is held.
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: Array.from({ length: 700 }, (_, i) => makeAgentMessage({
                id: `row-${i}`, seq: i + 100, at: (i + 100) * 1_000
            })),
            hasMore: true,
            oldestPositionAt: 100_000,
            oldestPositionSeq: 100,
            newestPositionAt: 799_000,
            newestPositionSeq: 799,
            epoch: 7,
            requiresLatestReset: false
        }))
        setMessageViewMode(id, 'history')
        setMessageWindowTargetLock(id, true)
        expect(getMessageWindowState(id).hasMoreNewer).toBe(false)

        // Older paging prepends enough rows to push the newer end out.
        const getMessages = vi.fn().mockResolvedValueOnce(beforeResponse(
            Array.from({ length: 400 }, (_, i) => makeAgentMessage({
                id: `older-${i}`, seq: i + 1, at: (i + 1) * 100
            })),
            { epoch: 7, hasMore: true, nextBeforeAt: 100, nextBeforeSeq: 1 }
        ))
        await fetchOlderMessages(createApi(getMessages), id)

        // The trimmed-away newer rows must stay reachable by reading forward.
        expect(getMessageWindowState(id).hasMoreNewer).toBe(true)
        setMessageWindowTargetLock(id, false)
    })

    it('refuses to page forward when there is nothing ahead', async () => {
        const id = sessionId('context-forward-exhausted')
        const getMessages = vi.fn()
        const api = createApi(getMessages)

        const outcome = await fetchNewerMessages(api, id)

        expect(outcome).toEqual({ kind: 'stopped', reason: 'exhausted' })
        expect(getMessages).not.toHaveBeenCalled()
    })

    it('restores the forward cursor from a persisted context window', () => {
        const id = sessionId('context-forward-persist')
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: [makeAgentMessage({ id: 'target', seq: 40, at: 40_000 })],
            hasMore: false,
            oldestPositionAt: 40_000,
            oldestPositionSeq: 40,
            newestPositionAt: 100_000,
            newestPositionSeq: 100,
            contextNewestAt: 40_000,
            contextNewestSeq: 40,
            epoch: 7,
            requiresLatestReset: true
        }))

        // Reading forward survives the reload instead of dead-ending again.
        expect(getMessageWindowState(id).hasMoreNewer).toBe(true)
    })

    it('does not resume forward loading for a legacy window with no context cursor', () => {
        const id = sessionId('context-forward-legacy')
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: [makeAgentMessage({ id: 'cached', seq: 40, at: 40_000 })],
            hasMore: false,
            oldestPositionAt: 40_000,
            oldestPositionSeq: 40,
            newestPositionAt: 100_000,
            newestPositionSeq: 100,
            epoch: 7,
            requiresLatestReset: true
        }))

        expect(getMessageWindowState(id).hasMoreNewer).toBe(false)
    })
})

describe('search-target message context', () => {
    it('lets an initial tail sync register before requesting search context', async () => {
        const id = sessionId('search-context-initial-tail-race')
        const latest = makeAgentMessage({ id: 'latest', seq: 100, at: 100_000 })
        const target = makeAgentMessage({ id: 'target', seq: 40, at: 40_000 })
        const tailResponse = deferred<MessagesResponse>()
        const getMessages = vi.fn(async () => await tailResponse.promise)
        const getMessageContext = vi.fn(async () => contextResponse([target], {
            epoch: 7,
            hasMore: false,
            nextBeforeAt: 40_000,
            nextBeforeSeq: 40,
            snapshotHeadAt: 100_000,
            snapshotHeadSeq: 100,
            targetMessageId: 'target'
        }))
        const api = createApi(getMessages)
        api.getMessageContext = getMessageContext

        const loading = loadMessageContext(api, id, 'target')
        const syncing = syncTailMessages(api, id)
        await Promise.resolve()
        expect(getMessageContext).not.toHaveBeenCalled()

        tailResponse.resolve(latestResponse([latest], { epoch: 7 }))
        await syncing
        await expect(loading).resolves.toBe(true)
        expect(getMessageContext).toHaveBeenCalledWith(id, 'target')
    })

    it('waits for an active tail reconciliation before loading the searched context', async () => {
        const id = sessionId('search-context-tail-race')
        const latest = makeAgentMessage({ id: 'latest', seq: 100, at: 100_000 })
        const target = makeAgentMessage({ id: 'target', seq: 40, at: 40_000 })
        const tailResponse = deferred<MessagesResponse>()
        const getMessages = vi.fn(async () => await tailResponse.promise)
        const getMessageContext = vi.fn(async () => contextResponse([target], {
            epoch: 7,
            hasMore: false,
            nextBeforeAt: 40_000,
            nextBeforeSeq: 40,
            snapshotHeadAt: 100_000,
            snapshotHeadSeq: 100,
            targetMessageId: 'target'
        }))
        const api = createApi(getMessages)
        api.getMessageContext = getMessageContext

        const syncing = syncTailMessages(api, id)
        await vi.waitFor(() => expect(getMessageWindowState(id).isSyncingTail).toBe(true))
        const loading = loadMessageContext(api, id, 'target')
        await Promise.resolve()
        expect(getMessageContext).not.toHaveBeenCalled()

        tailResponse.resolve(latestResponse([latest], { epoch: 7 }))
        await syncing
        await expect(loading).resolves.toBe(true)
        expect(getMessageContext).toHaveBeenCalledWith(id, 'target')
    })

    it('loads a bounded context, enters history mode, and preserves the latest reset boundary', async () => {
        const id = sessionId('search-context')
        const latest = makeAgentMessage({ id: 'latest', seq: 100, at: 100_000 })
        const target = makeAgentMessage({ id: 'target', seq: 40, at: 40_000 })
        const before = makeAgentMessage({ id: 'before', seq: 39, at: 39_000 })
        const after = makeAgentMessage({ id: 'after', seq: 41, at: 41_000 })
        const getMessages = vi.fn(async () => latestResponse([latest], { epoch: 7 }))
        const getMessageContext = vi.fn(async () => contextResponse([before, target, after], {
            epoch: 7,
            hasMore: true,
            nextBeforeAt: 39_000,
            nextBeforeSeq: 39,
            snapshotHeadAt: 100_000,
            snapshotHeadSeq: 100,
            targetMessageId: 'target'
        }))
        const api = createApi(getMessages)
        api.getMessageContext = getMessageContext

        await syncTailMessages(api, id)
        const historyVersion = getMessageWindowState(id).historyVersion

        await expect(loadMessageContext(api, id, 'target')).resolves.toBe(true)

        expect(getMessageContext).toHaveBeenCalledWith(id, 'target')
        expect(getMessageWindowState(id)).toMatchObject({
            messages: [before, target, after],
            hasMore: true,
            viewMode: 'history',
            isLoadingMore: false,
            historyVersion: historyVersion + 1
        })

        setMessageViewMode(id, 'tail')
        expect(getMessageWindowState(id)).toMatchObject({
            viewMode: 'tail',
            epoch: null
        })
    })

    it('preserves acknowledgement and SSE updates received during a context request', async () => {
        const id = sessionId('search-context-concurrent-updates')
        const queued = makeUserMessage({
            id: 'queued',
            seq: 1,
            localId: 'queued-local',
            createdAt: 1_000,
            invokedAt: null,
            status: 'queued'
        })
        const target = makeAgentMessage({ id: 'target', seq: 40, at: 40_000 })
        const concurrent = makeAgentMessage({ id: 'concurrent', seq: 41, at: 41_000 })
        ingestIncomingMessages(id, [queued])

        const response = deferred<MessageContextResponse>()
        const getMessageContext = vi.fn(async () => await response.promise)
        const api = createApi(vi.fn(async () => latestResponse([])))
        api.getMessageContext = getMessageContext

        const loading = loadMessageContext(api, id, target.id)
        await vi.waitFor(() => expect(getMessageContext).toHaveBeenCalledWith(id, target.id))

        markMessagesConsumed(id, ['queued-local'], 5_000)
        ingestIncomingMessages(id, [concurrent])

        response.resolve(contextResponse([target], {
            epoch: 7,
            hasMore: false,
            nextBeforeAt: 40_000,
            nextBeforeSeq: 40,
            snapshotHeadAt: 41_000,
            snapshotHeadSeq: 41,
            targetMessageId: target.id
        }))

        await expect(loading).resolves.toBe(true)

        expect(getMessageWindowState(id).messages).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: queued.id, status: 'sent', invokedAt: 5_000 }),
            expect.objectContaining({ id: concurrent.id }),
            expect.objectContaining({ id: target.id })
        ]))
    })

    it('accepts a resolved context target when the request uses a tool-call alias', async () => {
        const id = sessionId('search-context-tool-alias')
        const target = makeAgentMessage({ id: 'raw-target', seq: 40, at: 40_000 })
        const getMessageContext = vi.fn(async () => contextResponse([target], {
            epoch: 7,
            hasMore: false,
            nextBeforeAt: 40_000,
            nextBeforeSeq: 40,
            snapshotHeadAt: 40_000,
            snapshotHeadSeq: 40,
            targetMessageId: target.id
        }))
        const api = createApi(vi.fn(async () => latestResponse([])))
        api.getMessageContext = getMessageContext

        await expect(loadMessageContext(api, id, 'tool-call:call-1')).resolves.toBe(true)
        expect(getMessageContext).toHaveBeenCalledWith(id, 'tool-call:call-1')
        expect(getMessageWindowState(id).messages).toContainEqual(expect.objectContaining({ id: target.id }))
    })

    it('does not persist a stale latest-reset boundary for historical contexts', async () => {
        const id = sessionId('search-context-persistence')
        const target = makeAgentMessage({ id: 'target', seq: 40, at: 40_000 })
        const getMessageContext = vi.fn(async () => contextResponse([target], {
            epoch: 7,
            hasMore: true,
            nextBeforeAt: 39_000,
            nextBeforeSeq: 39,
            snapshotHeadAt: 100_000,
            snapshotHeadSeq: 100,
            targetMessageId: target.id
        }))
        const api = createApi(vi.fn(async () => latestResponse([])))
        api.getMessageContext = getMessageContext

        await expect(loadMessageContext(api, id, target.id)).resolves.toBe(true)
        await new Promise((resolve) => setTimeout(resolve, 250))

        const raw = sessionStorage.getItem(`hapi:message-window:v2:${id}`)
        expect(raw).toBeNull()

        const reloadedId = sessionId('search-context-persistence-reloaded')
        expect(getMessageWindowState(reloadedId).messages).toEqual([])
        expect(getMessageWindowState(reloadedId).requiresLatestReset).toBe(false)
    })

    it('forces a latest reset for legacy cached windows without the persisted flag', () => {
        const id = sessionId('legacy-history-cache')
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: [makeAgentMessage({ id: 'legacy', seq: 40, at: 40_000 })],
            hasMore: true,
            oldestPositionAt: 40_000,
            oldestPositionSeq: 40,
        }))

        expect(getMessageWindowState(id).requiresLatestReset).toBe(true)
    })

    it('does not replace the current window when the target disappeared', async () => {
        const id = sessionId('search-context-missing')
        const latest = makeAgentMessage({ id: 'latest', seq: 1, at: 1_000 })
        const getMessages = vi.fn(async () => latestResponse([latest], { epoch: 1 }))
        const getMessageContext = vi.fn(async () => contextResponse([latest], {
            epoch: 1,
            hasMore: false,
            nextBeforeAt: 1_000,
            nextBeforeSeq: 1,
            snapshotHeadAt: 1_000,
            snapshotHeadSeq: 1,
            targetMessageId: 'missing'
        }))
        const api = createApi(getMessages)
        api.getMessageContext = getMessageContext

        await syncTailMessages(api, id)
        await expect(loadMessageContext(api, id, 'missing')).resolves.toBe(false)

        expect(getMessageWindowState(id)).toMatchObject({
            messages: [latest],
            isLoadingMore: false,
            viewMode: 'tail'
        })
    })
})

describe('optimistic and queued-message operations', () => {
    it('replaces an optimistic row by localId and updates status in the canonical collection', () => {
        const id = sessionId('optimistic-replace')
        appendOptimisticMessage(id, makeUserMessage({
            id: 'local-1',
            localId: 'local-1',
            invokedAt: null,
            status: 'sending'
        }))
        ingestIncomingMessages(id, [makeUserMessage({
            id: 'server-1',
            seq: 1,
            localId: 'local-1',
            invokedAt: null
        })])
        updateMessageStatus(id, 'local-1', 'sent')

        expect(getMessageWindowState(id).messages).toHaveLength(1)
        expect(getMessageWindowState(id).messages[0]).toMatchObject({
            id: 'server-1',
            status: 'sent'
        })
    })

    it('marks queued rows consumed and reorders them by invoked position', () => {
        const id = sessionId('consumed')
        ingestIncomingMessages(id, [
            makeUserMessage({
                id: 'queued',
                seq: 1,
                localId: 'local-1',
                createdAt: 1_000,
                invokedAt: null,
                status: 'queued'
            }),
            makeAgentMessage({ id: 'agent', seq: 2, at: 2_000 })
        ])

        const beforeConsumed = getMessageWindowState(id).tailRevision
        markMessagesConsumed(id, ['local-1'], 3_000)

        expect(getMessageWindowState(id).messages.at(-1)).toMatchObject({
            id: 'queued',
            status: 'sent',
            invokedAt: 3_000
        })
        expect(getMessageWindowState(id).tailRevision).toBe(beforeConsumed + 1)
    })

    it('reconciles queued candidates without a secondary pending collection', () => {
        const id = sessionId('queued-reconcile')
        ingestIncomingMessages(id, [
            makeUserMessage({ id: 'stale', seq: 1, localId: 'local-stale', invokedAt: null }),
            makeUserMessage({ id: 'queued', seq: 2, localId: 'local-queued', invokedAt: null }),
            makeUserMessage({
                id: 'local-optimistic',
                localId: 'local-optimistic',
                invokedAt: null,
                status: 'sending'
            })
        ])
        updateMessageStatus(id, 'local-optimistic', 'queued')

        expect(new Set(getQueuedReconcileCandidateLocalIds(id))).toEqual(new Set([
            'local-stale',
            'local-queued',
            'local-optimistic'
        ]))
        reconcileQueuedLocalIds(
            id,
            ['local-stale', 'local-queued', 'local-optimistic'],
            ['local-queued']
        )

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['queued'])
    })

    it('removes a queued or optimistic row by localId idempotently', () => {
        const id = sessionId('remove')
        appendOptimisticMessage(id, makeUserMessage({
            id: 'local-1',
            localId: 'local-1',
            invokedAt: null,
            status: 'queued'
        }))

        removeOptimisticMessage(id, 'local-1')
        removeOptimisticMessage(id, 'local-1')

        expect(getMessageWindowState(id).messages).toEqual([])
    })
})

describe('V2 persistence boundary', () => {
    it('ignores the V1 pending-buffer state entirely', () => {
        const id = sessionId('ignore-v1')
        sessionStorage.setItem(`hapi:message-window:v1:${id}`, JSON.stringify({
            messages: [makeAgentMessage({ id: 'legacy', seq: 1, at: 1 })],
            pending: []
        }))

        expect(getMessageWindowState(id).messages).toEqual([])
    })

    it('hydrates V2 sending rows as queued reconciliation candidates', () => {
        const id = sessionId('hydrate-sending')
        sessionStorage.setItem(`hapi:message-window:v2:${id}`, JSON.stringify({
            messages: [makeUserMessage({
                id: 'local-1',
                localId: 'local-1',
                invokedAt: null,
                status: 'sending'
            })],
            hasMore: false,
            oldestPositionAt: null,
            oldestPositionSeq: null,
            newestPositionAt: null,
            newestPositionSeq: null,
            epoch: null
        }))

        expect(getMessageWindowState(id).messages[0]?.status).toBe('queued')
        expect(getQueuedReconcileCandidateLocalIds(id)).toEqual(['local-1'])
    })
})


describe('reasoning snapshot compaction', () => {
    it('keeps only the newest snapshot of each stream', () => {
        const id = sessionId('reasoning-compaction')
        const snapshots = Array.from({ length: 5 }, (_, index) =>
            makeReasoningMessage(`snap-${index}`, 'stream-1', index + 1, index + 1)
        )
        const others = [
            makeUserMessage({ id: 'user-1', seq: 10, invokedAt: 10, createdAt: 10 }),
            makeUserMessage({ id: 'user-2', seq: 11, invokedAt: 11, createdAt: 11 })
        ]
        ingestIncomingMessages(id, [...snapshots, ...others])

        expect(getMessageWindowState(id).messages.map((message) => message.id))
            .toEqual(['snap-4', 'user-1', 'user-2'])
    })

    it('keeps the newest snapshot of every stream independently', () => {
        const id = sessionId('reasoning-multi-stream')
        ingestIncomingMessages(id, [
            makeReasoningMessage('a-1', 'stream-a', 1, 1),
            makeReasoningMessage('a-2', 'stream-a', 2, 2),
            makeReasoningMessage('b-1', 'stream-b', 3, 3),
            makeReasoningMessage('b-2', 'stream-b', 4, 4)
        ])

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['a-2', 'b-2'])
    })

    it('leaves messages without a reasoning stream untouched', () => {
        const id = sessionId('reasoning-unrelated')
        const messages = [
            makeUserMessage({ id: 'user-1', seq: 1, invokedAt: 1, createdAt: 1 }),
            makeAgentRunMessage('run-1', 2, 2),
            makeAgentRunMessage('run-2', 3, 3)
        ]
        ingestIncomingMessages(id, messages)

        expect(getMessageWindowState(id).messages).toHaveLength(3)
    })

    it('spends the window budget on conversation rather than duplicate snapshots', () => {
        const id = sessionId('reasoning-window-budget')
        // A session already carrying a flood of stored snapshots: without
        // compaction they consume the whole window and the conversation that
        // surrounds them falls out of it.
        const flood = Array.from({ length: VISIBLE_WINDOW_SIZE }, (_, index) =>
            makeReasoningMessage(`flood-${index}`, 'stream-1', index + 1, index + 1)
        )
        const conversation = Array.from({ length: 50 }, (_, index) =>
            makeUserMessage({
                id: `talk-${index}`,
                seq: VISIBLE_WINDOW_SIZE + index + 1,
                invokedAt: VISIBLE_WINDOW_SIZE + index + 1,
                createdAt: VISIBLE_WINDOW_SIZE + index + 1
            })
        )
        ingestIncomingMessages(id, [...flood, ...conversation])

        const kept = getMessageWindowState(id).messages
        for (const message of conversation) {
            expect(kept.some((candidate) => candidate.id === message.id)).toBe(true)
        }
        expect(kept.filter((message) => message.id.startsWith('flood-'))).toHaveLength(1)
    })

    // The seq bounds are a view over what the window currently holds; the
    // cursor that drives older-page requests is the server's own
    // `nextBefore*`, which compaction never touches. Pinning the bounds keeps
    // that distinction honest if the two are ever conflated.
    it('derives its seq bounds from the surviving rows', () => {
        const id = sessionId('reasoning-bounds')
        ingestIncomingMessages(id, [
            makeReasoningMessage('snap-1', 'stream-1', 1, 1),
            makeReasoningMessage('snap-2', 'stream-1', 2, 2),
            makeUserMessage({ id: 'user-1', seq: 3, invokedAt: 3, createdAt: 3 })
        ])

        const state = getMessageWindowState(id)
        expect(state.oldestSeq).toBe(2)
        expect(state.newestSeq).toBe(3)
    })
})

describe('gap recovery', () => {
    function toolCallRow(id: string, seq: number, at: number, status: 'in_progress' | 'completed'): DecryptedMessage {
        return {
            id,
            seq,
            localId: null,
            content: {
                role: 'agent',
                content: { type: 'codex', data: { type: 'tool-call', callId: 'call-1', name: 'Bash', input: { command: 'ls' }, status } }
            },
            createdAt: at,
            invokedAt: at
        } as DecryptedMessage
    }

    function mergedContentOf(state: ReturnType<typeof getMessageWindowState>): unknown {
        return state.messages.find(message => message.id === 'call-row')?.content
    }

    it('replaces a merged row with its current content after a gap resume', async () => {
        const id = sessionId('gap-recovery')
        const stale = toolCallRow('call-row', 10, 1_000, 'in_progress')
        const merged = toolCallRow('call-row', 10, 1_000, 'completed')
        let latestPayload = stale
        const api = createApi(async (_sessionId, query) => {
            if (query.afterAt !== undefined) {
                // The cursor delta after the gap is empty: the merged row kept
                // its original position, which is why the window must be
                // invalidated instead of synced incrementally.
                return afterResponse([], {
                    epoch: 1,
                    nextAfterAt: 1_000,
                    nextAfterSeq: 10,
                    snapshotHeadAt: 1_000,
                    snapshotHeadSeq: 10
                })
            }
            return latestResponse([latestPayload], { epoch: 1 })
        })

        await syncTailMessages(api, id)
        expect(mergedContentOf(getMessageWindowState(id))).toEqual(stale.content)

        // While the window is disconnected the hub merges the tick in place;
        // the next latest page carries the merged content.
        latestPayload = merged
        await recoverWindowAfterGapResume(api, id)

        const state = getMessageWindowState(id)
        expect(mergedContentOf(state)).toEqual(merged.content)
        expect(state.messages).toHaveLength(1)
    })

    it('keeps the stale merged row when only a cursor sync runs (documents the gap hole)', async () => {
        const id = sessionId('gap-cursor-only')
        const stale = toolCallRow('call-row', 10, 1_000, 'in_progress')
        const merged = toolCallRow('call-row', 10, 1_000, 'completed')
        let latestPayload = stale
        const api = createApi(async (_sessionId, query) => {
            if (query.afterAt !== undefined) {
                return afterResponse([], {
                    epoch: 1,
                    nextAfterAt: 1_000,
                    nextAfterSeq: 10,
                    snapshotHeadAt: 1_000,
                    snapshotHeadSeq: 10
                })
            }
            return latestResponse([latestPayload], { epoch: 1 })
        })

        await syncTailMessages(api, id)
        expect(mergedContentOf(getMessageWindowState(id))).toEqual(stale.content)

        // The hub merged the tick, but a bare cursor sync never re-delivers it.
        latestPayload = merged
        await syncTailMessages(api, id)

        expect(mergedContentOf(getMessageWindowState(id))).toEqual(stale.content)
    })

    it('preserves loaded older rows, hasMore and the oldest cursor across gap recovery', async () => {
        const id = sessionId('gap-recovery-history')
        const older = makeUserMessage({ id: 'older-1', seq: 5, invokedAt: 900, createdAt: 900 })
        const stale = toolCallRow('call-row', 10, 1_000, 'in_progress')
        const merged = toolCallRow('call-row', 10, 1_000, 'completed')
        let latestPayload: DecryptedMessage[] = [older, stale]
        let latestPage = { hasMore: true, nextBeforeAt: 900, nextBeforeSeq: 5 }
        const olderQueries: Array<{ beforeAt?: number | null; beforeSeq?: number | null }> = []
        const api = createApi(async (_sessionId, query) => {
            if (query.afterAt !== undefined) {
                return afterResponse([], {
                    epoch: 1,
                    nextAfterAt: 1_000,
                    nextAfterSeq: 10,
                    snapshotHeadAt: 1_000,
                    snapshotHeadSeq: 10
                })
            }
            if (query.beforeAt !== undefined) {
                olderQueries.push(query)
                return beforeResponse([], { epoch: 1, hasMore: false, nextBeforeAt: null, nextBeforeSeq: null })
            }
            // The recovery latest page carries the merged tick and its own
            // older bound; rows older than the newest page are not re-fetched.
            return latestResponse(latestPayload, { epoch: 1, ...latestPage })
        })

        await syncTailMessages(api, id)
        const before = getMessageWindowState(id)
        expect(before.messages).toHaveLength(2)
        expect(before.hasMore).toBe(true)
        expect(before.oldestSeq).toBe(5)

        // While disconnected the hub merged the tick in place; the recovery
        // latest page only holds the newest rows.
        latestPayload = [merged]
        latestPage = { hasMore: true, nextBeforeAt: 1_000, nextBeforeSeq: 10 }
        await recoverWindowAfterGapResume(api, id)

        const state = getMessageWindowState(id)
        expect(state.messages.map((message) => message.id)).toEqual(['older-1', 'call-row'])
        expect(mergedContentOf(state)).toEqual(merged.content)
        expect(state.messages.find((message) => message.id === 'older-1')?.content).toEqual(older.content)
        expect(state.hasMore).toBe(true)
        expect(state.oldestSeq).toBe(5)

        // The preserved oldest cursor: the next older-page load pages from
        // the loaded history, not from the recovery page's own bound.
        const outcome = await fetchOlderMessages(api, id)
        expect(outcome.kind).toBe('applied')
        expect(olderQueries).toEqual([{ beforeAt: 900, beforeSeq: 5, limit: 200 }])
    })

    it('catches up the disconnected interval before the recovery latest page', async () => {
        const id = sessionId('gap-recovery-interval')
        const cached = [
            makeUserMessage({ id: 'r15', seq: 15, invokedAt: 1_500, createdAt: 1_500 }),
            makeUserMessage({ id: 'r20', seq: 20, invokedAt: 2_000, createdAt: 2_000 })
        ]
        // Rows that arrived while disconnected but fall between the cached
        // tail and the recovery latest page's oldest row.
        const interval = [21, 22, 23, 24, 25].map((seq) => (
            makeUserMessage({ id: `r${seq}`, seq, invokedAt: seq * 100, createdAt: seq * 100 })
        ))
        // The recovery latest page only holds the newest rows: upserting it
        // alone would leave rows 21-25 as a permanent hole below the advanced
        // newest cursor.
        const page = [26, 27, 28, 29, 30].map((seq) => (
            makeUserMessage({ id: `r${seq}`, seq, invokedAt: seq * 100, createdAt: seq * 100 })
        ))
        let latestPayload = cached
        const api = createApi(async (_sessionId, query) => {
            if (query.afterAt !== undefined) {
                return afterResponse(interval, {
                    epoch: 1,
                    nextAfterAt: 3_000,
                    nextAfterSeq: 30,
                    snapshotHeadAt: 3_000,
                    snapshotHeadSeq: 30
                })
            }
            return latestResponse(latestPayload, { epoch: 1 })
        })

        await syncTailMessages(api, id)
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['r15', 'r20'])

        latestPayload = page
        await recoverWindowAfterGapResume(api, id)

        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual([
            'r15', 'r20', 'r21', 'r22', 'r23', 'r24', 'r25', 'r26', 'r27', 'r28', 'r29', 'r30'
        ])
    })

    it('replaces retained rows when gap recovery observes a different epoch', async () => {
        const id = sessionId('gap-recovery-epoch')
        const keep = makeUserMessage({ id: 'keep-1', seq: 5, invokedAt: 500, createdAt: 500 })
        const removed = makeUserMessage({ id: 'removed-1', seq: 6, invokedAt: 600, createdAt: 600 })
        const stale = toolCallRow('tool-1', 10, 1_000, 'in_progress')
        let latestPayload: DecryptedMessage[] = [keep, removed, stale]
        const api = createApi(async (_sessionId, query) => {
            if (query.afterAt !== undefined) {
                return afterResponse([], {
                    epoch: 1,
                    nextAfterAt: 1_000,
                    nextAfterSeq: 10,
                    snapshotHeadAt: 1_000,
                    snapshotHeadSeq: 10
                })
            }
            // The catch-up cursor sync still sees the old epoch; the recovery
            // page comes back under the new one.
            return latestResponse(latestPayload, { epoch: latestPayload === stalePayload ? 1 : 2 })
        })
        const stalePayload: DecryptedMessage[] = [keep, removed, stale]

        await syncTailMessages(api, id)
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual([
            'keep-1', 'removed-1', 'tool-1'
        ])

        // A remote rewind removed the row while we were disconnected and the
        // messages-invalidated event was missed; the recovery page comes back
        // under a new epoch without the removed row.
        latestPayload = [keep, toolCallRow('tool-1', 10, 1_000, 'completed')]
        await recoverWindowAfterGapResume(api, id)

        const state = getMessageWindowState(id)
        expect(state.messages.map((message) => message.id)).toEqual(['keep-1', 'tool-1'])
        expect(state.messages.find((message) => message.id === 'tool-1')?.content)
            .toEqual(toolCallRow('tool-1', 10, 1_000, 'completed').content)
        expect(state.epoch).toBe(2)
    })

    it('does not advance to the latest page when the catch-up fails, and retries on the next recovery', async () => {
        const id = sessionId('gap-recovery-catchup-fail')
        const cached = makeUserMessage({ id: 'row-10', seq: 10, invokedAt: 1_000, createdAt: 1_000 })
        const caughtUp = [11, 12, 13, 14, 15].map((seq) => (
            makeUserMessage({ id: `row-${seq}`, seq, invokedAt: seq * 100, createdAt: seq * 100 })
        ))
        let latestPayload: DecryptedMessage[] = [cached]
        let catchUpCalls = 0
        let latestCalls = 0
        const api = createApi(async (_sessionId, query) => {
            if (query.afterAt !== undefined) {
                catchUpCalls += 1
                if (catchUpCalls === 1) {
                    throw new Error('catch-up request failed')
                }
                return afterResponse(caughtUp, {
                    epoch: 1,
                    nextAfterAt: 1_500,
                    nextAfterSeq: 15,
                    snapshotHeadAt: 1_500,
                    snapshotHeadSeq: 15
                })
            }
            latestCalls += 1
            return latestResponse(latestPayload, { epoch: 1 })
        })

        await syncTailMessages(api, id)
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(['row-10'])
        expect(latestCalls).toBe(1)

        // The catch-up request fails; the latest page would succeed. Advancing
        // to it anyway would strand rows 11-15 below the advanced newest
        // cursor, so recovery must stop at the failed catch-up.
        latestPayload = caughtUp
        await recoverWindowAfterGapResume(api, id)

        const state = getMessageWindowState(id)
        expect(state.messages.map((message) => message.id)).toEqual(['row-10'])
        expect(state.newestSeq).toBe(10)
        expect(latestCalls).toBe(1)
        expect(state.warning).toBeTruthy()

        // The next recovery retries the catch-up with the original cursor and
        // only then reconciles the latest page.
        await recoverWindowAfterGapResume(api, id)

        const retried = getMessageWindowState(id)
        expect(retried.messages.map((message) => message.id)).toEqual([
            'row-10', 'row-11', 'row-12', 'row-13', 'row-14', 'row-15'
        ])
        expect(retried.newestSeq).toBe(15)
        expect(retried.warning).toBeNull()
    })

    it('keeps the loaded history window across a no-news recovery', async () => {
        const id = sessionId('gap-recovery-budget-2')
        const newestRows = Array.from({ length: 400 }, (_, i) => (
            makeUserMessage({ id: `r${301 + i}`, seq: 301 + i, invokedAt: (301 + i) * 10, createdAt: (301 + i) * 10 })
        ))
        const olderRows = Array.from({ length: 300 }, (_, i) => (
            makeUserMessage({ id: `r${1 + i}`, seq: 1 + i, invokedAt: (1 + i) * 10, createdAt: (1 + i) * 10 })
        ))
        const newestPage = newestRows.slice(-200)
        let latestCalls = 0
        const api = createApi(async (_sessionId, query) => {
            if (query.afterAt !== undefined) {
                return afterResponse([], {
                    epoch: 1,
                    nextAfterAt: 6_000,
                    nextAfterSeq: 600,
                    snapshotHeadAt: 6_000,
                    snapshotHeadSeq: 600
                })
            }
            if (query.beforeAt !== undefined) {
                return beforeResponse(olderRows, { epoch: 1, hasMore: true, nextBeforeAt: 10, nextBeforeSeq: 1 })
            }
            latestCalls += 1
            // Initial sync: newest 400. Recovery's latest page: newest 200.
            return latestResponse(latestCalls === 1 ? newestRows : newestPage, {
                epoch: 1,
                hasMore: true,
                nextBeforeAt: latestCalls === 1 ? 3_010 : 4_010,
                nextBeforeSeq: latestCalls === 1 ? 301 : 401
            })
        })

        await syncTailMessages(api, id)
        await fetchOlderMessages(api, id)
        const loaded = getMessageWindowState(id)
        expect(loaded.messages).toHaveLength(700)
        expect(loaded.oldestSeq).toBe(1)

        // A same-epoch reconnect with no new messages must not shrink the
        // loaded history below what the reader already had: the upsert's trim
        // uses the window's own history budget, not the 400-row tail budget.
        await recoverWindowAfterGapResume(api, id)

        const state = getMessageWindowState(id)
        expect(state.messages).toHaveLength(700)
        expect(state.messages.some((message) => message.id === 'r1')).toBe(true)
        expect(state.oldestSeq).toBe(1)
        expect(state.hasMore).toBe(true)
    })

    it('refreshes a retained non-terminal tool-call row the latest page cannot reach', async () => {
        const id = sessionId('gap-recovery-row-refresh')
        const cachedTail = Array.from({ length: 9 }, (_, i) => (
            makeUserMessage({ id: `n${1 + i}`, seq: 1 + i, invokedAt: (1 + i) * 10, createdAt: (1 + i) * 10 })
        ))
        const stale = toolCallRow('call-row', 10, 1_000, 'in_progress')
        const missed = Array.from({ length: 300 }, (_, i) => (
            makeUserMessage({ id: `n${11 + i}`, seq: 11 + i, invokedAt: (11 + i) * 10, createdAt: (11 + i) * 10 })
        ))
        const latestPage = missed.filter((message) => (message.seq ?? 0) >= 111)
        let catchUpCalls = 0
        let latestCalls = 0
        const contextQueries: string[] = []
        const api = createApi(async (_sessionId, query) => {
            if (query.afterAt !== undefined) {
                catchUpCalls += 1
                if (catchUpCalls === 1) {
                    return afterResponse(missed.filter((message) => (message.seq ?? 0) <= 210), {
                        epoch: 1,
                        hasMore: true,
                        nextAfterAt: 2_100,
                        nextAfterSeq: 210,
                        snapshotHeadAt: 3_100,
                        snapshotHeadSeq: 310
                    })
                }
                return afterResponse(missed.filter((message) => (message.seq ?? 0) >= 211), {
                    epoch: 1,
                    hasMore: false,
                    nextAfterAt: 3_100,
                    nextAfterSeq: 310,
                    snapshotHeadAt: 3_100,
                    snapshotHeadSeq: 310
                })
            }
            latestCalls += 1
            if (latestCalls === 1) {
                return latestResponse([...cachedTail, stale], { epoch: 1, hasMore: true, nextBeforeAt: 10, nextBeforeSeq: 1 })
            }
            return latestResponse(latestPage, { epoch: 1, hasMore: true, nextBeforeAt: 1_110, nextBeforeSeq: 111 })
        }, async (_sessionId, messageId) => {
            contextQueries.push(messageId)
            return contextResponse([toolCallRow('call-row', 10, 1_000, 'completed')], {
                epoch: 1,
                nextBeforeAt: 10,
                nextBeforeSeq: 1,
                snapshotHeadAt: 3_100,
                snapshotHeadSeq: 310,
                targetMessageId: 'call-row'
            })
        })

        await syncTailMessages(api, id)
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(
            [...cachedTail.map((message) => message.id), 'call-row']
        )

        // The call was enriched while disconnected and 300 newer rows pushed it
        // beyond the latest page: the catch-up returns only newer rows and the
        // page starts at row 111, so only a by-id context refresh can converge
        // the cached card.
        await recoverWindowAfterGapResume(api, id)

        const state = getMessageWindowState(id)
        expect(contextQueries).toEqual(['call-row'])
        expect(mergedContentOf(state)).toEqual(toolCallRow('call-row', 10, 1_000, 'completed').content)
        expect(state.messages).toHaveLength(310)
        expect([...state.messages].sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0)).map((message) => message.id)).toEqual(
            [...cachedTail.map((message) => message.id), 'call-row', ...missed.map((message) => message.id)]
        )
        expect(state.newestSeq).toBe(310)
    })

    it('skips the refresh sweep when no non-terminal rows sit outside the latest page', async () => {
        const id = sessionId('gap-recovery-sweep-skip')
        const cachedTail = Array.from({ length: 9 }, (_, i) => (
            makeUserMessage({ id: `n${1 + i}`, seq: 1 + i, invokedAt: (1 + i) * 10, createdAt: (1 + i) * 10 })
        ))
        const done = toolCallRow('call-row', 10, 1_000, 'completed')
        const missed = Array.from({ length: 300 }, (_, i) => (
            makeUserMessage({ id: `n${11 + i}`, seq: 11 + i, invokedAt: (11 + i) * 10, createdAt: (11 + i) * 10 })
        ))
        const latestPage = missed.filter((message) => (message.seq ?? 0) >= 111)
        const contextQueries: string[] = []
        const api = createApi(async (_sessionId, query) => {
            if (query.afterAt !== undefined) {
                return afterResponse(missed, {
                    epoch: 1,
                    hasMore: false,
                    nextAfterAt: 3_100,
                    nextAfterSeq: 310,
                    snapshotHeadAt: 3_100,
                    snapshotHeadSeq: 310
                })
            }
            return latestResponse([...cachedTail, done], { epoch: 1, hasMore: true, nextBeforeAt: 10, nextBeforeSeq: 1 })
        }, async (_sessionId, messageId) => {
            contextQueries.push(messageId)
            return contextResponse([done], {
                epoch: 1,
                nextBeforeAt: 10,
                nextBeforeSeq: 1,
                snapshotHeadAt: 3_100,
                snapshotHeadSeq: 310,
                targetMessageId: 'call-row'
            })
        })

        await syncTailMessages(api, id)
        await recoverWindowAfterGapResume(api, id)

        // The only out-of-page tool-call row is terminal (merge status only
        // advances), so the sweep must issue zero extra requests.
        const state = getMessageWindowState(id)
        expect(contextQueries).toEqual([])
        expect(state.messages).toHaveLength(310)
        expect(mergedContentOf(state)).toEqual(done.content)
    })

    it('leaves the row as is and surfaces the usual warning when its context refresh fails', async () => {
        const id = sessionId('gap-recovery-refresh-fail')
        const cachedTail = Array.from({ length: 9 }, (_, i) => (
            makeUserMessage({ id: `n${1 + i}`, seq: 1 + i, invokedAt: (1 + i) * 10, createdAt: (1 + i) * 10 })
        ))
        const stale = toolCallRow('call-row', 10, 1_000, 'in_progress')
        const missed = Array.from({ length: 300 }, (_, i) => (
            makeUserMessage({ id: `n${11 + i}`, seq: 11 + i, invokedAt: (11 + i) * 10, createdAt: (11 + i) * 10 })
        ))
        const latestPage = missed.filter((message) => (message.seq ?? 0) >= 111)
        let latestCalls = 0
        const api = createApi(async (_sessionId, query) => {
            if (query.afterAt !== undefined) {
                return afterResponse(missed, {
                    epoch: 1,
                    hasMore: false,
                    nextAfterAt: 3_100,
                    nextAfterSeq: 310,
                    snapshotHeadAt: 3_100,
                    snapshotHeadSeq: 310
                })
            }
            latestCalls += 1
            if (latestCalls === 1) {
                return latestResponse([...cachedTail, stale], { epoch: 1, hasMore: true, nextBeforeAt: 10, nextBeforeSeq: 1 })
            }
            return latestResponse(latestPage, { epoch: 1, hasMore: true, nextBeforeAt: 1_110, nextBeforeSeq: 111 })
        }, async () => {
            throw new Error('context fetch failed')
        })

        await syncTailMessages(api, id)
        await recoverWindowAfterGapResume(api, id)

        const state = getMessageWindowState(id)
        expect(mergedContentOf(state)).toEqual(stale.content)
        expect(state.warning).toBeTruthy()
        expect(state.messages).toHaveLength(310)
    })

    it('finishes the run with a warning when the context refresh finds no row', async () => {
        const id = sessionId('gap-recovery-refresh-missing')
        const cachedTail = Array.from({ length: 9 }, (_, i) => (
            makeUserMessage({ id: `n${1 + i}`, seq: 1 + i, invokedAt: (1 + i) * 10, createdAt: (1 + i) * 10 })
        ))
        const stale = toolCallRow('call-row', 10, 1_000, 'in_progress')
        const missed = Array.from({ length: 300 }, (_, i) => (
            makeUserMessage({ id: `n${11 + i}`, seq: 11 + i, invokedAt: (11 + i) * 10, createdAt: (11 + i) * 10 })
        ))
        const latestPage = missed.filter((message) => (message.seq ?? 0) >= 111)
        let latestCalls = 0
        const api = createApi(async (_sessionId, query) => {
            if (query.afterAt !== undefined) {
                return afterResponse(missed, {
                    epoch: 1,
                    hasMore: false,
                    nextAfterAt: 3_100,
                    nextAfterSeq: 310,
                    snapshotHeadAt: 3_100,
                    snapshotHeadSeq: 310
                })
            }
            latestCalls += 1
            if (latestCalls === 1) {
                return latestResponse([...cachedTail, stale], { epoch: 1, hasMore: true, nextBeforeAt: 10, nextBeforeSeq: 1 })
            }
            return latestResponse(latestPage, { epoch: 1, hasMore: true, nextBeforeAt: 1_110, nextBeforeSeq: 111 })
        }, async () => null)

        await syncTailMessages(api, id)
        await recoverWindowAfterGapResume(api, id)

        // The context endpoint no longer knows the row: the sweep leaves it
        // as is, surfaces the warning, and — critically — finishes the run's
        // bookkeeping instead of leaving the window marked syncing.
        const state = getMessageWindowState(id)
        expect(mergedContentOf(state)).toEqual(stale.content)
        expect(state.warning).toBeTruthy()
        expect(state.isSyncingTail).toBe(false)
        expect(state.messages).toHaveLength(310)
    })

    it('marks the window for authoritative recovery when the context refresh answers under a different epoch', async () => {
        const id = sessionId('gap-recovery-refresh-epoch')
        const cachedTail = Array.from({ length: 9 }, (_, i) => (
            makeUserMessage({ id: `n${1 + i}`, seq: 1 + i, invokedAt: (1 + i) * 10, createdAt: (1 + i) * 10 })
        ))
        const stale = toolCallRow('call-row', 10, 1_000, 'in_progress')
        const missed = Array.from({ length: 300 }, (_, i) => (
            makeUserMessage({ id: `n${11 + i}`, seq: 11 + i, invokedAt: (11 + i) * 10, createdAt: (11 + i) * 10 })
        ))
        const latestPage = missed.filter((message) => (message.seq ?? 0) >= 111)
        let latestCalls = 0
        const api = createApi(async (_sessionId, query) => {
            if (query.afterAt !== undefined) {
                return afterResponse(missed, {
                    epoch: 1,
                    hasMore: false,
                    nextAfterAt: 3_100,
                    nextAfterSeq: 310,
                    snapshotHeadAt: 3_100,
                    snapshotHeadSeq: 310
                })
            }
            latestCalls += 1
            if (latestCalls === 1) {
                return latestResponse([...cachedTail, stale], { epoch: 1, hasMore: true, nextBeforeAt: 10, nextBeforeSeq: 1 })
            }
            return latestResponse(latestPage, { epoch: 1, hasMore: true, nextBeforeAt: 1_110, nextBeforeSeq: 111 })
        }, async (_sessionId, messageId) => (
            contextResponse([toolCallRow(messageId, 10, 1_000, 'completed')], {
                epoch: 2,
                nextBeforeAt: 10,
                nextBeforeSeq: 1,
                snapshotHeadAt: 3_100,
                snapshotHeadSeq: 310,
                targetMessageId: messageId
            })
        ))

        await syncTailMessages(api, id)
        await recoverWindowAfterGapResume(api, id)

        // A refresh under a different epoch means server rows may have been
        // deleted since the page was fetched: the window is marked for the
        // authoritative replacement instead of being left marked syncing.
        const state = getMessageWindowState(id)
        expect(mergedContentOf(state)).toEqual(stale.content)
        expect(state.warning).toBeTruthy()
        expect(state.requiresLatestReset).toBe(true)
        expect(state.isSyncingTail).toBe(false)
    })

    it('leaves the window reset-marked when the recovery catch-up overflows the history budget', async () => {
        const id = sessionId('gap-recovery-overflow')
        const cached = Array.from({ length: 600 }, (_, i) => (
            makeUserMessage({ id: `r${1 + i}`, seq: 1 + i, invokedAt: (1 + i) * 10, createdAt: (1 + i) * 10 })
        ))
        const caughtUp = Array.from({ length: 200 }, (_, i) => (
            makeUserMessage({ id: `r${601 + i}`, seq: 601 + i, invokedAt: (601 + i) * 10, createdAt: (601 + i) * 10 })
        ))
        const recoveryPage = Array.from({ length: 200 }, (_, i) => (
            makeUserMessage({ id: `r${901 + i}`, seq: 901 + i, invokedAt: (901 + i) * 10, createdAt: (901 + i) * 10 })
        ))
        let latestCalls = 0
        let beforeCalls = 0
        const api = createApi(async (_sessionId, query) => {
            if (query.afterAt !== undefined) {
                // The catch-up page overflows the 600-row history budget:
                // merging 601-800 into the held 1-600 trims the newer rows
                // away and marks the window for a reset.
                return afterResponse(caughtUp, {
                    epoch: 1,
                    hasMore: true,
                    nextAfterAt: 8_000,
                    nextAfterSeq: 800,
                    snapshotHeadAt: 11_000,
                    snapshotHeadSeq: 1_100
                })
            }
            if (query.beforeAt !== undefined) {
                beforeCalls += 1
                const from = beforeCalls === 1 ? 201 : 1
                return beforeResponse(cached.filter((message) => (message.seq ?? 0) >= from && (message.seq ?? 0) <= from + 199), {
                    epoch: 1,
                    hasMore: beforeCalls === 1,
                    nextBeforeAt: (from - 1) * 10,
                    nextBeforeSeq: from - 1
                })
            }
            latestCalls += 1
            if (latestCalls === 1) {
                return latestResponse(cached.filter((message) => (message.seq ?? 0) >= 401), {
                    epoch: 1,
                    hasMore: true,
                    nextBeforeAt: 4_000,
                    nextBeforeSeq: 400
                })
            }
            return latestResponse(recoveryPage, { epoch: 1, hasMore: true, nextBeforeAt: 9_010, nextBeforeSeq: 900 })
        })

        await syncTailMessages(api, id)
        setMessageViewMode(id, 'history')
        await fetchOlderMessages(api, id)
        await fetchOlderMessages(api, id)
        expect(getMessageWindowState(id).messages.map((message) => message.id)).toEqual(
            cached.map((message) => message.id)
        )

        // The catch-up overflowed: history-mode trimming kept rows 1-600,
        // dropped the caught-up 601-800, and marked the window for a reset.
        // The recovery must NOT reconcile the latest page on top of that —
        // rows 601-900 would sit between the two cursors, unreachable from
        // either — and must not consume the recovery flags.
        await recoverWindowAfterGapResume(api, id)

        const overflowed = getMessageWindowState(id)
        expect(overflowed.messages.map((message) => message.id)).toEqual(cached.map((message) => message.id))
        expect(overflowed.requiresLatestReset).toBe(true)
        expect(overflowed.pendingGapRecovery).toBe(true)
        expect(overflowed.warning).toBeNull()

        // The next sync takes the reset-marked authoritative replacement and
        // closes the hole: the window becomes the fresh latest page and older
        // paging resumes from its bound.
        await syncTailMessages(api, id)

        const replaced = getMessageWindowState(id)
        expect(replaced.messages.map((message) => message.id)).toEqual(recoveryPage.map((message) => message.id))
        expect(replaced.requiresLatestReset).toBe(false)
        expect(replaced.pendingGapRecovery).toBe(false)
        expect(replaced.oldestSeq).toBe(901)
        expect(replaced.warning).toBeNull()
    })

    it('retries the row refresh on the next ordinary sync when the context request fails', async () => {
        const id = sessionId('gap-recovery-refresh-retry')
        const cachedTail = Array.from({ length: 9 }, (_, i) => (
            makeUserMessage({ id: `n${1 + i}`, seq: 1 + i, invokedAt: (1 + i) * 10, createdAt: (1 + i) * 10 })
        ))
        const stale = toolCallRow('call-row', 10, 1_000, 'in_progress')
        const missed = Array.from({ length: 300 }, (_, i) => (
            makeUserMessage({ id: `n${11 + i}`, seq: 11 + i, invokedAt: (11 + i) * 10, createdAt: (11 + i) * 10 })
        ))
        const latestPage = missed.filter((message) => (message.seq ?? 0) >= 111)
        let latestCalls = 0
        let contextCalls = 0
        const api = createApi(async (_sessionId, query) => {
            if (query.afterAt !== undefined) {
                return afterResponse(missed, {
                    epoch: 1,
                    hasMore: false,
                    nextAfterAt: 3_100,
                    nextAfterSeq: 310,
                    snapshotHeadAt: 3_100,
                    snapshotHeadSeq: 310
                })
            }
            latestCalls += 1
            if (latestCalls === 1) {
                return latestResponse([...cachedTail, stale], { epoch: 1, hasMore: true, nextBeforeAt: 10, nextBeforeSeq: 1 })
            }
            return latestResponse(latestPage, { epoch: 1, hasMore: true, nextBeforeAt: 1_110, nextBeforeSeq: 111 })
        }, async (_sessionId, messageId) => {
            contextCalls += 1
            if (contextCalls === 1) throw new Error('context fetch failed')
            return contextResponse([toolCallRow(messageId, 10, 1_000, 'completed')], {
                epoch: 1,
                nextBeforeAt: 10,
                nextBeforeSeq: 1,
                snapshotHeadAt: 3_100,
                snapshotHeadSeq: 310,
                targetMessageId: messageId
            })
        })

        await syncTailMessages(api, id)
        await recoverWindowAfterGapResume(api, id)

        // The failed refresh surfaces the warning and leaves the recovery
        // pending, so the next ORDINARY sync retries the sweep instead of
        // leaving the enriched cached call stale with no retry path.
        const failed = getMessageWindowState(id)
        expect(failed.warning).toBeTruthy()
        expect(failed.pendingGapRecovery).toBe(true)
        expect(contextCalls).toBe(1)

        await syncTailMessages(api, id)

        const state = getMessageWindowState(id)
        expect(contextCalls).toBe(2)
        expect(mergedContentOf(state)).toEqual(toolCallRow('call-row', 10, 1_000, 'completed').content)
        expect(state.pendingGapRecovery).toBe(false)
        expect(state.warning).toBeNull()
        expect(state.messages).toHaveLength(310)
    })

    it('bounds retained inactive windows using LRU eviction while protecting active or unconfirmed ones', () => {
        vi.useFakeTimers()
        try {
            const ids = Array.from({ length: MAX_RETAINED_INACTIVE_WINDOWS + 4 }, (_, index) => sessionId(`lru-${index}`))
            const protectedSendingId = ids[0]!
            const protectedLockedId = ids[1]!
            const protectedSubscribedId = ids[2]!
            const evictableOldestId = ids[3]!

            ingestIncomingMessages(protectedSendingId, [
                makeUserMessage({ id: 'opt-1', localId: 'loc-1', status: 'sending', createdAt: 100, invokedAt: null })
            ])
            ingestIncomingMessages(protectedLockedId, [
                makeUserMessage({ id: 'msg-locked', seq: 1, createdAt: 200, invokedAt: 200 })
            ])
            setMessageWindowTargetLock(protectedLockedId, true)

            const unsubscribeActive = subscribeMessageWindow(protectedSubscribedId, () => {})
            ingestIncomingMessages(protectedSubscribedId, [
                makeUserMessage({ id: 'msg-sub', seq: 1, createdAt: 300, invokedAt: 300 })
            ])

            for (let i = 3; i < ids.length; i += 1) {
                const id = ids[i]!
                ingestIncomingMessages(id, [
                    makeUserMessage({ id: `msg-${i}`, seq: 1, createdAt: (i + 1) * 1_000, invokedAt: (i + 1) * 1_000 })
                ])
            }

            vi.advanceTimersByTime(300)

            // Protected windows must survive even though they are oldest.
            expect(getMessageWindowState(protectedSendingId).messages).toHaveLength(1)
            expect(getMessageWindowState(protectedLockedId).messages).toHaveLength(1)
            expect(getMessageWindowState(protectedSubscribedId).messages).toHaveLength(1)

            // Wait until the newest sessions settle so evictableOldestId (ids[3]) was evicted
            // once inactive count exceeded MAX_RETAINED_INACTIVE_WINDOWS.
            // Note: calling getMessageWindowState(evictableOldestId) re-creates an empty shell,
            // so verify both in-memory emptiness and sessionStorage cleanup.
            expect(sessionStorage.getItem(`hapi:message-window:v2:${evictableOldestId}`)).toBeNull()
            expect(getMessageWindowState(evictableOldestId).messages).toEqual([])
            expect(getMessageWindowState(ids.at(-1)!).messages).toHaveLength(1)

            unsubscribeActive()
            setMessageWindowTargetLock(protectedLockedId, false)
        } finally {
            vi.useRealTimers()
        }
    })

    it('preserves unhydrated persisted windows containing unconfirmed or failed messages across reload pruning', () => {
        vi.useFakeTimers()
        try {
            const unhydratedFailedId = sessionId('reload-failed')
            const unhydratedIndeterminateId = sessionId('reload-indeterminate')
            const unhydratedEvictableId = sessionId('reload-evictable')
            const failedKey = `hapi:message-window:v2:${unhydratedFailedId}`
            const indeterminateKey = `hapi:message-window:v2:${unhydratedIndeterminateId}`
            const evictableKey = `hapi:message-window:v2:${unhydratedEvictableId}`

            sessionStorage.setItem(failedKey, JSON.stringify({
                messages: [
                    makeUserMessage({ id: 'opt-reload', localId: 'loc-reload', status: 'failed', createdAt: 100, invokedAt: null })
                ],
                hasMore: false,
                oldestPositionAt: 100,
                oldestPositionSeq: 1,
                newestPositionAt: 100,
                newestPositionSeq: 1,
                contextNewestAt: null,
                contextNewestSeq: null,
                epoch: 1,
                requiresLatestReset: false
            }))
            sessionStorage.setItem(indeterminateKey, JSON.stringify({
                messages: [
                    {
                        ...makeUserMessage({ id: 'opt-indet', localId: 'loc-indet', createdAt: 150, invokedAt: null }),
                        deliveryState: 'indeterminate'
                    }
                ],
                hasMore: false,
                oldestPositionAt: 150,
                oldestPositionSeq: 1,
                newestPositionAt: 150,
                newestPositionSeq: 1,
                contextNewestAt: null,
                contextNewestSeq: null,
                epoch: 1,
                requiresLatestReset: false
            }))
            sessionStorage.setItem(evictableKey, JSON.stringify({
                messages: [
                    makeUserMessage({ id: 'msg-reload-old', seq: 1, createdAt: 200, invokedAt: 200 })
                ],
                hasMore: false,
                oldestPositionAt: 200,
                oldestPositionSeq: 1,
                newestPositionAt: 200,
                newestPositionSeq: 1,
                contextNewestAt: null,
                contextNewestSeq: null,
                epoch: 1,
                requiresLatestReset: false
            }))

            for (let i = 0; i < MAX_RETAINED_INACTIVE_WINDOWS + 2; i += 1) {
                const id = sessionId(`reload-new-${i}`)
                ingestIncomingMessages(id, [
                    makeUserMessage({ id: `msg-new-${i}`, seq: 1, createdAt: (i + 1) * 1_000, invokedAt: (i + 1) * 1_000 })
                ])
            }

            vi.advanceTimersByTime(300)

            expect(sessionStorage.getItem(evictableKey)).toBeNull()
            expect(sessionStorage.getItem(failedKey)).not.toBeNull()
            expect(sessionStorage.getItem(indeterminateKey)).not.toBeNull()
            expect(getMessageWindowState(unhydratedFailedId).messages).toHaveLength(1)
            expect(getMessageWindowState(unhydratedIndeterminateId).messages).toHaveLength(1)
        } finally {
            vi.useRealTimers()
        }
    })

    it('rejects a stale tail response even after the session is evicted and recreated', async () => {
        const targetId = sessionId('evict-gen-floor')
        const staleResponse = deferred<MessagesResponse>()
        const freshMessage = makeUserMessage({ id: 'fresh-msg', seq: 2, createdAt: 2_000, invokedAt: 2_000 })
        const obsoleteMessage = makeUserMessage({ id: 'obsolete-rewound', seq: 1, createdAt: 1_000, invokedAt: 1_000 })

        let calls = 0
        const api = createApi(async () => {
            calls += 1
            if (calls === 1) {
                return staleResponse.promise
            }
            return latestResponse([freshMessage], { epoch: 2 })
        })

        // Start a tail sync that remains in flight, invalidate it, then evict targetId under LRU pressure.
        const firstSync = syncTailMessages(api, targetId)
        clearMessageWindow(targetId)

        for (let i = 0; i < MAX_RETAINED_INACTIVE_WINDOWS + 2; i += 1) {
            const fillerId = sessionId(`evict-filler-${i}`)
            ingestIncomingMessages(fillerId, [
                makeUserMessage({ id: `filler-msg-${i}`, seq: 1, createdAt: (i + 1) * 1_000, invokedAt: (i + 1) * 1_000 })
            ])
        }

        // Recreate targetId after eviction and load fresh state.
        await syncTailMessages(api, targetId)
        expect(getMessageWindowState(targetId).messages.map((m) => m.id)).toEqual(['fresh-msg'])

        // Late completion of the pre-eviction request must not overwrite or merge obsolete rows.
        staleResponse.resolve(latestResponse([obsoleteMessage], { epoch: 1 }))
        await firstSync

        expect(getMessageWindowState(targetId).messages.map((m) => m.id)).toEqual(['fresh-msg'])
    })

    it('does not parse unhydrated sessionStorage payloads when inactive storage count is within the limit', () => {
        vi.useFakeTimers()
        const parseSpy = vi.spyOn(JSON, 'parse')
        try {
            const unhydratedId = sessionId('unhydrated-under-limit')
            sessionStorage.setItem(`hapi:message-window:v2:${unhydratedId}`, JSON.stringify({
                messages: [makeUserMessage({ id: 'msg-unhydrated', seq: 1, createdAt: 100, invokedAt: 100 })],
                hasMore: false,
                oldestPositionAt: 100,
                oldestPositionSeq: 1,
                newestPositionAt: 100,
                newestPositionSeq: 1,
                contextNewestAt: null,
                contextNewestSeq: null,
                epoch: 1,
                requiresLatestReset: false
            }))

            parseSpy.mockClear()

            const activeId = sessionId('active-under-limit')
            ingestIncomingMessages(activeId, [
                makeUserMessage({ id: 'msg-active', seq: 1, createdAt: 200, invokedAt: 200 })
            ])

            vi.advanceTimersByTime(300)

            expect(parseSpy).not.toHaveBeenCalled()
            expect(sessionStorage.getItem(`hapi:message-window:v2:${unhydratedId}`)).not.toBeNull()
        } finally {
            parseSpy.mockRestore()
            vi.useRealTimers()
        }
    })
})
