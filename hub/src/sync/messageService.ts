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

/**
 * A device cancels a send while a request of it is on the wire, and may be gone by the time that
 * request lands here (the page was closed, reloaded, or put behind other apps): the cancel came
 * for a row that did not exist yet — or for one that a later attempt of the message will follow
 * once it is gone. The cancel is remembered for this long, and a message of that local id arriving
 * meanwhile is not taken in: it is one the user cancelled. In memory only: it is about requests on
 * the wire, not about history, and it is the same span for which the device remembers the cancel.
 */
export const CANCELLED_BEFORE_ARRIVAL_TTL_MS = 10 * 60_000
/** How many such cancels are kept in mind per session; the oldest give way. */
const CANCELLED_BEFORE_ARRIVAL_KEEP = 200
/** How often expired ones are swept out of every session, so that sessions which cancel no more let go of them. */
const CANCELLED_BEFORE_ARRIVAL_SWEEP_MS = CANCELLED_BEFORE_ARRIVAL_TTL_MS / 10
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
/** A session task's prompt (#2614 declares this in the protocol package; the same value here until that merges). */
export const SESSION_TASK_MESSAGE_LOCAL_ID_PREFIX = 'hapi-task:'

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
    /**
     * Per-session send chain used while input translation is on, so a slow
     * translation cannot let a later prompt overtake an earlier one.
     */
    private readonly translationSendChains = new Map<string, Promise<unknown>>()
    /** By session, the local ids whose cancel is remembered, with when each stops counting. */
    private readonly cancelledBeforeArrival = new Map<string, Map<string, number>>()
    /** When expired ones were last swept out of every session. */
    private cancelledBeforeArrivalSweptAt = 0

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

    /**
     * A cancel stood for a message of this local id. It is remembered, so that a request of that
     * local id still on its way is not taken in when it lands: the one cancelled on the wire, whose
     * row did not exist yet, or a later attempt of the message, sent before the cancel.
     */
    private rememberCancelledBeforeArrival(sessionId: string, localId: string): void {
        // Not for a prompt the hub sends in its own name (a peer ping, a job's wake, a session task's
        // prompt): one of those is sent again under the same id — a task's, once it is resumed after
        // a pause took its waiting prompt back — and no device cancels it in flight.
        if (localId.startsWith(PEER_MESSAGE_LOCAL_ID_PREFIX) || localId.startsWith(JOB_WAKE_MESSAGE_LOCAL_ID_PREFIX)
            || localId.startsWith(SESSION_TASK_MESSAGE_LOCAL_ID_PREFIX)) return
        let cancels = this.cancelledBeforeArrival.get(sessionId)
        if (!cancels) {
            cancels = new Map()
            this.cancelledBeforeArrival.set(sessionId, cancels)
        }
        const now = Date.now()
        for (const [id, until] of cancels) {
            if (until <= now) cancels.delete(id)
        }
        // One recorded again — the same cancel, put by the removal of its row and once more by its
        // caller — only makes room for itself: it is brought to the front, and no other goes for it.
        cancels.delete(localId)
        while (cancels.size >= CANCELLED_BEFORE_ARRIVAL_KEEP) {
            const oldest = cancels.keys().next().value
            if (oldest === undefined) break
            cancels.delete(oldest)
        }
        cancels.set(localId, now + CANCELLED_BEFORE_ARRIVAL_TTL_MS)
        // A session that cancels no more would keep its expired ones until the hub restarted: now and
        // then they are swept out of every session, and the maps left empty go with them.
        if (now - this.cancelledBeforeArrivalSweptAt >= CANCELLED_BEFORE_ARRIVAL_SWEEP_MS) {
            this.cancelledBeforeArrivalSweptAt = now
            for (const [id, records] of this.cancelledBeforeArrival) {
                for (const [recorded, until] of records) {
                    if (until <= now) records.delete(recorded)
                }
                if (records.size === 0) this.cancelledBeforeArrival.delete(id)
            }
        }
    }

    /** Whether a message with this local id had a cancel that stood shortly before it arrived here. Reads only. */
    wasCancelledBeforeArrival(sessionId: string, localId: string): boolean {
        const cancels = this.cancelledBeforeArrival.get(sessionId)
        if (!cancels) return false
        const until = cancels.get(localId)
        if (until === undefined) return false
        if (until <= Date.now()) {
            cancels.delete(localId)
            return false
        }
        return true
    }

    /**
     * Whether a cancel of a message with this local id stood shortly before a request of it arrived:
     * for the session the request is addressed to, or for the one it is stored in when that is another.
     * A clear of an OpenCode session sends its messages on to a replacement, where the row may have
     * been cancelled while a request of the message was still on its way. (An aborted clear gives the
     * messages back, and `carryCancelsBack` its cancels with them.)
     */
    private cancelledBeforeArrivalOf(sessionId: string, localId: string): boolean {
        if (this.wasCancelledBeforeArrival(sessionId, localId)) return true
        const storedIn = this.store.messageTargetSessionId(sessionId)
        return storedIn !== sessionId && this.wasCancelledBeforeArrival(storedIn, localId)
    }

    /**
     * A clear of `from` was aborted, and the messages it had taken went back to `to`: a cancel that stood
     * there stands here too, for as long as it would have there — and no shorter for one kept here already:
     * of two cancels of the same message, the one that lasts longer stands. It stays there as well — a
     * request of the message may still be addressed to either — and is not one for a prompt the hub sends
     * in its own name, none of which is ever remembered.
     */
    carryCancelsBack(from: string, to: string): void {
        // The replacement is named by the session's own metadata, which is not to be trusted for where
        // anything may come from: what was cancelled in another namespace is not this session's to know.
        if (this.store.inAnotherNamespaceThan(to, from)) return
        const records = this.cancelledBeforeArrival.get(from)
        if (!records) return
        const now = Date.now()
        let cancels = this.cancelledBeforeArrival.get(to)
        if (!cancels) this.cancelledBeforeArrival.set(to, (cancels = new Map()))
        for (const [localId, until] of records) {
            const kept = cancels.get(localId)
            // Not one that is past, nor one that shortens, nor one already kept for as long.
            if (until <= now || (kept !== undefined && until <= kept)) continue
            cancels.set(localId, until)
        }
        // At most as many as a session keeps, and in the order they run out: the one that stops counting
        // first is the first to go when the limit is reached — by one order for what came from both, not
        // by when each happened to be put here. (Two full sets would otherwise stay as four hundred, and
        // the ones carried back line up behind newer ones whatever time they have left.)
        const merged = [...cancels].sort((one, other) => one[1] - other[1])
        cancels.clear()
        for (const [localId, until] of merged.slice(Math.max(0, merged.length - CANCELLED_BEFORE_ARRIVAL_KEEP))) cancels.set(localId, until)
        if (cancels.size === 0) this.cancelledBeforeArrival.delete(to)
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
        // A clear of an OpenCode session sends its messages on to a replacement: a row of one asked about
        // that is there is this session's to report — taken there, it was taken.
        const storedIn = this.store.messageTargetSessionId(sessionId)
        if (storedIn !== sessionId) {
            const here = new Set(states.map((state) => state.localId))
            states.push(...this.store.messages.getLocalMessageStates(storedIn, localIds.filter((localId) => !here.has(localId))))
        }
        const dispatchingLocalIds = states.filter(state => state.invokedAt === null && state.deliveryState === 'dispatching').map(state => state.localId)
        // Of those asked about, the ones whose cancel is remembered here and that have no row — remembered
        // for this session, or for the one a clear of it sends its messages on to.
        const cancelledBeforeArrivalLocalIds = localIds.filter((localId) =>
            !states.some((state) => state.localId === localId) && this.cancelledBeforeArrivalOf(sessionId, localId))
        return {
            ...(dispatchingLocalIds.length ? { dispatchingLocalIds } : {}),
            ...(cancelledBeforeArrivalLocalIds.length ? { cancelledBeforeArrivalLocalIds } : {}),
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
        )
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
     * Cancel a queued message, by its id or by its local id.
     *
     * `automatic`: the request is the page's own and not the user's hand — its reconciler's, or one
     * sent as the page leaves. A row the hub holds as indeterminate, because the CLI could not say
     * whether it had shifted the item, is resolved by the user's own tap (#1839); a request of the
     * page's own leaves it, unless the CLI now says it removed the item or that the agent consumed
     * it. So a cancel nothing confirms is not reported as final.
     */
    async cancelQueuedMessage(
        sessionId: string,
        messageId: string,
        options: { automatic?: true } = {}
    ): Promise<CancelQueuedMessageResult> {
        // Looked up before anything is awaited, so that a cancel for a row that is not here is
        // remembered in the same step in which the row is found missing: a request of that message
        // may be landing right behind it.
        const lookup = this.store.messages.lookupQueuedMessage(sessionId, messageId)
        if (lookup.status === 'absent') {
            // A clear of an OpenCode session sends its messages on to a replacement, and the page of the
            // old session knows a message by its id only: the row may be there. It is cancelled where it is.
            const storedIn = this.store.messageTargetSessionId(sessionId)
            if (storedIn !== sessionId && this.store.messages.lookupQueuedMessage(storedIn, messageId).status !== 'absent') {
                const there = await this.cancelQueuedMessageOfRow(storedIn, messageId, options.automatic === true)
                if (there.status === 'cancelled') this.rememberCancelledBeforeArrival(storedIn, there.localId ?? messageId)
                return there
            }
            this.rememberCancelledBeforeArrival(sessionId, messageId)
            return { status: 'cancelled', localId: null }
        }
        const result = await this.cancelQueuedMessageOfRow(sessionId, messageId, options.automatic === true)
        // A cancel that stood counts for the message, whatever became of its row: a request of the
        // same local id that is still on its way is not taken in when it lands. That is the request
        // cancelled on the wire, whose row did not exist yet — and a later attempt of the message,
        // such as a retry sent before the cancel, which would otherwise be stored as a new row.
        if (result.status === 'cancelled') this.rememberCancelledBeforeArrival(sessionId, result.localId ?? messageId)
        return result
    }

    /**
     * The session a clear of an OpenCode session moved a row on to, if it is there: its uninvoked
     * messages go to the replacement when the clear completes, which can be while a cancel of one of
     * them is waiting for the CLI. Only within the old session's own namespace, as every read of the
     * replacement is. Null when the row is nowhere but here.
     */
    private whereTheRowWent(sessionId: string, messageId: string): string | null {
        const storedIn = this.store.messageTargetSessionId(sessionId)
        if (storedIn === sessionId || this.store.messages.lookupQueuedMessage(storedIn, messageId).status === 'absent') return null
        return storedIn
    }

    /**
     * The row is gone from the session the cancel found it in: a clear moved it on meanwhile, and it is
     * cancelled where it is now, as a cancel is for any row of that session — its own CLI is asked
     * whether it holds the item, and may say the agent took it there. The old session's word that it
     * removed the item is not enough: by the time it comes, the replacement may have been handed the
     * prompt. The result to answer, or null when the row was nowhere it could have gone to — the caller
     * says that as it would have.
     */
    private async cancelRowWhereItWent(sessionId: string, messageId: string, automatic: boolean): Promise<CancelQueuedMessageResult | null> {
        const storedIn = this.whereTheRowWent(sessionId, messageId)
        if (storedIn === null) return null
        return this.cancelQueuedMessageOfRow(storedIn, messageId, automatic)
    }

    /**
     * The CLI did not say it removed the item, and the row is gone from the session the cancel found it
     * in: a clear moved it on meanwhile. What would have been done to it here — held as one whose
     * delivery the hub could not make out, for the user to resolve — is done where it is now. The result
     * to answer, or null when the row is nowhere it could have gone to.
     */
    private holdRowWhereItWent(sessionId: string, localId: string): CancelQueuedMessageResult | null {
        const storedIn = this.whereTheRowWent(sessionId, localId)
        if (storedIn === null) return null
        const there = this.store.messages.lookupQueuedMessage(storedIn, localId)
        if (there.status === 'absent') return null
        if (this.store.messages.setMessagesDeliveryState(storedIn, [localId], 'indeterminate') > 0) {
            this.publisher.emit({ type: 'messages-indeterminate', sessionId: storedIn, localIds: [localId] })
        }
        return { status: 'busy', localId }
    }

    private async cancelQueuedMessageOfRow(
        sessionId: string,
        messageId: string,
        automatic: boolean
    ): Promise<CancelQueuedMessageResult> {
        // Phase 1: look up the row WITHOUT deleting it.
        // This lets us ask the CLI first and only DELETE if the CLI confirms removal.
        const lookup = this.store.messages.lookupQueuedMessage(sessionId, messageId)

        if (lookup.status === 'absent') {
            // Row not found — already cancelled or wrong id. (For a message whose request has not
            // arrived yet, the cancel is remembered by the caller, and that message is not taken in.)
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
        // The row goes, and its cancel is remembered in the same step: between the two nothing may
        // run. A later request of this message can be landing right behind the cancel — one whose
        // turn to be translated has just come — and must find the record, not a row gone.
        // Only a row that went leaves its cancel behind. One the agent took while the CLI was being
        // asked is left standing by the guarded delete: that message was sent after all, and a later
        // attempt of it is a duplicate to dedupe, not a cancelled message to turn away. Whether the
        // row went is said, for the caller to read it again when it did not.
        const removeRow = (): boolean => {
            if (!this.store.messages.deleteQueuedMessageById(sessionId, resolvedId)) return false
            if (localId) this.rememberCancelledBeforeArrival(sessionId, localId)
            return true
        }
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
            removeRow()
            this.publisher.emit({ type: 'message-cancelled', sessionId, messageId })
            return { status: 'cancelled', localId: null }
        }

        // A live dispatch is not cancellable by timeout. Convert it to the
        // durable unknown state and require a second explicit resolution.
        if (isDispatching) {
            const ackResult = await this.requestCliCancelAck(sessionId, localId, messageId, 500)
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
                // Gone while the CLI was asked: moved on by a clear, it is held where it went.
                if (settled.status === 'absent') return this.holdRowWhereItWent(sessionId, localId) ?? { status: 'cancelled', localId }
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
                ? await this.requestCliCancelAck(sessionId, localId, messageId, 500)
                : 'timeout' as const
            if (ackResult === 'consumed') {
                return this.recordConsumedAcknowledgement(sessionId, localId)
            }
            if (automatic && ackResult !== 'removed') {
                // A request the page makes on its own resolves nothing here: asked as it was the first
                // time, the CLI has no answer that proves anything, and discarding the row is the
                // user's decision to make. Only its word that it removed the item (below), or that the
                // agent consumed the message (above), settles it.
                return { status: 'busy', localId }
            }
            if (ackResult === 'in-flight' || ackResult === 'indeterminate' || (ackResult === 'timeout' && cliCount > 0)
                || (shared && ackResult !== 'removed')) {
                return { status: 'busy', localId }
            }
            removeRow()
            const recheck = this.store.messages.lookupQueuedMessage(sessionId, resolvedId)
            if (recheck.status === 'invoked') {
                // The steer won the race while the cancel ACK was in flight;
                // never broadcast cancellation over a delivered row.
                return recheck
            }
            if (recheck.status !== 'absent') {
                return { status: 'busy', localId }
            }
            // Gone while the CLI was asked, and it has said it removed the item: a clear moved the row
            // on, and it is cancelled where it went — by the word of the CLI there, too.
            const moved = await this.cancelRowWhereItWent(sessionId, messageId, automatic)
            if (moved) return moved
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
            removeRow()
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
            removeRow()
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

        const ackResult = await this.requestCliCancelAck(sessionId, localId, messageId, 500)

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
                // Gone while the CLI was asked: moved on by a clear, it is held where it went.
                if (settled.status === 'absent') return this.holdRowWhereItWent(sessionId, localId) ?? { status: 'cancelled', localId }
            } else {
                this.publisher.emit({ type: 'messages-indeterminate', sessionId, localIds: [localId] })
            }
            return { status: 'busy', localId }
        }

        // Phase 3: CLI confirmed removal.  Now DELETE the DB row and broadcast SSE.
        if (!removeRow()) {
            // The guarded delete left the row: a reconnect overlap, in which one socket said it
            // removed the item and the consumed report of another reached the hub first. The row
            // stands as taken — said as what it is — and no cancel is broadcast over it.
            const recheck = this.store.messages.lookupQueuedMessage(sessionId, resolvedId)
            if (recheck.status === 'invoked') return recheck
            // Or the row is gone: a clear of the session moved it on to the replacement while the CLI
            // was being asked. The CLI has removed the item, so it is cancelled where it is now.
            if (recheck.status === 'absent') {
                const moved = await this.cancelRowWhereItWent(sessionId, messageId, automatic)
                if (moved) return moved
            }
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

        const cancelResult = await this.requestCliCancelAck(sessionId, lookup.localId, messageId, 500)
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
            room.timeout(500).emit(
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
     * Ask the CLI (via socket.io ack) whether it removed the in-memory queue item.
     * Returns 'removed', 'not-found', or 'timeout'.
     *
     * Re-uses the existing 'update' event channel with a cancel-queued-message body,
     * matching the ack pattern already used by rpcGateway
     * (socket.timeout(ms).emitWithAck / BroadcastOperator.timeout(ms).emit + ack cb).
     */
    private requestCliCancelAck(
        sessionId: string,
        localId: string,
        messageId: string,
        timeoutMs: number
    ): Promise<'removed' | 'in-flight' | 'indeterminate' | 'consumed' | 'not-found' | 'timeout'> {
        return new Promise((resolve) => {
            const room = this.io.of('/cli').to(`session:${sessionId}`)
            // socket.io v4 BroadcastOperator: .timeout(ms).emit(event, data, ackCb)
            // ack signature: (err: Error | null, responses: T[])
            room.timeout(timeoutMs).emit(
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
                (err: Error | null, responses: Array<{ removed: boolean; inFlight?: boolean; indeterminate?: boolean; consumed?: boolean }>) => {
                    // Check responses before err: in a reconnect overlap or any room with
                    // multiple CLI sockets, Socket.IO may set err (one socket timed out)
                    // while still delivering successful responses from the sockets that did
                    // ack. An explicit in-flight report dominates: one socket may be
                    // dispatching the steer while a stale duplicate socket reports
                    // removed — deleting the row then would orphan the executing message.
                    if (responses?.some((r) => r.consumed === true)) {
                        resolve('consumed')
                        return
                    }
                    if (responses?.some((r) => r.indeterminate === true)) {
                        resolve('indeterminate')
                        return
                    }
                    if (responses?.some((r) => r.inFlight === true)) {
                        resolve('in-flight')
                        return
                    }
                    const removed = responses?.some((r) => r.removed === true) ?? false
                    if (removed) {
                        resolve('removed')
                        return
                    }
                    if (err) {
                        resolve('timeout')
                        return
                    }
                    resolve('not-found')
                }
            )
        })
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
    ): Promise<{ actualSessionId: string; createdAt: number; inserted: boolean; cancelledBeforeArrival?: true }> {
        // Cancelled while a request of it was on the wire, and the cancel got here first: not this
        // hub's to translate, to queue or to deliver.
        if (payload.localId && this.cancelledBeforeArrivalOf(sessionId, payload.localId)) {
            return { actualSessionId: sessionId, createdAt: Date.now(), inserted: false, cancelledBeforeArrival: true }
        }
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
    ): Promise<{ actualSessionId: string; createdAt: number; inserted: boolean; cancelledBeforeArrival?: true }> {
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

        if (payload.localId && this.cancelledBeforeArrivalOf(sessionId, payload.localId)) {
            // Asked of every request again here, where it would be stored: one can wait for its turn
            // to be translated, and be cancelled in the meantime. The device that cancelled it may be
            // gone, so it is not told; the next time it opens, its own record of the cancel is settled.
            return { actualSessionId: sessionId, createdAt: Date.now(), inserted: false, cancelledBeforeArrival: true }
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
        if (shouldEmitToCli && !isFutureScheduled && !this.store.isOpenCodeClearDeliveryGated(actualSessionId)) {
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
     * Force-invoke all immediate-queued messages for a session at session end.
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
        invokedAt: number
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
            .filter((msg) => msg.scheduledAt === null || msg.scheduledAt <= now)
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
