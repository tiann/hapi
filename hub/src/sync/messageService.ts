import {
    HAPI_SESSION_EXPORT_SCHEMA_VERSION,
    SESSION_EXPORT_MAX_BYTES,
    SESSION_EXPORT_MESSAGE_LIMIT,
    type HapiSessionExport,
    type HapiSessionExportResult
} from '@hapi/protocol/sessionExport'
import type { AttachmentMetadata, DecryptedMessage, Metadata, Session } from '@hapi/protocol/types'
import {
    isClaudeChatVisibleMessage,
    isRedundantGoalStatusEventContent,
    unwrapRoleWrappedRecordEnvelope
} from '@hapi/protocol/messages'
import { AGENT_MESSAGE_PAYLOAD_TYPE, isObject, isSessionReceiptMessageLocalId } from '@hapi/protocol'
import type {
    MessageContextResponse,
    MessageDeliveryMode,
    MessagesResponse,
    QueuedStateResponse
} from '@hapi/protocol/apiTypes'
import type { Server } from 'socket.io'
import { randomUUID } from 'node:crypto'
import type { Store, CancelQueuedMessageResult } from '../store'
import { EventPublisher } from './eventPublisher'
import { JOB_WAKE_MESSAGE_LOCAL_ID_PREFIX } from './sessionJobWake'
import type { InputTranslationService } from './inputTranslation'

type StoredMessageForDelivery = ReturnType<Store['messages']['getMessages']>[number]
type MessagePosition = { at: number; seq: number }

// Search jumps only need a compact render window around the hit. Keeping this
// bounded to 41 rows avoids transferring large historical attachments and
// tool payloads that are unrelated to the selected message; normal scrolling
// can request older pages when the user needs more context.
const MESSAGE_CONTEXT_BEFORE_LIMIT = 20
const MESSAGE_CONTEXT_AFTER_LIMIT = 20
const TOOL_CALL_TARGET_PREFIX = 'tool-call:'
/**
 * localId prefix for peer submissions (`hapi ping-peer` / MCP `ping_peer`).
 * Excludes peer rows from the session-end synthetic sweep so their invocation
 * timestamps reflect real runtime consumption and unconsumed rows remain
 * replayable. Shared with the CLI sender.
 */
export const PEER_MESSAGE_LOCAL_ID_PREFIX = 'ping-peer-'

function messagePosition(message: StoredMessageForDelivery): MessagePosition {
    return {
        at: message.invokedAt ?? message.createdAt,
        seq: message.seq
    }
}

function comparePosition(a: MessagePosition, b: MessagePosition): number {
    return a.at !== b.at ? a.at - b.at : a.seq - b.seq
}

function contentContainsToolCallId(value: unknown, targetId: string, depth = 0): boolean {
    if (depth > 12) return false
    if (Array.isArray(value)) {
        return value.some((entry) => contentContainsToolCallId(entry, targetId, depth + 1))
    }
    if (!isObject(value)) return false

    if (value.type === 'tool-call' || value.type === 'tool_use') {
        const ids = [value.id, value.callId, value.toolCallId, value.toolUseId, value.tool_use_id]
        if (ids.some((id) => id === targetId)) return true
    }
    if (value.type === AGENT_MESSAGE_PAYLOAD_TYPE && isObject(value.data) && value.data.type === 'tool-call') {
        const ids = [value.data.id, value.data.callId, value.data.toolCallId]
        if (ids.some((id) => id === targetId)) return true
    }

    return Object.values(value).some((entry) => contentContainsToolCallId(entry, targetId, depth + 1))
}

function findMessageByToolCallTarget(
    messages: ReturnType<Store['messages']['getAllMessages']>,
    targetId: string
): (typeof messages)[number] | null {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index]!
        const record = unwrapRoleWrappedRecordEnvelope(message.content)
        if (record && contentContainsToolCallId(record.content, targetId)) return message
    }
    return null
}

function isWebVisibleStoredMessage(message: StoredMessageForDelivery): boolean {
    return !isRedundantGoalStatusEventContent(message.content)
}

function toDecryptedMessage(message: StoredMessageForDelivery): DecryptedMessage {
    return {
        id: message.id,
        seq: message.seq,
        ...(message.contentRevision ? { contentRevision: message.contentRevision } : {}),
        localId: message.localId,
        content: message.content,
        createdAt: message.createdAt,
        invokedAt: message.invokedAt,
        scheduledAt: message.scheduledAt,
        ...(message.deliveryState ? { deliveryState: message.deliveryState } : {}),
        ...(message.deliveryPending ? { deliveryPending: true as const } : {})
    }
}

function toVisibleDecryptedMessages(messages: StoredMessageForDelivery[]): DecryptedMessage[] {
    return messages.filter(isWebVisibleStoredMessage).map(toDecryptedMessage)
}

function jsonByteLength(value: unknown): number {
    const json = JSON.stringify(value)
    return json === undefined ? Number.MAX_SAFE_INTEGER : Buffer.byteLength(json, 'utf8')
}

function estimateSessionExportBytes(
    session: Session,
    exportedAt: number,
    messages: StoredMessageForDelivery[],
    scratchlist: HapiSessionExport['scratchlist']
): number {
    const prefix = JSON.stringify({
        schemaVersion: HAPI_SESSION_EXPORT_SCHEMA_VERSION,
        exportedAt,
        session
    })
    const suffix = JSON.stringify({ scratchlist })
    if (prefix === undefined || suffix === undefined) {
        return Number.MAX_SAFE_INTEGER
    }

    const messageBytes = messages.reduce(
        (total, message, index) => total + jsonByteLength(toDecryptedMessage(message)) + (index > 0 ? 1 : 0),
        0
    )
    return Buffer.byteLength(prefix.slice(0, -1), 'utf8')
        + Buffer.byteLength(',"messages":[', 'utf8')
        + messageBytes
        + Buffer.byteLength(`],${suffix.slice(1)}`, 'utf8')
}

function isQueuedUserMessage(message: StoredMessageForDelivery): boolean {
    const record = unwrapRoleWrappedRecordEnvelope(message.content)
    return record?.role === 'user' && message.invokedAt === null
}

function isExportVisibleStoredMessage(message: StoredMessageForDelivery): boolean {
    if (!isWebVisibleStoredMessage(message) || isQueuedUserMessage(message)) {
        return false
    }

    const record = unwrapRoleWrappedRecordEnvelope(message.content)
    if (record?.role !== 'agent') {
        return true
    }

    if (!isObject(record.content) || record.content.type !== 'output') {
        return true
    }

    const data = isObject(record.content.data) ? record.content.data : null
    if (!data) {
        return true
    }

    if (Boolean(data.isMeta) || Boolean(data.isCompactSummary)) {
        return false
    }

    return isClaudeChatVisibleMessage({ type: data.type, subtype: data.subtype })
}

function getNormalizedDeliveryMode(
    metadata: unknown,
    requestedDeliveryMode: MessageDeliveryMode | undefined,
    scheduledAt: number | null | undefined
): MessageDeliveryMode {
    if (requestedDeliveryMode !== 'steer' || scheduledAt != null) {
        return 'queue'
    }

    return isObject(metadata) && metadata.flavor === 'pi' ? 'steer' : 'queue'
}

/**
 * Native steer is scoped to the Pi turn active at the initial live emit. Once
 * a durable row is delivered through reconnect, backfill, a clear gate, or a
 * scheduled scan, that turn identity is no longer provable. Preserve stored
 * provenance for Web diagnostics, but make deferred CLI delivery an ordinary
 * queue item so it cannot steer a later generation.
 */
export type RetryIndeterminateMessageResult =
    | { status: 'retried'; localId: string }
    | { status: 'already-queued'; localId: string | null }
    | { status: 'retry-unavailable'; localId: string }
    | { status: 'invoked'; message: DecryptedMessage }
    | { status: 'not-found' }

/**
 * Explicit "send now" outcome for a queued row. 'delivered' means the CLI
 * force-accepted the row; invocation is stamped later through the normal
 * messages-consumed ack. Every non-invoked outcome leaves the row queued
 * and unchanged.
 */
export type DeliverQueuedMessageNowResult =
    | { status: 'delivered'; localId: string }
    | { status: 'busy'; localId: string }
    | { status: 'unavailable'; localId: string }
    | { status: 'scheduled'; localId: string }
    | { status: 'invoked'; message: DecryptedMessage }
    | { status: 'not-found' }

function contentForDeferredDelivery(content: unknown): unknown {
    if (!isObject(content) || content.role !== 'user' || !isObject(content.meta)) {
        return content
    }
    // Replay paths (replayImmediateQueuedMessages, releaseDeliverableQueuedMessages)
    // also surface stragglers that never had delivery metadata, e.g. legacy rows
    // written before meta became mandatory (aliveEvents "queued-before-attach").
    if (!Object.keys(content.meta).length) return content
    if (content.meta.deliveryMode !== 'steer') return content
    return {
        ...content,
        meta: {
            ...content.meta,
            deliveryMode: 'queue' as const
        }
    }
}

export class MessageService {
    /** One scheduled-matured SSE per localId per hub process (cleared on cancel/consume paths here). */
    private readonly scheduledMatureNotifiedLocalIds = new Set<string>()
    private readonly activeIndeterminateRetries = new Set<string>()
    private readonly activeDeliverNow = new Set<string>()
    /** (session:localId) keys with a cancel probe in flight; deliver-now defers on them. */
    private readonly activeCancels = new Set<string>()
    /** Ack budget for the forced retry emit: must cover the CLI's preparation reuse gate. */
    private static readonly FORCED_RETRY_ACK_TIMEOUT_MS = 5000
    /** In-flight deliver-now promises, keyed by (session:localId); a racing cancel awaits them. */
    private readonly inFlightDeliverNow = new Map<string, Promise<unknown>>()
    /**
     * Per-session send chain used while input translation is on, so a slow
     * translation cannot let a later prompt overtake an earlier one.
     */
    private readonly translationSendChains = new Map<string, Promise<unknown>>()

    constructor(
        private readonly store: Store,
        private readonly io: Server,
        private readonly publisher: EventPublisher,
        private readonly onSessionActivity?: (sessionId: string, updatedAt: number) => void,
        private readonly inputTranslation?: InputTranslationService,
        /** Hub-wide `translateInputByDefault`, used when a session has no explicit choice. */
        private readonly readTranslateInputDefault?: () => Promise<boolean>
    ) {
    }

    private forgetScheduledMatureNotified(localIds: Iterable<string>): void {
        for (const localId of localIds) {
            this.scheduledMatureNotifiedLocalIds.delete(localId)
        }
    }

    private recordConsumedAcknowledgement(
        sessionId: string,
        localId: string,
    ): CancelQueuedMessageResult {
        const invokedAt = Date.now()
        this.store.messages.markMessagesInvoked(sessionId, [localId], invokedAt)
        this.publisher.emit({ type: 'messages-consumed', sessionId, localIds: [localId], invokedAt })
        const settled = this.store.messages.lookupQueuedMessage(sessionId, localId)
        return settled.status === 'invoked'
            ? settled
            : { status: 'cancelled', localId }
    }

    getMessages(sessionId: string, limit: number = 200): DecryptedMessage[] {
        const stored = this.store.messages.getMessages(sessionId, limit)
        return toVisibleDecryptedMessages(stored)
    }

    getMessageContext(sessionId: string, messageId: string): MessageContextResponse | null {
        const toolCallTarget = messageId.startsWith(TOOL_CALL_TARGET_PREFIX)
            ? messageId.slice(TOOL_CALL_TARGET_PREFIX.length).trim()
            : null
        const directTarget = this.store.messages.getMessageById(sessionId, messageId)
        const target = directTarget ?? (toolCallTarget
            ? findMessageByToolCallTarget(this.store.messages.getAllMessages(sessionId), toolCallTarget)
            : null)
        if (!target) {
            return null
        }
        const targetMessageId = target.id

        const targetPosition = messagePosition(target)
        const before = this.store.messages.getMessagesByPosition(
            sessionId,
            MESSAGE_CONTEXT_BEFORE_LIMIT,
            targetPosition
        )
        const snapshotHead = this.store.messages.getNewestMessagePosition(sessionId)
        const after = this.store.messages.getMessagesAfterPosition(
            sessionId,
            MESSAGE_CONTEXT_AFTER_LIMIT,
            targetPosition,
            snapshotHead ?? undefined
        )
        // Keep pending local prompts visible when a cold client opens a
        // historical result. They are intentionally out-of-band: pending
        // rows must not change the bounded context's pagination cursor.
        const queued = this.store.messages.getUninvokedLocalMessages(sessionId)
        const contextRows = [...new Map(
            [...before, target, ...after, ...queued].map((message) => [message.id, message])
        ).values()].sort((a, b) => comparePosition(messagePosition(a), messagePosition(b)))
        const oldest = before[0] ?? target
        const oldestPosition = messagePosition(oldest)

        return {
            messages: toVisibleDecryptedMessages(contextRows),
            targetMessageId,
            page: {
                epoch: this.store.messages.getMessageEpoch(sessionId),
                nextBeforeSeq: oldestPosition.seq,
                nextBeforeAt: oldestPosition.at,
                snapshotHeadSeq: snapshotHead?.seq ?? null,
                snapshotHeadAt: snapshotHead?.at ?? null,
                hasMore: this.store.messages.getMessagesByPosition(sessionId, 1, oldestPosition).length > 0
            }
        }
    }

    getQueuedState(sessionId: string, localIds: string[]): QueuedStateResponse {
        const states = this.store.messages.getLocalMessageStates(sessionId, localIds)
        const dispatchingLocalIds = states.filter(state => state.invokedAt === null && state.deliveryState === 'dispatching').map(state => state.localId)
        return {
            ...(dispatchingLocalIds.length ? { dispatchingLocalIds } : {}),
            queuedLocalIds: states
                .filter((state) => state.invokedAt === null && state.deliveryState !== 'indeterminate' && state.deliveryState !== 'dispatching')
                .map((state) => state.localId),
            indeterminateLocalIds: states
                .filter((state) => state.invokedAt === null && (state.deliveryState === 'indeterminate' || state.deliveryState === 'dispatching'))
                .map((state) => state.localId),
            invokedLocalMessages: states.flatMap((state) => state.invokedAt === null
                ? []
                : [{ localId: state.localId, invokedAt: state.invokedAt }])
        }
    }

    getSessionExport(
        sessionId: string,
        session: Session,
        options: { force?: boolean } = {}
    ): HapiSessionExportResult {
        const storedMessages = this.store.messages.getAllMessages(sessionId)
            .filter(isExportVisibleStoredMessage)
            .sort((a, b) => {
                const aAt = a.invokedAt ?? a.createdAt
                const bAt = b.invokedAt ?? b.createdAt
                return aAt !== bAt ? aAt - bAt : a.seq - b.seq
            })

        // Chronological ASC for archive readability (store list is DESC).
        const scratchlist = this.store.scratchlist.list(sessionId)
            .slice()
            .sort((a, b) => {
                if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
                return a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0
            })
            .map((row) => ({
                entryId: row.entryId,
                text: row.text,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
                attachments: row.attachments
            }))

        const exportedAt = Date.now()
        const estimatedBytes = estimateSessionExportBytes(session, exportedAt, storedMessages, scratchlist)
        if (estimatedBytes > SESSION_EXPORT_MAX_BYTES) {
            return {
                type: 'too-large',
                count: storedMessages.length,
                estimatedBytes,
                maxBytes: SESSION_EXPORT_MAX_BYTES
            }
        }

        if (!options.force && storedMessages.length > SESSION_EXPORT_MESSAGE_LIMIT) {
            return {
                type: 'warning',
                count: storedMessages.length,
                limit: SESSION_EXPORT_MESSAGE_LIMIT,
                estimatedBytes
            }
        }

        return {
            type: 'success',
            payload: {
                schemaVersion: HAPI_SESSION_EXPORT_SCHEMA_VERSION,
                exportedAt,
                session,
                messages: storedMessages.map(toDecryptedMessage),
                scratchlist
            }
        }
    }

    getMessagesPage(
        sessionId: string,
        options: {
            limit: number
            before?: MessagePosition | null
            after?: MessagePosition | null
            until?: MessagePosition | null
            epoch?: number | null
        }
    ): MessagesResponse {
        const epoch = this.store.messages.getMessageEpoch(sessionId)
        if (options.after) {
            if (options.epoch !== undefined && options.epoch !== null && options.epoch !== epoch) {
                return this.getLatestOrBeforeMessagesPage(sessionId, options.limit, null, epoch, true)
            }
            return this.getAfterMessagesPage(
                sessionId,
                options.limit,
                options.after,
                options.until ?? null,
                epoch
            )
        }
        return this.getLatestOrBeforeMessagesPage(
            sessionId,
            options.limit,
            options.before ?? null,
            epoch,
            false
        )
    }

    private getLatestOrBeforeMessagesPage(
        sessionId: string,
        limit: number,
        requestedBefore: MessagePosition | null,
        epoch: number,
        reset: boolean
    ): MessagesResponse {
        const direction = requestedBefore ? 'before' as const : 'latest' as const
        const snapshotHead = this.store.messages.getNewestMessagePosition(sessionId)
        let before = requestedBefore ?? undefined
        let pageRows = this.store.messages.getMessagesByPosition(sessionId, limit, requestedBefore ?? undefined)

        // Latest-page request (no cursor): also include uninvoked local user messages
        // out-of-band, so refresh / secondary clients can still see queued rows even
        // when their position key (createdAt) places them outside the latest page.
        // The cursor stays anchored to pageRows so out-of-band rows don't affect
        // pagination of older pages.
        let queuedRows = requestedBefore === null
            ? this.store.messages.getUninvokedLocalMessages(sessionId)
            : []

        let byId = new Map<string, typeof pageRows[number]>()
        for (const row of pageRows) byId.set(row.id, row)
        for (const row of queuedRows) byId.set(row.id, row)

        let stored = [...byId.values()].sort((a, b) => {
            const at = (a.invokedAt ?? a.createdAt) - (b.invokedAt ?? b.createdAt)
            return at !== 0 ? at : a.seq - b.seq
        })

        let messages = toVisibleDecryptedMessages(stored)

        // The cursor is the oldest row in the actual position-ordered page (pageRows[0]).
        // Out-of-band queued rows are not part of the cursor — they are pinned to
        // every latest-page response.
        let oldest = pageRows[0] ?? null
        let oldestSeq: number | null = oldest?.seq ?? null
        let oldestPositionAt: number | null = oldest
            ? oldest.invokedAt ?? oldest.createdAt
            : null

        let hasMore = oldestSeq !== null && oldestPositionAt !== null
            && this.store.messages.getMessagesByPosition(
                sessionId,
                1,
                { at: oldestPositionAt, seq: oldestSeq }
            ).length > 0

        while (messages.length === 0 && hasMore && oldestSeq !== null && oldestPositionAt !== null) {
            before = { at: oldestPositionAt, seq: oldestSeq }
            pageRows = this.store.messages.getMessagesByPosition(sessionId, limit, before)
            queuedRows = []

            byId = new Map<string, typeof pageRows[number]>()
            for (const row of pageRows) byId.set(row.id, row)
            for (const row of queuedRows) byId.set(row.id, row)

            stored = [...byId.values()].sort((a, b) => {
                const at = (a.invokedAt ?? a.createdAt) - (b.invokedAt ?? b.createdAt)
                return at !== 0 ? at : a.seq - b.seq
            })
            messages = toVisibleDecryptedMessages(stored)

            oldest = pageRows[0] ?? null
            oldestSeq = oldest?.seq ?? null
            oldestPositionAt = oldest
                ? oldest.invokedAt ?? oldest.createdAt
                : null
            hasMore = oldestSeq !== null && oldestPositionAt !== null
                && this.store.messages.getMessagesByPosition(
                    sessionId,
                    1,
                    { at: oldestPositionAt, seq: oldestSeq }
                ).length > 0
        }

        return {
            messages,
            page: {
                ...(direction === 'latest' ? { readThroughRevision: this.store.sessions.getSession(sessionId)?.contentRevision ?? 0 } : {}),
                direction,
                limit,
                epoch,
                reset,
                nextBeforeSeq: oldestSeq,
                nextBeforeAt: oldestPositionAt,
                nextAfterSeq: null,
                nextAfterAt: null,
                snapshotHeadSeq: snapshotHead?.seq ?? null,
                snapshotHeadAt: snapshotHead?.at ?? null,
                hasMore
            }
        }
    }

    private getAfterMessagesPage(
        sessionId: string,
        limit: number,
        after: MessagePosition,
        requestedUntil: MessagePosition | null,
        epoch: number
    ): MessagesResponse {
        const currentHead = this.store.messages.getNewestMessagePosition(sessionId)
        const snapshotHead = currentHead && requestedUntil
            ? (comparePosition(requestedUntil, currentHead) <= 0 ? requestedUntil : currentHead)
            : requestedUntil ?? currentHead

        const atCurrentHead = !currentHead || (snapshotHead !== null && comparePosition(snapshotHead, currentHead) === 0)
        const readThroughRevision = atCurrentHead ? this.store.sessions.getSession(sessionId)?.contentRevision ?? 0 : undefined
        if (!snapshotHead || comparePosition(snapshotHead, after) <= 0) {
            return {
                messages: [],
                page: {
                    readThroughRevision,
                    direction: 'after',
                    limit,
                    epoch,
                    reset: false,
                    nextBeforeSeq: null,
                    nextBeforeAt: null,
                    nextAfterSeq: after.seq,
                    nextAfterAt: after.at,
                    snapshotHeadSeq: snapshotHead?.seq ?? null,
                    snapshotHeadAt: snapshotHead?.at ?? null,
                    hasMore: false
                }
            }
        }

        const pageRows = this.store.messages.getMessagesAfterPosition(
            sessionId,
            limit,
            after,
            snapshotHead
        )
        const last = pageRows[pageRows.length - 1] ?? null
        const nextAfter = last ? messagePosition(last) : snapshotHead
        const hasMore = last !== null && comparePosition(nextAfter, snapshotHead) < 0

        return {
            messages: toVisibleDecryptedMessages(pageRows),
            page: {
                ...(!hasMore && readThroughRevision !== undefined ? { readThroughRevision } : {}),
                direction: 'after',
                limit,
                epoch,
                reset: false,
                nextBeforeSeq: null,
                nextBeforeAt: null,
                nextAfterSeq: nextAfter.seq,
                nextAfterAt: nextAfter.at,
                snapshotHeadSeq: snapshotHead.seq,
                snapshotHeadAt: snapshotHead.at,
                hasMore
            }
        }
    }

    /** CLI reconnect backfill — excludes future-scheduled rows so the runner does
     *  not consume them ahead of their scheduled_at.  See messages.ts:getDeliverableMessagesAfter. */
    getDeliverableMessagesAfter(sessionId: string, options: { afterSeq: number; limit: number; now: number }): DecryptedMessage[] {
        const stored = this.store.messages.getDeliverableMessagesAfter(
            sessionId,
            options.afterSeq,
            options.now,
            options.limit
        ).filter((message) => !this.activeDeliverNow.has(`${sessionId}:${message.localId}`))
        // Rows reserved by an in-flight deliver-now are excluded: the forced
        // copy owns delivery until it settles, and a reconnect backfill would
        // hand the runner a second copy it has not deduped.
        return stored.map((message) => ({
            id: message.id,
            seq: message.seq,
            localId: message.localId,
            content: contentForDeferredDelivery(message.content),
            createdAt: message.createdAt,
            invokedAt: message.invokedAt,
            scheduledAt: message.scheduledAt,
            ...(message.deliveryState ? { deliveryState: message.deliveryState } : {}),
            ...(message.deliveryPending ? { deliveryPending: true as const } : {})
        }))
    }

    /**
     * Cancel a queued message. Coordinates with deliver-now on the same
     * (session, localId): the two paths race on the CLI probe and the row,
     * so while a forced delivery is in flight the cancel defers (busy) and
     * vice versa — one action wins and the other can be retried afterwards.
     */
    async cancelQueuedMessage(
        sessionId: string,
        messageId: string
    ): Promise<CancelQueuedMessageResult> {
        const coordinationLookup = this.store.messages.lookupQueuedMessage(sessionId, messageId)
        const coordinationLocalId = 'localId' in coordinationLookup ? (coordinationLookup.localId ?? null) : null
        const coordinationCancellable = ['queued', 'dispatching', 'indeterminate'].includes(coordinationLookup.status)
        if (coordinationLocalId && coordinationCancellable) {
            const key = `${sessionId}:${coordinationLocalId}`
            const inFlight = this.inFlightDeliverNow.get(key)
            if (inFlight !== undefined) {
                // A deliver-now owns the row right now. Wait for it (bounded)
                // so this cancel resolves against the FINAL row state and the
                // caller — e.g. an Edit that cancels before resending — gets
                // the real outcome instead of a deferral it must retry.
                await Promise.race([
                    inFlight,
                    new Promise<void>(resolve => { const t = setTimeout(resolve, 7000); t.unref?.() })
                ]).catch(() => {})
            }
            if (this.activeDeliverNow.has(key)) {
                // Still in flight past the cap: refuse rather than race it.
                return { status: 'busy', localId: coordinationLocalId }
            }
            this.activeCancels.add(key)
            try {
                return await this.cancelQueuedMessageInner(sessionId, messageId)
            } finally {
                this.activeCancels.delete(key)
            }
        }
        return this.cancelQueuedMessageInner(sessionId, messageId)
    }

    private async cancelQueuedMessageInner(
        sessionId: string,
        messageId: string
    ): Promise<CancelQueuedMessageResult> {
        // Phase 1: look up the row WITHOUT deleting it.
        // This lets us ask the CLI first and only DELETE if the CLI confirms removal.
        const lookup = this.store.messages.lookupQueuedMessage(sessionId, messageId)

        if (lookup.status === 'absent') {
            // Row not found — already cancelled or wrong id.
            return { status: 'cancelled', localId: null }
        }

        if (lookup.status === 'invoked') {
            // DB row already has invoked_at — CLI consumed it before we arrived.
            // Return the full invoked row so the web client can restore authoritative
            // state (with correct invokedAt) instead of a stale queued snapshot.
            return lookup
        }

        // Phase 2: row is still queued. Ask the CLI whether it already shifted the item
        // (race window between collectBatch() shift and messages-consumed ack).
        const { localId, resolvedId, scheduledAt } = lookup
        const shared = (this.store.sessions.getSession(sessionId)?.metadata as Metadata | null)?.capabilities?.concurrentClients === true
        const connected = (this.io.of('/cli').adapter.rooms.get(`session:${sessionId}`)?.size ?? 0) > 0
        if (shared && localId && !connected && (scheduledAt === null || scheduledAt <= Date.now())) {
            // A shared worker keeps running through hub outages. Offline does
            // not mean its native queue is empty; never claim cancellation.
            if (localId) {
                this.store.messages.setMessagesDeliveryState(sessionId, [localId], 'indeterminate')
                this.publisher.emit({ type: 'messages-indeterminate', sessionId, localIds: [localId] })
            }
            return { status: 'busy', localId }
        }
        const isDispatching = lookup.status === 'dispatching'
        const isIndeterminate = lookup.status === 'indeterminate'

        if (!localId) {
            // No localId — row exists but has no cancel path; treat as cancelled.
            this.store.messages.deleteQueuedMessageById(sessionId, resolvedId)
            this.publisher.emit({ type: 'message-cancelled', sessionId, messageId })
            return { status: 'cancelled', localId: null }
        }

        // A live dispatch is not cancellable by timeout. Convert it to the
        // durable unknown state and require a second explicit resolution.
        if (isDispatching) {
            const ackResult = (await this.requestCliCancelAck(sessionId, localId, messageId, 500)).result
            if (ackResult === 'consumed') {
                return this.recordConsumedAcknowledgement(sessionId, localId)
            }
            // The native request may have reached the agent while the cancel
            // round-trip was pending. Never delete a live dispatch; hold it as
            // unknown and let the user explicitly retry or discard afterwards.
            const changed = this.store.messages.setMessagesDeliveryState(sessionId, [localId], 'indeterminate')
            if (changed === 0) {
                const settled = this.store.messages.lookupQueuedMessage(sessionId, resolvedId)
                if (settled.status === 'invoked') return settled
                if (settled.status === 'absent') return { status: 'cancelled', localId }
            } else {
                this.publisher.emit({ type: 'messages-indeterminate', sessionId, localIds: [localId] })
            }
            return { status: 'busy', localId }
        }

        // An indeterminate steer is never converted to invoked by a cancel
        // timeout. Explicit cancel resolves it by discarding the durable row;
        // an online CLI still gets a chance to remove its held reservation.
        if (isIndeterminate) {
            const roomName = `session:${sessionId}`
            const cliCount = this.io.of('/cli').adapter.rooms.get(roomName)?.size ?? 0
            const ackResult = cliCount > 0
                ? (await this.requestCliCancelAck(sessionId, localId, messageId, 500)).result
                : 'timeout' as const
            if (ackResult === 'consumed') {
                return this.recordConsumedAcknowledgement(sessionId, localId)
            }
            if (ackResult === 'in-flight' || ackResult === 'indeterminate' || (ackResult === 'timeout' && cliCount > 0)
                || (shared && ackResult !== 'removed')) {
                return { status: 'busy', localId }
            }
            this.store.messages.deleteQueuedMessageById(sessionId, resolvedId)
            const recheck = this.store.messages.lookupQueuedMessage(sessionId, resolvedId)
            if (recheck.status === 'invoked') {
                // The steer won the race while the cancel ACK was in flight;
                // never broadcast cancellation over a delivered row.
                return recheck
            }
            if (recheck.status !== 'absent') {
                return { status: 'busy', localId }
            }
            this.publisher.emit({ type: 'message-cancelled', sessionId, messageId, localId })
            return { status: 'cancelled', localId }
        }

        // Phase 2b: future-scheduled messages were never emitted to the CLI, so they
        // are not in the CLI's in-memory queue. Asking the CLI whether it can remove
        // the item would always return 'not-found', forcing an unnecessary
        // indeterminate state. Short-circuit: delete the row directly without a CLI
        // ack round-trip.
        //
        // Single event loop turn: the scheduledAt > now check and the
        // deleteQueuedMessageById call execute atomically with no await between
        // them, so the offline-CLI path's re-check pattern is unnecessary here.
        // The offline path needs the re-check because it awaits the
        // markInvoked between the lookup and the delete.
        const now = Date.now()
        if (scheduledAt !== null && scheduledAt > now) {
            this.store.messages.deleteQueuedMessageById(sessionId, resolvedId)
            this.forgetScheduledMatureNotified([localId])
            this.publisher.emit({
                type: 'message-cancelled',
                sessionId,
                messageId,
                localId,
            })
            return { status: 'cancelled', localId }
        }

        // Phase 2a: if no CLI socket is currently in the session room, the CLI is
        // offline and there is nobody to ack with.  Delete the row immediately so a
        // later CLI reconnect cannot pick it up via seq-backfill and re-enqueue the
        // cancelled message.
        //
        // TOCTOU note: deleteQueuedMessageById already has an invoked_at IS NULL guard,
        // so if a CLI socket joins between the cliCount read and the DELETE and wins the
        // race by calling markMessagesInvoked first, the DELETE becomes a no-op.
        // We re-read the row after the delete to detect that case and handle it exactly
        // like Race-B (ack returned removed:false).
        const roomName = `session:${sessionId}`
        const cliCount = this.io.of('/cli').adapter.rooms.get(roomName)?.size ?? 0
        if (cliCount === 0) {
            this.store.messages.deleteQueuedMessageById(sessionId, resolvedId)
            // Re-check: if CLI joined and invoked the message between our cliCount read
            // and the DELETE, the delete was a no-op and the row now has invoked_at set.
            const recheck = this.store.messages.lookupQueuedMessage(sessionId, resolvedId)
            if (recheck.status === 'invoked') {
                // CLI beat us — treat identically to Race-B (ack returned not-found).
                this.forgetScheduledMatureNotified([localId])
                this.publisher.emit({
                    type: 'messages-consumed',
                    sessionId,
                    localIds: [localId],
                    invokedAt: recheck.message.invokedAt!,
                })
                return recheck
            }
            // Row is gone (absent) — clean cancel.
            this.forgetScheduledMatureNotified([localId])
            this.publisher.emit({
                type: 'message-cancelled',
                sessionId,
                messageId,
                localId,
            })
            return { status: 'cancelled', localId }
        }

        const ackResult = (await this.requestCliCancelAck(sessionId, localId, messageId, 500)).result

        if (ackResult === 'consumed') {
            return this.recordConsumedAcknowledgement(sessionId, localId)
        }
        if (ackResult === 'in-flight' || ackResult === 'indeterminate') {
            // The row is inside an async steer (mid-turn delivery): it can
            // neither be removed nor stamped invoked — the steer's eventual
            // accept/reject decides. Report busy so the caller keeps the row.
            return { status: 'busy', localId }
        }

        if (ackResult === 'not-found' || ackResult === 'timeout') {
            // Neither outcome proves the model consumed the message. The CLI may have
            // reserved it, disconnected, or simply missed the request. Hold the durable
            // row out of automatic replay until a positive consumed ACK arrives or the
            // user explicitly retries/discards it.
            const changed = this.store.messages.setMessagesDeliveryState(sessionId, [localId], 'indeterminate')
            if (changed === 0) {
                const settled = this.store.messages.lookupQueuedMessage(sessionId, resolvedId)
                if (settled.status === 'invoked') return settled
                if (settled.status === 'absent') return { status: 'cancelled', localId }
            } else {
                this.publisher.emit({ type: 'messages-indeterminate', sessionId, localIds: [localId] })
            }
            return { status: 'busy', localId }
        }

        // Phase 3: CLI confirmed removal.  Now DELETE the DB row and broadcast SSE.
        const deleted = this.store.messages.deleteQueuedMessageById(sessionId, resolvedId)
        if (!deleted) {
            // A consumption ACK can win while the cancel RPC is outstanding.
            // Never broadcast a cancellation over an already-invoked row.
            const settled = this.store.messages.getMessageById(sessionId, resolvedId)
            if (settled && settled.invokedAt === null) return { status: 'busy', localId }
            this.forgetScheduledMatureNotified([localId])
            return settled ? { status: 'invoked', message: settled } : { status: 'cancelled', localId: null }
        }
        this.forgetScheduledMatureNotified([localId])
        this.publisher.emit({
            type: 'message-cancelled',
            sessionId,
            messageId
        })

        return { status: 'cancelled', localId }
    }

    async retryIndeterminateMessage(
        sessionId: string,
        messageId: string
    ): Promise<RetryIndeterminateMessageResult> {
        const lookup = this.store.messages.lookupQueuedMessage(sessionId, messageId)
        if (lookup.status === 'absent') return { status: 'not-found' }
        if (lookup.status === 'invoked') {
            return {
                status: 'invoked',
                message: toDecryptedMessage(lookup.message)
            }
        }
        if (lookup.status === 'queued') {
            return { status: 'already-queued', localId: lookup.localId }
        }
        if (!lookup.localId) return { status: 'not-found' }
        const retryKey = `${sessionId}:${lookup.localId}`
        if (this.activeIndeterminateRetries.has(retryKey)) {
            return { status: 'retry-unavailable', localId: lookup.localId }
        }
        this.activeIndeterminateRetries.add(retryKey)

        try {
        const roomName = `session:${sessionId}`
        const cliCount = this.io.of('/cli').adapter.rooms.get(roomName)?.size ?? 0
        if (this.store.isOpenCodeClearDeliveryGated(sessionId) || cliCount !== 1) {
            return { status: 'retry-unavailable', localId: lookup.localId }
        }

        const cancelResult = (await this.requestCliCancelAck(sessionId, lookup.localId, messageId, 500)).result
        if (cancelResult === 'consumed') {
            const settled = this.recordConsumedAcknowledgement(sessionId, lookup.localId)
            return settled.status === 'invoked'
                ? { status: 'invoked', message: toDecryptedMessage(settled.message) }
                : { status: 'not-found' }
        }
        if (cancelResult === 'in-flight' || cancelResult === 'timeout') {
            return { status: 'retry-unavailable', localId: lookup.localId }
        }
        if ((this.store.sessions.getSession(sessionId)?.metadata as Metadata | null)?.capabilities?.concurrentClients
            && cancelResult !== 'removed') {
            return { status: 'retry-unavailable', localId: lookup.localId }
        }
        const refreshed = this.store.messages.lookupQueuedMessage(sessionId, messageId)
        if (refreshed.status === 'invoked') {
            return { status: 'invoked', message: toDecryptedMessage(refreshed.message) }
        }
        if (refreshed.status === 'absent') return { status: 'not-found' }
        if (refreshed.status === 'dispatching') {
            const changed = this.store.messages.setMessagesDeliveryState(sessionId, [lookup.localId], 'indeterminate')
            if (changed === 0) return { status: 'retry-unavailable', localId: lookup.localId }
        }

        const message = this.store.messages.claimIndeterminateMessage(sessionId, messageId)
        if (!message || !message.localId) return { status: 'not-found' }

        const update = {
            id: message.id,
            seq: message.seq,
            createdAt: message.createdAt,
            body: {
                t: 'retry-queued-message' as const,
                sid: sessionId,
                messageId: message.id,
                localId: message.localId,
                message: {
                    id: message.id,
                    seq: message.seq,
                    createdAt: message.createdAt,
                    localId: message.localId,
                    content: contentForDeferredDelivery(message.content)
                }
            }
        }
        const room = this.io.of('/cli').to(roomName)
        const accepted = await new Promise<boolean>((resolve) => {
            // Same admission budget as deliver-now: the CLI's preparation
            // reuse gate applies to this forced retry too and can outlast the
            // probe round-trip.
            room.timeout(MessageService.FORCED_RETRY_ACK_TIMEOUT_MS).emit(
                'update',
                update,
                (_err: Error | null, responses: Array<{ accepted?: boolean }>) => {
                    resolve(responses?.some((response) => response.accepted === true) ?? false)
                }
            )
        })
        if (!accepted) {
            this.store.messages.setMessagesDeliveryState(sessionId, [message.localId], 'indeterminate')
            this.publisher.emit({ type: 'messages-indeterminate', sessionId, localIds: [message.localId] })
            return { status: 'retry-unavailable', localId: message.localId }
        }
        const requeued = this.store.messages.setMessagesDeliveryState(sessionId, [message.localId], 'queued')
        if (requeued === 0) {
            const settled = this.store.messages.lookupQueuedMessage(sessionId, message.id)
            if (settled.status === 'invoked') return { status: 'invoked', message: toDecryptedMessage(settled.message) }
            return { status: 'retry-unavailable', localId: message.localId }
        }
        this.publisher.emit({ type: 'messages-requeued', sessionId, localIds: [message.localId] })
        return { status: 'retried', localId: message.localId }
        } finally {
            this.activeIndeterminateRetries.delete(retryKey)
        }
    }

    /**
     * Explicit "send now" for a queued row (the queued bar's ↑ affordance).
     *
     * Recovery path for rows stranded by an abort: the hub's session-alive
     * replay of the still-queued row is dropped by the CLI's message-id dedup,
     * so the row can hang with invoked_at NULL until the end-of-session sweep
     * discards it unread — a hub-side recovery gap that is independent of how
     * each flavor manages its in-memory queue around aborts. This mirrors
     * retryIndeterminateMessage's CLI round-trip — a cancel-ack to release any
     * stale in-memory copy, then a force 'retry-queued-message' emit that
     * bypasses the dedup — but keeps the row in the 'queued' delivery state
     * throughout: the CLI consumes it into a fresh turn and stamps invoked_at
     * through the normal messages-consumed ack. Claude-flavor sessions keep
     * their in-memory copy across aborts; there the cancel-ack removes it and
     * the re-emit re-accepts it, so the click is still a no-op reorder at worst.
     *
     * Shared-native sessions (capabilities.concurrentClients) multiplex
     * several clients over one worker, so a cancel-ack here could disrupt a
     * turn another client is running. They are rejected up front, before any
     * probe leaves the hub.
     *
     * Every non-invoked outcome leaves the row exactly as it was; concurrent
     * clicks are serialized by the activeDeliverNow guard on top of the web
     * client's queued-operation mutex.
     */
    async deliverQueuedMessageNow(
        sessionId: string,
        messageId: string
    ): Promise<DeliverQueuedMessageNowResult> {
        const lookup = this.store.messages.lookupQueuedMessage(sessionId, messageId)
        if (lookup.status === 'absent') return { status: 'not-found' }
        if (lookup.status === 'invoked') {
            return { status: 'invoked', message: toDecryptedMessage(lookup.message) }
        }
        if (!lookup.localId) return { status: 'not-found' }
        if ((this.store.sessions.getSession(sessionId)?.metadata as Metadata | null)?.capabilities?.concurrentClients) {
            // Shared-native sessions multiplex several clients over one worker;
            // the cancel-ack probe could disrupt a turn another client is
            // running, so reject before anything leaves the hub.
            return { status: 'unavailable', localId: lookup.localId }
        }
        if (lookup.status !== 'queued') {
            // dispatching / indeterminate rows are not deliverable through this
            // path; indeterminate rows already own the retry affordance.
            return { status: 'unavailable', localId: lookup.localId }
        }
        if (lookup.scheduledAt != null && lookup.scheduledAt > Date.now()) {
            // Future-scheduled rows mature through the scheduler tick, the same
            // rule steer enforces.
            return { status: 'scheduled', localId: lookup.localId }
        }
        const deliverKey = `${sessionId}:${lookup.localId}`
        if (this.activeDeliverNow.has(deliverKey) || this.activeCancels.has(deliverKey)) {
            return { status: 'busy', localId: lookup.localId }
        }
        this.activeDeliverNow.add(deliverKey)
        // Register the in-flight promise BEFORE running: a cancel racing this
        // delivery awaits it (bounded) and then resolves against the final
        // row state instead of a deferral.
        const admit = this.deliverQueuedMessageNowAdmit(sessionId, messageId)
        this.inFlightDeliverNow.set(deliverKey, admit)
        try {
            return await admit
        } finally {
            this.activeDeliverNow.delete(deliverKey)
            this.inFlightDeliverNow.delete(deliverKey)
        }
    }

    private async deliverQueuedMessageNowAdmit(
        sessionId: string,
        messageId: string
    ): Promise<DeliverQueuedMessageNowResult> {
        // Fresh lookup: the shell only reserved the key; the row must still be
        // deliverable at admission time.
        const lookup = this.store.messages.lookupQueuedMessage(sessionId, messageId)
        if (lookup.status === 'absent') return { status: 'not-found' }
        if (lookup.status === 'invoked') {
            return { status: 'invoked', message: toDecryptedMessage(lookup.message) }
        }
        if (!lookup.localId) return { status: 'not-found' }
        if (lookup.status !== 'queued') {
            return { status: 'unavailable', localId: lookup.localId }
        }
        try {

            const roomName = `session:${sessionId}`
            const cliCount = this.io.of('/cli').adapter.rooms.get(roomName)?.size ?? 0
            if (this.store.isOpenCodeClearDeliveryGated(sessionId) || cliCount !== 1) {
                return { status: 'unavailable', localId: lookup.localId }
            }
            // Ordering guard: an OpenCode /clear or /compact is a queue
            // transition the runner's release path owns — Send-now never
            // force-delivers one, and while a clear is queued EVERY row is
            // refused (a prompt queued before it would be re-enqueued behind
            // the runner's isolated clear batch, silently crossing the
            // boundary). The matchers mirror the runner's
            // resolveOpencodeSlashCommand (case-insensitive, leading
            // whitespace, trailing arguments); future-scheduled rows leave
            // the boundary until they mature. Re-checked after the probe: a
            // clear can arrive while it is in flight.
            const openCodeBoundaryRefuses = (): boolean => {
                const flavor = (this.store.sessions.getSession(sessionId)?.metadata as Metadata | null)?.flavor
                if (flavor !== 'opencode') return false
                const isSpecialRow = (row: { content: unknown }, pattern: RegExp) => {
                    const content = row.content as { role?: unknown; content?: { type?: unknown; text?: unknown } } | null
                    return content?.role === 'user' && content.content?.type === 'text'
                        && pattern.test(String(content.content.text ?? ''))
                }
                const queuedRows = this.store.messages.getUninvokedLocalMessages(sessionId, { deliverableOnly: true })
                const targetRow = queuedRows.find((row) => row.id === lookup.resolvedId)
                if (targetRow !== undefined && (isSpecialRow(targetRow, /^\s*\/clear(?:\s|$)/i) || isSpecialRow(targetRow, /^\s*\/compact(?:\s|$)/i))) {
                    return true
                }
                // Bare /status is a runner-handled query that never occupies
                // the FIFO; it must not block FIFO recovery behind it.
                const isStatusRow = (row: { content: unknown }) => {
                    const content = row.content as { role?: unknown; content?: { type?: unknown; text?: unknown } } | null
                    return content?.role === 'user' && content.content?.type === 'text'
                        && /^\s*\/status(?:\s|$)/i.test(String(content.content.text ?? ''))
                }
                const boundaryRows = queuedRows.filter((row) => (row.scheduledAt == null || row.scheduledAt <= Date.now())
                    && !isStatusRow(row))
                if (boundaryRows.some((row) => isSpecialRow(row, /^\s*\/clear(?:\s|$)/i))) {
                    return true
                }
                // FIFO through forced admission: the target must be the first
                // mature deliverable row. Force-delivering a later prompt
                // would run it ahead of everything still queued before it.
                const targetIndex = boundaryRows.findIndex((row) => row.id === lookup.resolvedId)
                return targetIndex > 0
            }
            if (openCodeBoundaryRefuses()) {
                return { status: 'unavailable', localId: lookup.localId }
            }

            const probe = await this.requestCliCancelAck(sessionId, lookup.localId, messageId, 500)
            const cancelResult = probe.result
            if (cancelResult === 'consumed') {
                const settled = this.recordConsumedAcknowledgement(sessionId, lookup.localId)
                return settled.status === 'invoked'
                    ? { status: 'invoked', message: toDecryptedMessage(settled.message) }
                    : { status: 'not-found' }
            }
            if (cancelResult === 'in-flight' || cancelResult === 'timeout' || cancelResult === 'indeterminate') {
                return { status: 'unavailable', localId: lookup.localId }
            }
            const refreshed = this.store.messages.lookupQueuedMessage(sessionId, messageId)
            if (refreshed.status === 'invoked') {
                return { status: 'invoked', message: toDecryptedMessage(refreshed.message) }
            }
            if (refreshed.status === 'absent') return { status: 'not-found' }
            if (refreshed.status !== 'queued') {
                return { status: 'unavailable', localId: lookup.localId }
            }
            if (openCodeBoundaryRefuses()) {
                // A clear (or compact) matured or arrived while the probe was
                // in flight; the pre-probe snapshot is stale.
                return { status: 'unavailable', localId: lookup.localId }
            }
            const message = this.store.messages.getMessageById(sessionId, lookup.resolvedId)
            if (!message || !message.localId) return { status: 'not-found' }

            const update = {
                id: message.id,
                seq: message.seq,
                createdAt: message.createdAt,
                body: {
                    t: 'retry-queued-message' as const,
                    sid: sessionId,
                    messageId: message.id,
                    localId: message.localId,
                    message: {
                        id: message.id,
                        seq: message.seq,
                        createdAt: message.createdAt,
                        localId: message.localId,
                        content: contentForDeferredDelivery(message.content)
                    }
                }
            }
            // Bind the forced retry to the same server-selected socket the
            // per-socket probe cleared, and require it to STILL be the room's
            // sole member: membership can change between the two emits, and a
            // second runner joining means multi-client semantics the probe
            // never validated. Either way, nothing is emitted.
            const soleMemberIs = (socketId: string): boolean => {
                const members = this.io.of('/cli').adapter.rooms.get(roomName)
                return members?.size === 1 && members.has(socketId)
            }
            if (probe.responderId === null || !soleMemberIs(probe.responderId)) {
                return { status: 'unavailable', localId: lookup.localId }
            }
            const room = this.io.of('/cli').to(probe.responderId)
            const accepted = await new Promise<boolean>((resolve) => {
                // The CLI's reuse gate can wait out asynchronous preparation
                // (image reads, command discovery) that easily outlasts the
                // probe round-trip; timing out here while the runner still
                // dispatches afterwards would misreport the row as
                // unavailable and invite a duplicate delivery.
                room.timeout(MessageService.FORCED_RETRY_ACK_TIMEOUT_MS).emit(
                    'update',
                    update,
                    (_err: Error | null, responses: Array<{ accepted?: boolean }>) => {
                        resolve(responses?.some((response) => response.accepted === true) ?? false)
                    }
                )
            })
            if (!accepted) {
                // The row was safely queued before this call; keep it that way
                // rather than degrading it to indeterminate.
                return { status: 'unavailable', localId: lookup.localId }
            }
            if (probe.responderId === null || !soleMemberIs(probe.responderId)) {
                // The sole-member invariant broke between the emit and the
                // admission. Best-effort rollback of the copy the probe-cleared
                // socket just admitted (the cancel fan-out also reaches any
                // copy a joining runner replayed), so the row cannot execute
                // twice; the caller sees the row as still queued.
                void this.requestCliCancelAck(sessionId, lookup.localId, messageId, 500)
                return { status: 'unavailable', localId: lookup.localId }
            }
            // Admission stamps the row dispatching: until the CLI's
            // messages-consumed ack lands, a second Send-now, the reconnect
            // backfill, and the scheduled tick all see a non-queued row and
            // refuse — the admitted copy is the only one in flight.
            this.store.messages.setMessagesDeliveryState(sessionId, [message.localId], 'dispatching')
            return { status: 'delivered', localId: message.localId }
        
        } finally {
            // Reservation release lives in the shell.
        }
    }

    /**
     * Ask the CLI (via socket.io ack) whether it removed the in-memory queue item.
     * Returns 'removed', 'not-found', or 'timeout'.
     *
     * Re-uses the existing 'update' event channel with a cancel-queued-message body,
     * matching the ack pattern already used by rpcGateway
     * (socket.timeout(ms).emitWithAck / BroadcastOperator.timeout(ms).emit + ack cb).
     *
     * The probe is emitted per socket (not broadcast to the room) so the
     * SERVER records which socket answered — deliver-now binds its forced
     * retry to that server-selected socket. A client-reported socketId in
     * the ack is never trusted for targeting; the aggregation precedence is
     * unchanged (an explicit in-flight/consumed report from any socket
     * dominates a removed from another, so a stale duplicate socket cannot
     * orphan an executing message).
     */
    private async requestCliCancelAck(
        sessionId: string,
        localId: string,
        messageId: string,
        timeoutMs: number
    ): Promise<{ result: 'removed' | 'in-flight' | 'indeterminate' | 'consumed' | 'not-found' | 'timeout'; responderId: string | null }> {
        const roomName = `session:${sessionId}`
        const socketIds = [...(this.io.of('/cli').adapter.rooms.get(roomName) ?? [])]
        if (socketIds.length === 0) {
            return { result: 'timeout', responderId: null }
        }
        type Ack = { removed?: boolean; inFlight?: boolean; indeterminate?: boolean; consumed?: boolean }
        const answered = await Promise.all(socketIds.map((socketId: string) => new Promise<{ socketId: string; ack: Ack } | null>((resolve) => {
            this.io.of('/cli').to(socketId).timeout(timeoutMs).emit(
                'update',
                {
                    id: randomUUID(),
                    seq: 0,
                    createdAt: Date.now(),
                    body: {
                        t: 'cancel-queued-message' as const,
                        sid: sessionId,
                        messageId,
                        localId
                    }
                },
                (err: Error | null, responses: Array<Ack>) => {
                    // Check responses before err: in a reconnect overlap or any room with
                    // multiple CLI sockets, Socket.IO may set err (one socket timed out)
                    // while still delivering successful responses from the sockets that did
                    // ack. An explicit in-flight report dominates: one socket may be
                    // dispatching the steer while a stale duplicate socket reports
                    // removed — deleting the row then would orphan the executing message.
                    const ack = responses?.[0]
                    if (ack === undefined) {
                        resolve(null)
                        return
                    }
                    resolve({ socketId, ack })
                }
            )
        })))
        const responses = answered.filter((entry): entry is { socketId: string; ack: Ack } => entry !== null)
        const responderId = responses.length > 0 ? responses[0]!.socketId : null
        if (responses.some((r) => r.ack.consumed === true)) {
            return { result: 'consumed', responderId }
        }
        if (responses.some((r) => r.ack.indeterminate === true)) {
            return { result: 'indeterminate', responderId }
        }
        if (responses.some((r) => r.ack.inFlight === true)) {
            return { result: 'in-flight', responderId }
        }
        if (responses.some((r) => r.ack.removed === true)) {
            return { result: 'removed', responderId }
        }
        if (responses.length < socketIds.length) {
            // At least one probed socket failed to answer within the timeout.
            return { result: 'timeout', responderId }
        }
        return { result: 'not-found', responderId }
    }

    async sendMessage(
        sessionId: string,
        payload: {
            text: string
            localId?: string | null
            attachments?: AttachmentMetadata[]
            sentFrom?: 'telegram-bot' | 'webapp' | 'hapi-system'
            scheduledAt?: number | null
            deliveryMode?: MessageDeliveryMode
        }
    ): Promise<{ actualSessionId: string; createdAt: number; inserted: boolean }> {
        const metadata = this.store.sessions.getSession(sessionId)?.metadata
        // An explicit per-session choice wins; otherwise the hub-wide default
        // decides (read inside the chain so it cannot reorder prompts).
        const explicit = isObject(metadata) && typeof metadata.translateInput === 'boolean'
            ? metadata.translateInput
            : undefined
        const mayTranslate = explicit
            ?? (this.inputTranslation?.available === true && this.readTranslateInputDefault !== undefined)
        if (!mayTranslate && !this.translationSendChains.has(sessionId)) {
            return await this.sendMessageNow(sessionId, payload)
        }

        const previous = this.translationSendChains.get(sessionId) ?? Promise.resolve()
        const run = previous.catch(() => undefined).then(async () => {
            const translateInput = explicit ?? (mayTranslate && await this.resolveTranslateInputDefault())
            const translation = translateInput && this.shouldTranslate(payload)
                ? await this.inputTranslation!.translate(payload.text, payload.localId ? `${sessionId}:${payload.localId}` : null)
                : null
            return await this.sendMessageNow(
                sessionId,
                translation?.translated ? { ...payload, text: translation.text } : payload,
                translation?.translated
                    ? { translatedFrom: translation.original }
                    : translation?.reason !== undefined ? { translationFailed: true } : undefined
            )
        })
        this.translationSendChains.set(sessionId, run)
        try {
            return await run
        } finally {
            if (this.translationSendChains.get(sessionId) === run) {
                this.translationSendChains.delete(sessionId)
            }
        }
    }

    private async resolveTranslateInputDefault(): Promise<boolean> {
        try {
            return (await this.readTranslateInputDefault?.()) === true
        } catch {
            return false
        }
    }

    /** Only human-authored prompts are translated; peer pings and system rows pass through. */
    private shouldTranslate(payload: { text: string; localId?: string | null; sentFrom?: string }): boolean {
        if (!this.inputTranslation?.available) return false
        const sentFrom = payload.sentFrom ?? 'webapp'
        if (sentFrom !== 'webapp' && sentFrom !== 'telegram-bot') return false
        if (payload.localId?.startsWith(PEER_MESSAGE_LOCAL_ID_PREFIX)) return false
        return payload.text.trim().length > 0
    }

    private async sendMessageNow(
        sessionId: string,
        payload: {
            text: string
            localId?: string | null
            attachments?: AttachmentMetadata[]
            sentFrom?: 'telegram-bot' | 'webapp' | 'hapi-system'
            scheduledAt?: number | null
            deliveryMode?: MessageDeliveryMode
        },
        translation?: { translatedFrom: string } | { translationFailed: true }
    ): Promise<{ actualSessionId: string; createdAt: number; inserted: boolean }> {
        // Defence-in-depth invariant for non-REST callers (Telegram bot, MCP,
        // internal callers).  Attachment paths live under the CLI session's
        // upload directory which `cleanupUploadDir` purges on session end; a
        // mature scheduled emit after the CLI exits would dereference deleted
        // files via the @path attachment formatter.  REST already rejects this
        // combination at the Zod layer, but enforcing it here keeps the rule in
        // one structural place — same pattern as `addMessage`'s scheduledAt +
        // !localId throw.
        if (payload.scheduledAt != null && (payload.attachments?.length ?? 0) > 0) {
            throw new Error('sendMessage: scheduled messages with attachments are not supported')
        }

        const sentFrom = payload.sentFrom ?? 'webapp'
        const deliveryMode = getNormalizedDeliveryMode(
            this.store.sessions.getSession(sessionId)?.metadata,
            payload.deliveryMode,
            payload.scheduledAt
        )

        const content = {
            role: 'user',
            content: {
                type: 'text',
                text: payload.text,
                attachments: payload.attachments
            },
            meta: {
                sentFrom,
                deliveryMode,
                // `translatedFrom`: what the user typed; `content.text` holds the English
                // sent to the agent. `translationFailed`: the provider failed, so the
                // original text was sent as-is.
                ...translation
            }
        }

        // Every user message needs an identity: agents echo the turn back under
        // it (Shared Codex clientUserMessageId), and (session, localId) is the
        // only dedupe key. A sender that omits one gets a hub-minted id.
        const inserted = this.store.addMessageForCurrentSession(
            sessionId,
            content,
            payload.localId ?? randomUUID(),
            payload.scheduledAt ?? null
        )
        const actualSessionId = inserted.sessionId
        const msg = inserted.message
        // A duplicate localId is an idempotent retry, not proof that the
        // original Pi turn still exists. Its stored row may retain steer
        // provenance from a POST whose response was lost, so deliver the
        // duplicate through the same turn-safe deferred view as reconnect.
        const cliContent = inserted.inserted
            ? msg.content
            : contentForDeferredDelivery(msg.content)
        const shouldEmitToCli = msg.deliveryState !== 'indeterminate'
        this.onSessionActivity?.(actualSessionId, msg.createdAt)

        // Only emit to CLI if the message is not scheduled for the future.
        // Mature or non-scheduled messages go through immediately; future scheduled
        // messages wait for the 5-second tick in releaseMatureScheduledMessages.
        // Re-measure Date.now() after addMessage to avoid a TOCTOU window where
        // the pre-insert `now` capture could misclassify a borderline scheduledAt
        // as future when it has already become past by the time we check.
        const isFutureScheduled = msg.scheduledAt !== null && msg.scheduledAt > Date.now()
        if (shouldEmitToCli && !isFutureScheduled && !this.store.isOpenCodeClearDeliveryGated(actualSessionId)
            && !this.activeDeliverNow.has(`${actualSessionId}:${msg.localId}`)) {
            // A deliver-now is mid-flight for this row: the forced copy (and its
            // admission bookkeeping) owns delivery until it settles; a replay
            // here would hand the runner a second copy it has not deduped.
            const update = {
                id: msg.id,
                seq: msg.seq,
                createdAt: msg.createdAt,
                body: {
                    t: 'new-message' as const,
                    sid: actualSessionId,
                    message: {
                        id: msg.id,
                        seq: msg.seq,
                        createdAt: msg.createdAt,
                        localId: msg.localId,
                        content: cliContent
                    }
                }
            }
            this.io.of('/cli').to(`session:${actualSessionId}`).emit('update', update)
        }

        // Always emit message-received to Web SSE so the floating bar renders.
        this.publisher.emit({
            type: 'message-received',
            sessionId: actualSessionId,
            message: {
                id: msg.id,
                seq: msg.seq,
                localId: msg.localId,
                content: msg.content,
                createdAt: msg.createdAt,
                receivedAt: msg.receivedAt,
                invokedAt: msg.invokedAt,
                scheduledAt: msg.scheduledAt,
                ...(msg.deliveryState ? { deliveryState: msg.deliveryState } : {}),
                ...(msg.deliveryPending ? { deliveryPending: true as const } : {})
            }
        })
        return { actualSessionId, createdAt: msg.createdAt, inserted: inserted.inserted }
    }

    /**
     * Settle immediate queued messages at session end, retaining uncertain input for Retry.
     *
     * Called by sessionHandlers when the CLI sends 'session-end', so that
     * the floating bar is cleared without leaving queued rows pinned forever.
     *
     * **All scheduled rows are intentionally skipped** (mature or future).  The
     * mature-scan path (releaseMatureScheduledMessages) is the sole emit channel
     * for scheduled rows and relies on the CLI ack to write invoked_at; if this
     * sweep stamped a mature scheduled row, a subsequent re-attach would never
     * see the row in the next mature-scan tick and the user's prompt would be
     * silently dropped.  See HAPI Bot R4 finding.
     *
     * Peer rows (`ping-peer-` localIds) and job-complete wakes (`hapi-job-wake:`)
     * are also skipped: the sweep's synthetic invokedAt is not a runtime-consumption
     * ACK, so stamping one would falsely confirm a delivery the recipient runtime
     * never made. Skipped rows stay pending and replayable on re-attach; only a
     * real runtime ACK (messages-consumed) confirms them. Job wakes additionally
     * mark the SQLite claim delivered before the agent may have consumed the
     * prompt — sweeping them would strand the batch continuation (#1489 / #1424).
     * Replies the hub posts on a receipt (`hapi-receipt:`) are skipped as well: a
     * receipt is delivered once, so one swept here would be lost for good.
     *
     * Returns the list of localIds that were stamped and the invokedAt timestamp,
     * or null if no messages needed sweeping.
     */
    sweepImmediateQueuedOnSessionEnd(
        sessionId: string,
        invokedAt: number,
        holdUndelivered = false
    ): { localIds: string[]; invokedAt: number } | null {
        const queued = this.store.messages.getImmediateQueuedLocalMessages(sessionId)
        const localIds = queued
            .map((m) => m.localId)
            .filter((id): id is string =>
                typeof id === 'string'
                && !id.startsWith(PEER_MESSAGE_LOCAL_ID_PREFIX)
                && !id.startsWith(JOB_WAKE_MESSAGE_LOCAL_ID_PREFIX)
                && !isSessionReceiptMessageLocalId(id)
            )
        if (localIds.length === 0) return null
        if (holdUndelivered) {
            this.store.messages.markMessagesIndeterminate(sessionId, localIds)
            this.publisher.emit({ type: 'messages-indeterminate', sessionId, localIds })
            return null
        }
        // `agentDelivered: false` because that is simply what happened: the
        // sweep stamps `invoked_at` to unpin the floating bar on rows the
        // runtime never received (#1717). The `sweptAt === invokedAt` check
        // below already excludes them from answering a blocker, so this is
        // defence in depth — but it puts the truth in the row rather than
        // leaving it inferable from one guard.
        this.store.messages.markMessagesInvoked(sessionId, localIds, invokedAt, { agentDelivered: false })
        // Record that THIS invokedAt came from the sweep, not a runtime ACK.
        this.store.messages.markMessagesSwept(sessionId, localIds, invokedAt)
        this.forgetScheduledMatureNotified(localIds)
        this.publisher.emit({ type: 'messages-consumed', sessionId, localIds, invokedAt })
        return { localIds, invokedAt }
    }

    /** Replay durable immediate prompts whenever their CLI session attaches. */
    replayImmediateQueuedMessages(sessionId: string): number {
        const queued = this.store.messages.getImmediateQueuedLocalMessages(sessionId)
            .filter((msg) => !this.activeDeliverNow.has(`${sessionId}:${msg.localId}`))
        if (queued.length === 0 || this.store.isOpenCodeClearDeliveryGated(sessionId)) return 0
        for (const msg of queued) {
            const update = {
                id: msg.id,
                seq: msg.seq,
                createdAt: msg.createdAt,
                body: {
                    t: 'new-message' as const,
                    sid: sessionId,
                    message: {
                        id: msg.id,
                        seq: msg.seq,
                        createdAt: msg.createdAt,
                        localId: msg.localId,
                        content: contentForDeferredDelivery(msg.content)
                    }
                }
            }
            this.io.of('/cli').to(`session:${sessionId}`).emit('update', update)
        }
        return queued.length
    }

    /** Release a completed clear handoff in finalized seq order. */
    releaseDeliverableQueuedMessages(sessionId: string, now: number = Date.now()): number {
        if (this.store.isOpenCodeClearDeliveryGated(sessionId)) return 0
        const queued = this.store.messages.getUninvokedLocalMessages(sessionId, { deliverableOnly: true })
            .filter((msg) => (msg.scheduledAt === null || msg.scheduledAt <= now)
                && !this.activeDeliverNow.has(`${sessionId}:${msg.localId}`))
        for (const msg of queued) {
            const update = {
                id: msg.id,
                seq: msg.seq,
                createdAt: msg.createdAt,
                body: {
                    t: 'new-message' as const,
                    sid: sessionId,
                    message: {
                        id: msg.id,
                        seq: msg.seq,
                        createdAt: msg.createdAt,
                        localId: msg.localId,
                        content: contentForDeferredDelivery(msg.content)
                    }
                }
            }
            this.io.of('/cli').to(`session:${sessionId}`).emit('update', update)
        }
        return queued.length
    }

    /** Called by the hub 5-second tick (syncEngine.expireInactive).
     *
     * Finds all scheduled messages whose scheduled_at <= now and emits them to
     * the CLI via socket.io.  Does NOT call markMessagesInvoked — the CLI ack
     * (messages-consumed) handles that.  This means a message is re-emitted on
     * each tick until the CLI acks it, which is the correct behaviour for hub
     * restart scenarios (pitfall #2 guard).
     *
     * Race window with cancel: this tick widens the cancel race to 5 s for
     * scheduled messages (vs near-zero for immediate-queued ones). If the CLI
     * has already shift()-ed the row when cancel arrives, a non-positive cancel
     * ACK leaves the row indeterminate; only an explicit consumed ACK stamps it
     * invoked. See messageService.test.ts "cancel × mature race". */
    releaseMatureScheduledMessages(now: number, skipSessionIds?: ReadonlySet<string>): void {
        const mature = this.store.messages.getMatureScheduledMessages(now)
        const maturedSessionIds = new Set<string>()
        const deliveryGateBySession = new Map<string, boolean>()
        for (const msg of mature) {
            let deliveryGated = deliveryGateBySession.get(msg.sessionId)
            if (deliveryGated === undefined) {
                deliveryGated = this.store.isOpenCodeClearDeliveryGated(msg.sessionId)
                deliveryGateBySession.set(msg.sessionId, deliveryGated)
            }
            if (skipSessionIds?.has(msg.sessionId) || deliveryGated) {
                continue
            }
            const localId = msg.localId
            if (typeof localId === 'string' && this.activeDeliverNow.has(`${msg.sessionId}:${localId}`)) {
                // Reserved by an in-flight deliver-now; the forced copy owns
                // delivery until it settles.
                continue
            }
            if (typeof localId === 'string' && !this.scheduledMatureNotifiedLocalIds.has(localId)) {
                this.scheduledMatureNotifiedLocalIds.add(localId)
                maturedSessionIds.add(msg.sessionId)
            }
            const update = {
                id: msg.id,
                seq: msg.seq,
                createdAt: msg.createdAt,
                body: {
                    t: 'new-message' as const,
                    sid: msg.sessionId,
                    message: {
                        id: msg.id,
                        seq: msg.seq,
                        createdAt: msg.createdAt,
                        localId: msg.localId,
                        content: contentForDeferredDelivery(msg.content)
                    }
                }
            }
            this.io.of('/cli').to(`session:${msg.sessionId}`).emit('update', update)
            // NOTE: do NOT call markMessagesInvoked here (pitfall #2).
            // CLI ack (messages-consumed) will handle invoked_at stamping.
        }
        for (const sessionId of maturedSessionIds) {
            this.publisher.emit({ type: 'scheduled-matured', sessionId })
        }
    }
}
