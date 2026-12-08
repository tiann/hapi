import { createHash, randomUUID } from 'node:crypto'
import { getLiveReasoningStreamId, getTextLiveStreamId } from '@hapi/protocol/messages'
import { stripLargeInlineImagePreview } from '../sync/attachmentPreviews'
import type { SyncEvent } from '../sync/syncEngine'
import type { VisibilityState } from '../visibility/visibilityTracker'
import type { VisibilityTracker } from '../visibility/visibilityTracker'

export type SSESubscription = {
    id: string
    namespace: string
    all: boolean
    summaryOnly?: boolean
    sessionId: string | null
    machineId: string | null
}

type SSEConnection = SSESubscription & {
    send: (event: SyncEvent, eventId?: string, serializedEvent?: string) => void | Promise<void>
    sendHeartbeat: () => void | Promise<void>
    close?: () => void
    inflight: number
    inflightBytes: number
    pendingBytes: number
    /**
     * Non-null while a resumed connection is still writing its replay: live
     * broadcasts land here instead of on the wire so replayed events keep
     * their original order. `drainPending` flushes and clears it.
     */
    pending: Array<{ event: SyncEvent; eventId: string; serialized: string }> | null
}

export type SSEResumeResult = {
    /** 'ok': `replay` holds every missed event; client may skip its resync. */
    resume: 'ok' | 'gap'
    replay: Array<{ event: SyncEvent; eventId: string; serialized: string }>
}

/** How many broadcast events are kept for reconnect replay. */
const EVENT_BUFFER_CAPACITY = 256
/**
 * Byte budget for the replay buffer (sum of JSON-encoded events). Bounds
 * memory when large message payloads flow; evicting early just means older
 * cursors resync via REST like they always did.
 */
const EVENT_BUFFER_MAX_BYTES = 2 * 1024 * 1024
/** Single-frame write timeout while draining a connection's pending queue. */
const DEFAULT_DRAIN_WRITE_TIMEOUT_MS = 15_000

type RingEntry = {
    seq: number
    event: SyncEvent
    serialized: string
    bytes: number
    snapshotKey: string | null
}

/**
 * Identity of the live stream a message-received event snapshots, or null for
 * every other event. Streaming agents re-send the whole growing buffer under
 * a stable stream id every few hundred milliseconds; every snapshot but the
 * newest of a stream is dead weight on replay/backlogged paths because a newer
 * snapshot is a strict superset.
 */
function liveSnapshotStreamKey(event: SyncEvent): string | null {
    if (event.type !== 'message-received') {
        return null
    }
    const content = event.message?.content
    const textStreamId = getTextLiveStreamId(content)
    if (textStreamId !== null) {
        return `${event.sessionId}\u0000text\u0000${textStreamId}`
    }
    const reasoningStreamId = getLiveReasoningStreamId(content)
    if (reasoningStreamId !== null) {
        return `${event.sessionId}\u0000reasoning\u0000${reasoningStreamId}`
    }
    return null
}

/** Drop superseded live-stream snapshots from a batch, keeping the newest per stream. */
function foldSnapshotBatch<T extends { event: SyncEvent }>(items: T[]): T[] {
    if (items.length < 2) {
        return items
    }
    const newestPerStream = new Map<string, number>()
    for (let i = 0; i < items.length; i++) {
        const key = liveSnapshotStreamKey(items[i]!.event)
        if (key !== null) {
            newestPerStream.set(key, i)
        }
    }
    if (newestPerStream.size === 0) {
        return items
    }
    let dropped = false
    const kept = items.filter((item, index) => {
        const key = liveSnapshotStreamKey(item.event)
        if (key === null || newestPerStream.get(key) === index) {
            return true
        }
        dropped = true
        return false
    })
    return dropped ? kept : items
}

export class SSEManager {
    private readonly connections: Map<string, SSEConnection> = new Map()
    private heartbeatTimer: NodeJS.Timeout | null = null
    private readonly heartbeatMs: number
    private readonly visibilityTracker: VisibilityTracker
    /**
     * Replay ring buffer. Event ids are `${epoch}:${seq}:${nsTag}`: the epoch
     * is per-process so a cursor from before a hub restart can never match a
     * fresh buffer, seq grows monotonically within the process, and nsTag
     * binds the cursor to the namespace it was issued under - a client whose
     * token swap changed its namespace must NOT resume from the old cursor
     * (its verdict would skip the resync the new namespace needs), even
     * though replay filtering alone would never leak foreign events.
     */
    private readonly epoch = randomUUID().slice(0, 8)
    private nextSeq = 1
    private readonly eventBuffer: RingEntry[] = []
    private eventBufferBytes = 0
    /** Highest seq evicted from the ring due to capacity or byte-budget overflow. */
    private lastEvictedSeq = 0
    /** Latest live-snapshot ring entry per stream key for O(1) in-place folding. */
    private readonly liveSnapshotEntries = new Map<string, RingEntry>()
    private readonly namespaceTags = new Map<string, string>()
    private readonly drainWriteTimeoutMs: number

    constructor(
        heartbeatMs = 30_000,
        visibilityTracker: VisibilityTracker,
        options: { drainWriteTimeoutMs?: number } = {}
    ) {
        this.heartbeatMs = heartbeatMs
        this.visibilityTracker = visibilityTracker
        this.drainWriteTimeoutMs = options.drainWriteTimeoutMs ?? DEFAULT_DRAIN_WRITE_TIMEOUT_MS
    }

    subscribe(options: {
        id: string
        namespace: string
        all?: boolean
        summaryOnly?: boolean
        sessionId?: string | null
        machineId?: string | null
        visibility?: VisibilityState
        /** Last event id the client saw; enables replay instead of resync. */
        resumeFrom?: string | null
        send: (event: SyncEvent, eventId?: string, serializedEvent?: string) => void | Promise<void>
        sendHeartbeat: () => void | Promise<void>
        close?: () => void
    }): SSESubscription & SSEResumeResult {
        const subscription: SSEConnection = {
            id: options.id,
            namespace: options.namespace,
            all: Boolean(options.all),
            summaryOnly: Boolean(options.summaryOnly),
            sessionId: options.sessionId ?? null,
            machineId: options.machineId ?? null,
            send: options.send,
            sendHeartbeat: options.sendHeartbeat,
            close: options.close,
            inflight: 0,
            inflightBytes: 0,
            pendingBytes: 0,
            pending: null
        }

        const { resume, replay } = this.resolveResume(subscription, options.resumeFrom ?? null)
        if (replay.length > 0) {
            // Live broadcasts must not overtake the replay the caller is about
            // to write; queue them until drainPending.
            subscription.pending = []
        }

        this.connections.set(subscription.id, subscription)
        this.visibilityTracker.registerConnection(
            subscription.id,
            subscription.namespace,
            options.visibility ?? 'hidden'
        )
        this.ensureHeartbeat()
        return {
            id: subscription.id,
            namespace: subscription.namespace,
            all: subscription.all,
            summaryOnly: subscription.summaryOnly,
            sessionId: subscription.sessionId,
            machineId: subscription.machineId,
            resume,
            replay
        }
    }

    /**
     * Flush events queued while the caller was writing a replay, then switch
     * the connection to direct delivery. Must be awaited after the replay has
     * been written; a no-op for connections that never queued.
     */
    async drainPending(id: string): Promise<void> {
        const connection = this.connections.get(id)
        if (!connection) {
            return
        }
        while (connection.pending) {
            if (!this.hasSubscription(connection.id)) {
                connection.pending = null
                connection.pendingBytes = 0
                return
            }
            const batch = foldSnapshotBatch(connection.pending.splice(0))
            connection.pendingBytes = 0
            if (batch.length === 0) {
                // No await between this check and the assignment, so no
                // broadcast can slip into the queue and be dropped.
                connection.pending = null
                break
            }
            for (const item of batch) {
                if (!this.hasSubscription(connection.id)) {
                    connection.pending = null
                    connection.pendingBytes = 0
                    return
                }
                try {
                    await this.awaitDrainWrite(connection.send(item.event, item.eventId, item.serialized))
                } catch {
                    connection.pending = null
                    connection.pendingBytes = 0
                    if (this.hasSubscription(connection.id)) {
                        this.unsubscribe(connection.id)
                        connection.close?.()
                    }
                    return
                }
            }
        }
    }

    private awaitDrainWrite(result: void | Promise<void>): void | Promise<void> {
        if (!result || this.drainWriteTimeoutMs <= 0) {
            return result
        }
        return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new Error(`SSE drainPending write timed out after ${this.drainWriteTimeoutMs}ms`))
            }, this.drainWriteTimeoutMs)
            timer.unref?.()
            Promise.resolve(result).then(
                () => {
                    clearTimeout(timer)
                    resolve()
                },
                (error) => {
                    clearTimeout(timer)
                    reject(error)
                }
            )
        })
    }

    private namespaceTag(namespace: string): string {
        const cached = this.namespaceTags.get(namespace)
        if (cached) {
            return cached
        }
        const tag = createHash('sha256').update(`${this.epoch}|${namespace}`).digest('hex').slice(0, 8)
        this.namespaceTags.set(namespace, tag)
        return tag
    }

    private eventIdFor(seq: number, namespace: string): string {
        return `${this.epoch}:${seq}:${this.namespaceTag(namespace)}`
    }

    private resolveResume(connection: SSEConnection, resumeFrom: string | null): SSEResumeResult {
        if (!resumeFrom) {
            return { resume: 'gap', replay: [] }
        }
        const parts = resumeFrom.split(':')
        if (parts.length !== 3 || parts[0] !== this.epoch) {
            return { resume: 'gap', replay: [] }
        }
        if (parts[2] !== this.namespaceTag(connection.namespace)) {
            // Cursor was issued under a different namespace (token swap on the
            // same hub): its position says nothing about what THIS namespace
            // has missed, so force the full resync.
            return { resume: 'gap', replay: [] }
        }
        const seq = Number(parts[1])
        if (!Number.isSafeInteger(seq) || seq < 1 || seq >= this.nextSeq) {
            return { resume: 'gap', replay: [] }
        }
        if (seq < this.lastEvictedSeq) {
            // Events between the cursor and the buffer were evicted.
            return { resume: 'gap', replay: [] }
        }
        const replay: Array<{ event: SyncEvent; eventId: string; serialized: string }> = []
        for (const entry of this.eventBuffer) {
            if (entry.seq > seq && this.shouldSend(connection, entry.event)) {
                replay.push({
                    event: entry.event,
                    eventId: this.eventIdFor(entry.seq, connection.namespace),
                    serialized: entry.serialized
                })
            }
        }
        return { resume: 'ok', replay }
    }

    private recordEvent(event: SyncEvent, serialized: string, snapshotKey: string | null): number {
        const seq = this.nextSeq++

        // In-place ring folding: if an earlier live snapshot for the same
        // stream is still in the replay ring, remove it before appending the
        // newest snapshot at the tail. Because `lastEvictedSeq` only advances
        // on capacity/byte eviction, folding never causes a false gap and
        // preserves ascending seq order in the ring.
        if (snapshotKey !== null) {
            const existing = this.liveSnapshotEntries.get(snapshotKey)
            if (existing) {
                const idx = this.eventBuffer.indexOf(existing)
                if (idx !== -1) {
                    this.eventBuffer.splice(idx, 1)
                    this.eventBufferBytes -= existing.bytes
                }
                this.liveSnapshotEntries.delete(snapshotKey)
            }
        }

        const bytes = serialized.length
        const entry: RingEntry = { seq, event, serialized, bytes, snapshotKey }
        this.eventBuffer.push(entry)
        if (snapshotKey !== null) {
            this.liveSnapshotEntries.set(snapshotKey, entry)
        }
        this.eventBufferBytes += bytes
        while (
            this.eventBuffer.length > EVENT_BUFFER_CAPACITY
            || (this.eventBufferBytes > EVENT_BUFFER_MAX_BYTES && this.eventBuffer.length > 1)
        ) {
            const evicted = this.eventBuffer.shift()
            if (evicted) {
                if (evicted.seq > this.lastEvictedSeq) {
                    this.lastEvictedSeq = evicted.seq
                }
                if (evicted.snapshotKey !== null && this.liveSnapshotEntries.get(evicted.snapshotKey) === evicted) {
                    this.liveSnapshotEntries.delete(evicted.snapshotKey)
                }
                this.eventBufferBytes -= evicted.bytes
            }
        }
        return seq
    }

    unsubscribe(id: string): void {
        this.connections.delete(id)
        this.visibilityTracker.removeConnection(id)
        if (this.connections.size === 0) {
            this.stopHeartbeat()
        }
    }

    hasSubscription(id: string): boolean {
        return this.connections.has(id)
    }

    async sendToast(namespace: string, event: Extract<SyncEvent, { type: 'toast' }>): Promise<number> {
        let serialized: string | undefined
        const deliveries: Array<Promise<{ id: string; ok: boolean }>> = []
        for (const connection of this.connections.values()) {
            if (connection.namespace !== namespace) {
                continue
            }
            if (!this.visibilityTracker.isVisibleConnection(connection.id)) {
                continue
            }

            serialized ??= JSON.stringify(event)
            deliveries.push(
                Promise.resolve(connection.send(event, undefined, serialized))
                    .then(() => ({ id: connection.id, ok: true }))
                    .catch(() => ({ id: connection.id, ok: false }))
            )
        }

        if (deliveries.length === 0) {
            return 0
        }

        const results = await Promise.all(deliveries)
        let successCount = 0
        for (const result of results) {
            if (result.ok) {
                successCount += 1
                continue
            }
            this.unsubscribe(result.id)
        }

        return successCount
    }

    broadcast(event: SyncEvent): void {
        let broadcastEvent = event
        if (event.type === 'message-received' && event.message) {
            const strippedMessage = stripLargeInlineImagePreview(event.message)
            if (strippedMessage !== event.message) {
                broadcastEvent = { ...event, message: strippedMessage }
            }
        }
        const serialized = JSON.stringify(broadcastEvent)
        const snapshotKey = liveSnapshotStreamKey(broadcastEvent)
        const seq = this.recordEvent(broadcastEvent, serialized, snapshotKey)
        const eventBytes = serialized.length * 2
        for (const connection of this.connections.values()) {
            if (!this.shouldSend(connection, broadcastEvent)) {
                continue
            }

            // The id is per-connection: same epoch and seq, but tagged with
            // the receiving namespace so the cursor stays bound to it.
            const eventId = this.eventIdFor(seq, connection.namespace)
            if (connection.pending) {
                if (connection.pending.length >= 4096 || connection.pendingBytes + eventBytes > 8 * 1024 * 1024) {
                    this.unsubscribe(connection.id)
                    connection.close?.()
                    continue
                }
                connection.pending.push({ event: broadcastEvent, eventId, serialized })
                connection.pendingBytes += eventBytes
                continue
            }

            if (connection.inflight >= 4096 || connection.inflightBytes + eventBytes > 8 * 1024 * 1024) {
                this.unsubscribe(connection.id)
                connection.close?.()
                continue
            }
            try {
                const result = connection.send(broadcastEvent, eventId, serialized)
                if (result) {
                    connection.inflight++
                    connection.inflightBytes += eventBytes
                    void Promise.resolve(result).catch(() => {
                        this.unsubscribe(connection.id)
                        connection.close?.()
                    }).finally(() => { connection.inflight--; connection.inflightBytes -= eventBytes })
                }
            } catch {
                this.unsubscribe(connection.id)
                connection.close?.()
            }
        }
    }

    stop(): void {
        this.stopHeartbeat()
        for (const id of this.connections.keys()) {
            this.visibilityTracker.removeConnection(id)
        }
        this.connections.clear()
    }

    private ensureHeartbeat(): void {
        if (this.heartbeatTimer || this.heartbeatMs <= 0) {
            return
        }

        this.heartbeatTimer = setInterval(() => {
            for (const connection of this.connections.values()) {
                try {
                    const result = connection.sendHeartbeat()
                    if (result) {
                        void Promise.resolve(result).catch(() => {
                            if (this.hasSubscription(connection.id)) {
                                this.unsubscribe(connection.id)
                                connection.close?.()
                            }
                        })
                    }
                } catch {
                    if (this.hasSubscription(connection.id)) {
                        this.unsubscribe(connection.id)
                        connection.close?.()
                    }
                }
            }
        }, this.heartbeatMs)
    }

    private stopHeartbeat(): void {
        if (!this.heartbeatTimer) {
            return
        }

        clearInterval(this.heartbeatTimer)
        this.heartbeatTimer = null
    }

    private shouldSend(connection: SSEConnection, event: SyncEvent): boolean {
        if (event.type !== 'connection-changed') {
            const eventNamespace = event.namespace
            if (!eventNamespace || eventNamespace !== connection.namespace) {
                return false
            }
        }

        if (event.type === 'message-received') {
            if (connection.sessionId === event.sessionId) {
                return true
            }
            if (connection.all) {
                if (connection.summaryOnly) {
                    return event.message?.scheduledAt != null
                }
                return true
            }
            return false
        }

        if (event.type === 'scheduled-matured') {
            return connection.all || connection.sessionId === event.sessionId
        }

        if (event.type === 'connection-changed') {
            return true
        }

        if (connection.all) {
            return true
        }

        if ('sessionId' in event && connection.sessionId === event.sessionId) {
            return true
        }

        if ('machineId' in event && connection.machineId === event.machineId) {
            return true
        }

        return false
    }
}
