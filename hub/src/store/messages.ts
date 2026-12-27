import type { Database } from 'bun:sqlite'
import { prepareCached } from './statementCache'
import { recordUserMessage } from './sessionUserActivity'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'

import { hasUnreadMessageContent, getLiveReasoningStreamId, getReasoningStreamId, getTextLiveStreamId, getTextStreamId, getToolCallId, unwrapRoleWrappedRecordEnvelope } from '@hapi/protocol/messages'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@hapi/protocol'
import { mergeBackgroundWorkRef } from '@hapi/protocol/backgroundWork'

import type { StoredMessage } from './types'
import { decodeMessageContent, encodeMessageContent, TRUNCATE_MARKER, truncateOversizedMessageContent } from './contentCodec'
import {
    indexMessageContent,
    invalidateMessageContentSearchInjectedTurnCache,
    rebuildMessageContentSearchForSessions,
    removeMessageContentSearchIndex
} from './messageContentSearch'

type DbMessageRow = {
    content_revision: number
    id: string
    session_id: string
    // TEXT (plaintext JSON, legacy rows) or BLOB (zstd-compressed JSON) — see contentCodec.ts
    content: string | Uint8Array
    created_at: number
    seq: number
    local_id: string | null
    invoked_at: number | null
    swept_at?: number | null
    received_at?: number | null
    agent_delivered?: number | null
    joined_turn?: number | null
    scheduled_at: number | null
    delivery_state: string | null
}

// Message-store methods can be called directly or composed inside a Store-level
// transaction. Reuse an existing transaction so canonical rows and derived
// content-search rows always commit or roll back together.
function runInTransaction<T>(db: Database, operation: () => T): T {
    return db.inTransaction ? operation() : db.transaction(operation)()
}

export type MessagePosition = {
    at: number
    seq: number
}

export type SteerDeliveryState = 'queued' | 'dispatching' | 'indeterminate'

export class ImportedMessageConflictError extends Error {
    constructor(readonly localId: string) {
        super(`Imported message content changed for localId: ${localId}`)
        this.name = 'ImportedMessageConflictError'
    }
}

export function addImportedMessage(
    db: Database,
    sessionId: string,
    content: unknown,
    localId: string,
    createdAt: number
): { message: StoredMessage; inserted: boolean } {
    const existing = prepareCached(db,
        'SELECT * FROM messages WHERE session_id = ? AND local_id = ? LIMIT 1'
    ).get(sessionId, localId) as DbMessageRow | undefined
    if (existing) {
        const message = toStoredMessage(existing)
        const canonicalContent = truncateOversizedMessageContent(content)
        if (!isDeepStrictEqual(message.content, canonicalContent)) throw new ImportedMessageConflictError(localId)
        return { message, inserted: false }
    }

    const now = Date.now()
    const stampedAt = Number.isFinite(createdAt) ? Math.min(createdAt, now) : now
    return db.transaction(() => {
        const previousHead = getNewestMessagePosition(db, sessionId)
        const msgSeqRow = prepareCached(db,
            'SELECT COALESCE(MAX(seq), 0) + 1 AS nextSeq FROM messages WHERE session_id = ?'
        ).get(sessionId) as { nextSeq: number }
        const id = randomUUID()
        const canonicalContent = truncateOversizedMessageContent(content)
        prepareCached(db, `
            INSERT INTO messages (
                id, session_id, content, created_at, received_at, seq, local_id, invoked_at, scheduled_at
            ) VALUES (
                @id, @session_id, @content, @created_at, @received_at, @seq, @local_id, @invoked_at, NULL
            )
        `).run({
            id,
            session_id: sessionId,
            content: encodeMessageContent(canonicalContent),
            created_at: stampedAt,
            // An IMPORTED row is stamped with the TRANSCRIPT's own time, not
            // import time (#1717). Its `invoked_at` just below is historical
            // too, so stamping arrival at `now` put the two halves of one row
            // in different regimes: an imported footer then looked newer than
            // the imported reply that answered it, and a rewind retaining that
            // prefix reopened a blocker the transcript had already closed.
            // Within one transcript everything shares a clock; against live
            // rows both are real-world times and the historical gap dwarfs any
            // skew between them.
            received_at: stampedAt,
            seq: msgSeqRow.nextSeq,
            local_id: localId,
            invoked_at: stampedAt
        })
        indexMessageContent(db, {
            id,
            sessionId,
            content: canonicalContent,
            seq: msgSeqRow.nextSeq,
            createdAt: stampedAt,
            invokedAt: stampedAt
        })
        recordUserMessage(db, sessionId, content, stampedAt)
        if (previousHead && stampedAt < previousHead.at) bumpAppendEpoch(db, sessionId)
        const row = prepareCached(db, 'SELECT * FROM messages WHERE id = ?').get(id) as DbMessageRow | undefined
        if (!row) throw new Error('Failed to create imported message')
        invalidateLiveTail(db, sessionId)
        return { message: toStoredMessage(row), inserted: true }
    })()
}
function toStoredMessage(row: DbMessageRow): StoredMessage {
    return {
        id: row.id,
        sessionId: row.session_id,
        ...(row.content_revision > 0 ? { contentRevision: row.content_revision } : {}),
        content: decodeMessageContent(row.content),
        createdAt: row.created_at,
        seq: row.seq,
        localId: row.local_id,
        invokedAt: row.invoked_at ?? null,
        sweptAt: row.swept_at ?? null,
        receivedAt: row.received_at ?? null,
        agentDelivered: row.agent_delivered ?? null,
        joinedTurn: row.joined_turn ?? null,
        scheduledAt: row.scheduled_at ?? null,
        ...(row.delivery_state && row.delivery_state !== 'queued' ? { deliveryState: 'indeterminate' as const } : {}),
        ...(row.delivery_state === 'dispatching' ? { deliveryPending: true as const } : {})
    }
}

export type CopyStoredMessageInput = Pick<
    StoredMessage,
    'content' | 'createdAt' | 'localId' | 'invokedAt' | 'scheduledAt' | 'deliveryState'
> & Partial<Pick<StoredMessage, 'receivedAt' | 'agentDelivered' | 'joinedTurn'>>

export type AddMessageOptions = {
    /**
     * Insert the row already invoked at its stamped createdAt even though it
     * carries a localId. The CLI's v2-storage backfill messages carry a local
     * id purely so a resend of a lost acknowledgement returns the row the hub
     * already holds instead of appending a duplicate — the CLI never emits
     * the messages-consumed ack that flips invoked_at for a localId row, so
     * without this the row would sit uninvoked (queued) forever. Inert on a
     * resend: an existing (session_id, local_id) row is returned untouched.
     */
    invokedAtInsert?: boolean
}

export function addMessage(
    db: Database,
    sessionId: string,
    content: unknown,
    localId?: string,
    scheduledAt?: number | null,
    createdAt?: number,
    receivedAt?: number,
    options?: AddMessageOptions
): StoredMessage {
    const now = Date.now()
    // Client-provided origin timestamp (e.g. a Claude transcript entry's own
    // `timestamp`), falling back to server-receive time when absent. Only
    // agent-message callers (sessionHandlers' `on('message')`) pass this today.
    const stampedAt = Number.isFinite(createdAt)
        ? Math.min(createdAt!, now)
        : now

    // Without a localId, invoked_at is stamped immediately below — there is no
    // ack path to flip it later.  A scheduled message in that state would be
    // skipped by the future-emit branch and never picked up by
    // getMatureScheduledMessages (which filters on invoked_at IS NULL), so
    // the schedule would be silently lost.
    if (scheduledAt != null && !localId) {
        throw new Error('addMessage: scheduledAt requires a localId for the ack flow')
    }

    if (localId) {
        const existing = prepareCached(db,
            'SELECT * FROM messages WHERE session_id = ? AND local_id = ? LIMIT 1'
        ).get(sessionId, localId) as DbMessageRow | undefined
        if (existing) {
            return toStoredMessage(existing)
        }
    }

    const msgSeqRow = prepareCached(db,
        'SELECT COALESCE(MAX(seq), 0) + 1 AS nextSeq FROM messages WHERE session_id = ?'
    ).get(sessionId) as { nextSeq: number }
    const msgSeq = msgSeqRow.nextSeq

    const id = randomUUID()
    const canonicalContent = truncateOversizedMessageContent(content)
    const encoded = encodeMessageContent(canonicalContent)

    // Messages without a localId have no ack path (markMessagesInvoked matches by localId).
    // Treat them as already-invoked at insert time so they land in the thread normally instead
    // of being stuck in the queued floating bar forever. Stamped with `stampedAt` (the
    // client-provided createdAt when present) rather than server-now so getMessagesByPosition's
    // COALESCE(invoked_at, created_at) sort reflects the transcript's own jsonl order instead of
    // hub arrival order. `invokedAtInsert` is the same statement for a localId-carrying row
    // whose ack path the sender never uses (v2-storage backfill rows): insert them invoked too.
    const invokedAt = localId && !options?.invokedAtInsert ? null : stampedAt

    return db.transaction(() => {
        const previousHead = getNewestMessagePosition(db, sessionId)
        prepareCached(db, `
            INSERT INTO messages (
                id, session_id, content, created_at, received_at, seq, local_id, invoked_at, scheduled_at
            ) VALUES (
                @id, @session_id, @content, @created_at, @received_at, @seq, @local_id, @invoked_at, @scheduled_at
            )
        `).run({
            id,
            session_id: sessionId,
            content: encoded,
            created_at: stampedAt,
            // Hub arrival, not the runner's clock: the key the delivery
            // boundary is measured against (#1717). Defaults to now because
            // this runs when the hub receives the message — including for a
            // replayed transcript, whose `created_at` is deliberately older.
            received_at: receivedAt ?? Date.now(),
            seq: msgSeq,
            local_id: localId ?? null,
            invoked_at: invokedAt,
            scheduled_at: scheduledAt ?? null
        })
        indexMessageContent(db, {
            id,
            sessionId,
            content: canonicalContent,
            seq: msgSeq,
            createdAt: stampedAt,
            invokedAt
        })

        if (hasUnreadMessageContent(content)) {
            const snapshotRevision = getReplacedSnapshotRevision(db, sessionId, content, msgSeq)
            if (snapshotRevision !== null) {
                prepareCached(db, 'UPDATE messages SET content_revision = ? WHERE id = ?').run(snapshotRevision, id)
            } else {
                prepareCached(db, 'UPDATE sessions SET content_revision = content_revision + 1 WHERE id = ?').run(sessionId)
                prepareCached(db, 'UPDATE messages SET content_revision = (SELECT content_revision FROM sessions WHERE id = ?) WHERE id = ?').run(sessionId, id)
            }
        }
        recordUserMessage(db, sessionId, content, stampedAt)
        const positionAt = invokedAt ?? stampedAt
        if (previousHead && positionAt < previousHead.at) bumpAppendEpoch(db, sessionId)
        const row = prepareCached(db, 'SELECT * FROM messages WHERE id = ?').get(id) as DbMessageRow | undefined
        if (!row) throw new Error('Failed to create message')
        updateLiveTailAfterAppend(db, sessionId, row.id, row.seq, canonicalContent)
        return toStoredMessage(row)
    })()
}

/**
 * Revision of the live snapshot that `content` replaces, or `null` when it does
 * not continue a live text stream. Matches the rows deleteLiveTextSnapshots
 * removes once `content` is stored: same stream, same window of stored rows.
 *
 * A growing reply is one new message, not one per snapshot. Counting every
 * snapshot made each of them patch the session on every client and made every
 * open chat acknowledge it.
 */
function getReplacedSnapshotRevision(db: Database, sessionId: string, content: unknown, beforeSeq: number): number | null {
    const streamId = getTextLiveStreamId(content)
    if (streamId === null) return null
    const rows = prepareCached(db, `
        SELECT content, content_revision FROM messages
        WHERE session_id = ? AND seq < ?
        ORDER BY seq DESC
        LIMIT ?
    `).all(sessionId, beforeSeq, REASONING_SNAPSHOT_LOOKBACK - 1) as Array<Pick<DbMessageRow, 'content' | 'content_revision'>>
    return rows.find((row) => row.content_revision > 0
        && getTextLiveStreamId(decodeMessageContent(row.content)) === streamId)?.content_revision ?? null
}

/**
 * How far back to look for the live row of one ACP tool call.
 *
 * The CLI re-emits a tool call under a stable callId on every state tick, so
 * the previous tick of the same call always sits among the newest rows of its
 * session. A bounded tail scan keeps the lookup off the hot path on sessions
 * with tens of thousands of messages; anything older is left alone, which
 * errs toward inserting a fresh row (the pre-upsert behavior).
 */
const TOOL_CALL_UPSERT_LOOKBACK = 200

/** `tool-call` payload fields merged newest-wins-when-non-null. */
const TOOL_CALL_MERGE_FIELDS = ['name', 'input', 'nativeTitle', 'nativeKind', 'nativeName', 'nativeArgs'] as const

/** Status progression rank for one tool call: pending < in_progress <
 *  completed/failed. A merged row may only advance the state — agents
 *  normalize a missing/unknown status to `pending` (cli normalizeStatus), so
 *  permission rounds re-emit pending after the call already ran, and that
 *  re-send must not overwrite `in_progress` and never a terminal state.
 *  `completed`/`failed` share the terminal tier; ties keep the newer value. */
const TOOL_CALL_STATUS_RANK: Record<string, number> = {
    pending: 0,
    in_progress: 1,
    completed: 2,
    failed: 2
}

function toolCallStatusRank(status: unknown): number | null {
    return typeof status === 'string' && status in TOOL_CALL_STATUS_RANK
        ? TOOL_CALL_STATUS_RANK[status]
        : null
}

function mergeToolCallStatus(stored: unknown, incoming: unknown): unknown {
    if (incoming === null || incoming === undefined) return stored
    const storedRank = toolCallStatusRank(stored)
    const incomingRank = toolCallStatusRank(incoming)
    // Unrecognized status strings rank below every known state so an unknown
    // value can never regress a known one; two unknowns keep the newer.
    if (incomingRank === null) return storedRank === null ? incoming : stored
    if (storedRank === null) return incoming
    return incomingRank >= storedRank ? incoming : stored
}

export type UpsertToolCallResult = {
    message: StoredMessage
    /** True when an existing tool-call row was updated in place. */
    updated: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The callId of a stored `tool-call-result` row, or null. The result shares
 *  the call's callId but is a distinct row that must never be merged into. */
function toolCallResultCallId(value: unknown): string | null {
    const record = unwrapRoleWrappedRecordEnvelope(value)
    if (record?.role !== 'agent' || !isRecord(record.content)) return null
    if (record.content.type !== AGENT_MESSAGE_PAYLOAD_TYPE) return null
    const data = isRecord(record.content.data) ? record.content.data : null
    if (!data || data.type !== 'tool-call-result') return null
    const callId = data.callId
    return typeof callId === 'string' && callId.trim().length > 0 ? callId : null
}

function isUserMessageRow(value: unknown): boolean {
    const record = unwrapRoleWrappedRecordEnvelope(value)
    return record?.role === 'user'
}

type TailRowMeta = {
    id: string
    seq: number
    reasoningStreamId: string | null
    toolCallId: string | null
    toolResultCallId: string | null
    isUser: boolean
}

type SessionLiveTail = {
    headId: string | null
    headSeq: number
    tailRows: TailRowMeta[]
    liveToolCalls: Map<string, string>
    reasoningSnapshots: Map<string, Set<string>>
}

const liveTailByDb = new WeakMap<Database, Map<string, SessionLiveTail>>()
const claudeToolUseScansByDb = new WeakMap<Database, Map<string, { seq: number; notFound: Set<string> }>>()

function getCurrentTailHead(db: Database, sessionId: string): { id: string | null; seq: number } {
    const row = prepareCached(db,
        'SELECT id, seq FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT 1'
    ).get(sessionId) as { id: string; seq: number } | undefined
    return row ? { id: row.id, seq: row.seq } : { id: null, seq: 0 }
}

function invalidateLiveTail(db: Database, sessionId: string): void {
    liveTailByDb.get(db)?.delete(sessionId)
}

export function invalidateClaudeToolUseScans(db: Database, sessionId: string): void {
    claudeToolUseScansByDb.get(db)?.delete(sessionId)
}

function classifyTailRow(id: string, seq: number, decoded: unknown): TailRowMeta {
    const reasoningStreamId = getLiveReasoningStreamId(decoded)
    const callId = getToolCallId(decoded)
    const resultCallId = callId ? null : toolCallResultCallId(decoded)
    const isUser = !callId && !resultCallId && isUserMessageRow(decoded)
    return { id, seq, reasoningStreamId, toolCallId: callId, toolResultCallId: resultCallId, isUser }
}

function rebuildTailIndexes(entry: SessionLiveTail): void {
    entry.liveToolCalls.clear()
    entry.reasoningSnapshots.clear()
    const closedCallIds = new Set<string>()
    let toolCallScanStopped = false
    const total = entry.tailRows.length
    for (let i = total - 1; i >= 0; i -= 1) {
        const row = entry.tailRows[i]!
        const distFromHead = total - 1 - i
        if (distFromHead < REASONING_SNAPSHOT_LOOKBACK && row.reasoningStreamId) {
            let ids = entry.reasoningSnapshots.get(row.reasoningStreamId)
            if (!ids) {
                ids = new Set()
                entry.reasoningSnapshots.set(row.reasoningStreamId, ids)
            }
            ids.add(row.id)
        }
        if (!toolCallScanStopped && distFromHead < TOOL_CALL_UPSERT_LOOKBACK) {
            if (row.toolCallId) {
                if (!closedCallIds.has(row.toolCallId) && !entry.liveToolCalls.has(row.toolCallId)) {
                    entry.liveToolCalls.set(row.toolCallId, row.id)
                }
            } else if (row.toolResultCallId) {
                closedCallIds.add(row.toolResultCallId)
            } else if (row.isUser) {
                toolCallScanStopped = true
            }
        }
    }
}

function warmLiveTail(db: Database, sessionId: string, head: { id: string | null; seq: number }): SessionLiveTail {
    let sessions = liveTailByDb.get(db)
    if (!sessions) {
        sessions = new Map()
        liveTailByDb.set(db, sessions)
    }

    const lookback = Math.max(TOOL_CALL_UPSERT_LOOKBACK, REASONING_SNAPSHOT_LOOKBACK)
    const rows = prepareCached(db, `
        SELECT id, seq, content FROM messages
        WHERE session_id = ?
        ORDER BY seq DESC
        LIMIT ?
    `).all(sessionId, lookback) as Array<Pick<DbMessageRow, 'id' | 'seq' | 'content'>>

    const tailRowsAsc: TailRowMeta[] = []
    for (let i = rows.length - 1; i >= 0; i -= 1) {
        const row = rows[i]!
        tailRowsAsc.push(classifyTailRow(row.id, row.seq, decodeMessageContent(row.content)))
    }

    const entry: SessionLiveTail = {
        headId: head.id,
        headSeq: head.seq,
        tailRows: tailRowsAsc,
        liveToolCalls: new Map(),
        reasoningSnapshots: new Map()
    }
    rebuildTailIndexes(entry)
    sessions.set(sessionId, entry)
    return entry
}

function getOrWarmLiveTail(db: Database, sessionId: string): SessionLiveTail {
    const head = getCurrentTailHead(db, sessionId)
    const cached = liveTailByDb.get(db)?.get(sessionId)
    if (cached && cached.headId === head.id && cached.headSeq === head.seq) {
        return cached
    }
    return warmLiveTail(db, sessionId, head)
}

function updateLiveTailAfterAppend(
    db: Database,
    sessionId: string,
    id: string,
    seq: number,
    content: unknown
): void {
    const entry = liveTailByDb.get(db)?.get(sessionId)
    if (!entry) return
    if (seq <= entry.headSeq) {
        invalidateLiveTail(db, sessionId)
        return
    }
    entry.headId = id
    entry.headSeq = seq

    const meta = classifyTailRow(id, seq, content)
    if (meta.reasoningStreamId) {
        let ids = entry.reasoningSnapshots.get(meta.reasoningStreamId)
        if (!ids) {
            ids = new Set()
            entry.reasoningSnapshots.set(meta.reasoningStreamId, ids)
        }
        ids.add(id)
    }

    if (meta.toolCallId) {
        entry.liveToolCalls.set(meta.toolCallId, id)
    } else if (meta.toolResultCallId) {
        entry.liveToolCalls.delete(meta.toolResultCallId)
    } else if (meta.isUser) {
        entry.liveToolCalls.clear()
    }

    entry.tailRows.push(meta)
    if (entry.tailRows.length > REASONING_SNAPSHOT_LOOKBACK) {
        const exitedReasoning = entry.tailRows[entry.tailRows.length - 1 - REASONING_SNAPSHOT_LOOKBACK]
        if (exitedReasoning?.reasoningStreamId) {
            const set = entry.reasoningSnapshots.get(exitedReasoning.reasoningStreamId)
            if (set) {
                set.delete(exitedReasoning.id)
                if (set.size === 0) {
                    entry.reasoningSnapshots.delete(exitedReasoning.reasoningStreamId)
                }
            }
        }
    }
    const maxLookback = Math.max(TOOL_CALL_UPSERT_LOOKBACK, REASONING_SNAPSHOT_LOOKBACK)
    if (entry.tailRows.length > maxLookback) {
        const evicted = entry.tailRows.shift()
        if (evicted?.toolCallId && entry.liveToolCalls.get(evicted.toolCallId) === evicted.id) {
            entry.liveToolCalls.delete(evicted.toolCallId)
        }
    }
}

/** Merge an incoming tool-call snapshot into the stored one.
 *
 *  A non-null new value wins for the payload fields the CLI updates
 *  independently; a null/absent one keeps the stored value, so a later
 *  status-only tick cannot erase the input or title an earlier tick carried.
 *  `status` merges by progression rank so a re-emitted pending never regresses
 *  a running or terminal call. `background` follows the shared descriptor
 *  rank so a re-emitted start never hides a completion. `progress` follows the
 *  web's latest-wins rendering of that transient (reducerTools.ensureToolBlock). */
function mergeToolCallContent(stored: unknown, incoming: unknown): unknown {
    const envelope = unwrapRoleWrappedRecordEnvelope(stored)
    const incomingEnvelope = unwrapRoleWrappedRecordEnvelope(incoming)
    if (!envelope || !incomingEnvelope || !isRecord(envelope.content) || !isRecord(incomingEnvelope.content)) {
        return incoming
    }
    const storedData = isRecord(envelope.content.data) ? envelope.content.data : {}
    const incomingData = isRecord(incomingEnvelope.content.data) ? incomingEnvelope.content.data : {}
    const mergedData: Record<string, unknown> = { ...storedData }
    for (const field of TOOL_CALL_MERGE_FIELDS) {
        const next = incomingData[field]
        if (next !== null && next !== undefined) mergedData[field] = next
    }
    const mergedStatus = mergeToolCallStatus(storedData.status, incomingData.status)
    if (mergedStatus !== null && mergedStatus !== undefined) mergedData.status = mergedStatus
    const mergedBackground = mergeBackgroundWorkRef(storedData.background, incomingData.background)
    if (mergedBackground !== undefined) mergedData.background = mergedBackground
    if (incomingData.progress !== null && incomingData.progress !== undefined) {
        mergedData.progress = incomingData.progress
    }
    return { ...envelope, content: { ...envelope.content, data: mergedData } }
}

/** Find the live tool-call row for one callId, scanning the session tail.
 *
 *  The scan stops at a `tool-call-result` with the same callId or at a user
 *  message row: both mean the call has completed or a new turn started, so an
 *  incoming message with that callId is a NEW call, not an update. */
function findLiveToolCallRow(db: Database, sessionId: string, callId: string): DbMessageRow | null {
    const tail = getOrWarmLiveTail(db, sessionId)
    const rowId = tail.liveToolCalls.get(callId)
    if (!rowId) return null
    const full = prepareCached(db, 'SELECT * FROM messages WHERE id = ? AND session_id = ?').get(rowId, sessionId) as DbMessageRow | undefined
    if (!full) {
        invalidateLiveTail(db, sessionId)
        return null
    }
    return full
}

/** The `data` record of a Claude-SDK passthrough row
 *  (`{ role: 'agent', content: { type: 'output', data } }`), or null. */
function claudeOutputData(value: unknown): Record<string, unknown> | null {
    const record = unwrapRoleWrappedRecordEnvelope(value)
    if (record?.role !== 'agent' || !isRecord(record.content)) return null
    if (record.content.type !== 'output') return null
    return isRecord(record.content.data) ? record.content.data : null
}

/** Claude passthrough rows the chat never renders (meta / compact summaries /
 *  subagent sidechains). Their tool traffic has no settlement contract in the
 *  main thread, so the liveness sweep must ignore them on both sides. */
function isHiddenClaudeOutput(data: Record<string, unknown>): boolean {
    return data.isMeta === true || data.isCompactSummary === true || data.isSidechain === true
}

/** The `message.content` block array of a Claude passthrough row, or null. */
function claudeMessageBlocks(data: Record<string, unknown>): unknown[] | null {
    const message = isRecord(data.message) ? data.message : null
    return Array.isArray(message?.content) ? message.content : null
}

/** Collect `tool_result` tool_use_ids from a Claude user passthrough row.
 *  Returns whether the row carried any tool_result at all — a user row
 *  without one is a human prompt, which starts a new turn. */
function collectClaudeToolResultIds(data: Record<string, unknown>, into: Set<string>): boolean {
    const blocks = claudeMessageBlocks(data)
    if (!blocks) return false
    let found = false
    for (const block of blocks) {
        if (!isRecord(block) || block.type !== 'tool_result') continue
        if (typeof block.tool_use_id === 'string' && block.tool_use_id.length > 0) {
            into.add(block.tool_use_id)
            found = true
        }
    }
    return found
}

/** Return which of `toolCallIds` already appear with untruncated input as
 *  Claude assistant `tool_use` blocks in this session's stored rows. */
export function findStoredClaudeToolUseIds(
    db: Database,
    sessionId: string,
    toolCallIds: ReadonlySet<string>
): Set<string> {
    const found = new Set<string>()
    if (toolCallIds.size === 0) return found
    const sessions = claudeToolUseScansByDb.get(db) ?? new Map<string, { seq: number; notFound: Set<string> }>()
    claudeToolUseScansByDb.set(db, sessions)
    const previous = sessions.get(sessionId)
    let maxScanned = previous && [...toolCallIds].every((id) => previous.notFound.has(id)) ? previous.seq : 0
    const statement = db.prepare(`
        SELECT seq, content FROM messages
        WHERE session_id = ? AND seq > ?
        ORDER BY seq DESC
    `)
    try {
        for (const row of statement.iterate(sessionId, maxScanned) as Iterable<{ seq: number; content: string | Uint8Array }>) {
            if (row.seq > maxScanned) maxScanned = row.seq
            const data = claudeOutputData(decodeMessageContent(row.content))
            if (data?.type !== 'assistant') continue
            for (const block of claudeMessageBlocks(data) ?? []) {
                if (!isRecord(block) || block.type !== 'tool_use') continue
                if (typeof block.id === 'string'
                    && toolCallIds.has(block.id)
                    && !JSON.stringify(block.input ?? null).includes(TRUNCATE_MARKER)) found.add(block.id)
            }
            if (found.size === toolCallIds.size) break
        }
    } finally {
        statement.finalize()
    }
    const notFound = new Set(toolCallIds)
    for (const id of found) notFound.delete(id)
    sessions.set(sessionId, { seq: maxScanned, notFound })
    return found
}

/** Whether a Claude assistant passthrough row holds a `tool_use` block whose
 *  result has not settled yet (work the agent is still waiting on). */
function claudeAssistantHasOpenToolUse(data: Record<string, unknown>, settledToolUseIds: Set<string>): boolean {
    const blocks = claudeMessageBlocks(data)
    if (!blocks) return false
    for (const block of blocks) {
        if (!isRecord(block) || block.type !== 'tool_use') continue
        if (typeof block.id === 'string' && block.id.length > 0 && !settledToolUseIds.has(block.id)) {
            return true
        }
    }
    return false
}

/** Whether a stored ACP `tool-call` row already reports a terminal status.
 *  Flavors that settle a call through its status (instead of a separate
 *  `tool-call-result` row) must not read as open work. */
function isTerminalToolCallRow(value: unknown): boolean {
    const record = unwrapRoleWrappedRecordEnvelope(value)
    if (!record || !isRecord(record.content) || record.content.type !== AGENT_MESSAGE_PAYLOAD_TYPE) return false
    const data = isRecord(record.content.data) ? record.content.data : null
    if (!data || data.type !== 'tool-call') return false
    return toolCallStatusRank(data.status) === TOOL_CALL_STATUS_RANK.completed
}

/** Whether the session tail still holds tool work that started but never
 *  settled — the transcript-derived "the agent is demonstrably working"
 *  signal for the hub's work-scoped liveness sweep.
 *
 *  Scans the same bounded tail window as `findLiveToolCallRow` and shares its
 *  liveness contract (which the toolCallRowCache also keys on): a settled
 *  call is closed by a later result row, and every live call of the session
 *  is closed by a later human turn. Walking newest-first:
 *
 *  - ACP flavors: an unsettled, non-terminal `tool-call` row means open work.
 *  - Claude passthrough: an assistant `tool_use` block with no later user
 *    `tool_result` for its id means open work. Tool-result carriers do NOT
 *    close the turn (the agent loop continues through them); a user row with
 *    no tool_result is a human prompt and does.
 *
 *  Anything older than the window reads as no work — the same err-closed
 *  bias the upsert scan uses for ancient rows. */
export function getLiveToolWork(db: Database, sessionId: string): boolean {
    const rows = prepareCached(db, `
        SELECT id, content FROM messages
        WHERE session_id = ?
        ORDER BY seq DESC
        LIMIT ?
    `).all(sessionId, TOOL_CALL_UPSERT_LOOKBACK) as Array<Pick<DbMessageRow, 'id' | 'content'>>

    const settledAcpCallIds = new Set<string>()
    const settledClaudeToolUseIds = new Set<string>()
    for (const row of rows) {
        const decoded = decodeMessageContent(row.content)
        // A human turn (web prompt, native user row) starts a new round and
        // closes every tool call older than it — stop, nothing is open.
        if (isUserMessageRow(decoded)) return false

        const claudeData = claudeOutputData(decoded)
        if (claudeData !== null) {
            if (isHiddenClaudeOutput(claudeData)) continue
            if (claudeData.type === 'user') {
                if (!collectClaudeToolResultIds(claudeData, settledClaudeToolUseIds)) return false
                continue
            }
            if (claudeData.type === 'result') {
                // Turn-end marker: everything newer was walked already, so the
                // calls of this finished turn are settled. Idle sessions end
                // here, which keeps the sweep's every-tick scan to one row.
                return false
            }
            if (claudeData.type === 'assistant'
                && claudeAssistantHasOpenToolUse(claudeData, settledClaudeToolUseIds)) {
                return true
            }
            continue
        }

        const resultCallId = toolCallResultCallId(decoded)
        if (resultCallId !== null) {
            settledAcpCallIds.add(resultCallId)
            continue
        }
        const callId = getToolCallId(decoded)
        if (callId !== null && !settledAcpCallIds.has(callId) && !isTerminalToolCallRow(decoded)) {
            return true
        }
    }
    return false
}

/** Merge an incoming tool-call snapshot into a known live row. Shared by the
 *  cache-hit path and the tail-scan path so both produce identical rows. */
function mergeIntoToolCallRow(db: Database, existing: DbMessageRow, content: unknown): UpsertToolCallResult {
    const storedContent = decodeMessageContent(existing.content)
    const mergedContent = truncateOversizedMessageContent(mergeToolCallContent(storedContent, content))
    // A re-emitted tick that changes nothing must not rewrite the row:
    // only observable content changes touch the database.
    if (isDeepStrictEqual(mergedContent, storedContent)) {
        return { message: toStoredMessage(existing), updated: true }
    }
    const encoded = encodeMessageContent(mergedContent)
    // Same in-place content swap as the queued-message edit path
    // (syncNativeQueuedMessage): no new seq, no content_revision bump.
    prepareCached(db, 'UPDATE messages SET content = ? WHERE id = ?').run(encoded, existing.id)
    const row = prepareCached(db, 'SELECT * FROM messages WHERE id = ?').get(existing.id) as DbMessageRow | undefined
    if (!row) throw new Error('Failed to update tool-call message')
    return { message: toStoredMessage(row), updated: true }
}

/** Store one ACP `tool-call` agent message, updating the call's existing row
 *  in place when the same callId is still live in the session tail.
 *
 *  ACP agents re-emit the same call for every state tick; storing each tick as
 *  its own row filled history pages with duplicates the web then folded back
 *  into one card. Updating the single row keeps history pages honest. The
 *  row's id/seq/createdAt/localId never move, so live clients can merge the
 *  rebroadcast by id and stored ordering stays stable. */
export function upsertToolCallMessage(
    db: Database,
    sessionId: string,
    content: unknown,
    callId: string,
    localId?: string,
    createdAt?: number,
    options?: AddMessageOptions
): UpsertToolCallResult {
    return db.transaction(() => {
        const existing = findLiveToolCallRow(db, sessionId, callId)
        if (!existing) {
            return { message: addMessage(db, sessionId, content, localId, undefined, createdAt, undefined, options), updated: false }
        }
        const storedContent = decodeMessageContent(existing.content)
        const mergedContent = truncateOversizedMessageContent(mergeToolCallContent(storedContent, content))
        // A re-emitted tick that changes nothing must not rewrite the row:
        // only observable content changes touch the database.
        if (isDeepStrictEqual(mergedContent, storedContent)) {
            return { message: toStoredMessage(existing), updated: true }
        }
        const encoded = encodeMessageContent(mergedContent)
        // Same in-place content swap as the queued-message edit path
        // (syncNativeQueuedMessage): no new seq, no content_revision bump.
        prepareCached(db, 'UPDATE messages SET content = ? WHERE id = ?').run(encoded, existing.id)
        const row = prepareCached(db, 'SELECT * FROM messages WHERE id = ?').get(existing.id) as DbMessageRow | undefined
        if (!row) throw new Error('Failed to update tool-call message')
        return { message: toStoredMessage(row), updated: true }
    })()
}

/** Shared engines own pending native text. Never overwrite an invoked row. */
export function syncNativeQueuedMessage(db: Database, sessionId: string, localId: string, text: string): StoredMessage {
    return db.transaction(() => {
        const initial = { role: 'user', content: { type: 'text', text }, meta: { sentFrom: 'cli', isNativeQueuedMessage: true } }
        const message = addMessage(db, sessionId, initial, localId)
        if (message.invokedAt !== null) return message
        // Native text edits must not erase Web attachments or origin metadata.
        const prior = z.object({ role: z.literal('user'), content: z.object({ type: z.literal('text') }).passthrough() }).passthrough().safeParse(message.content)
        const content = prior.success ? { ...prior.data, content: { ...prior.data.content, text } } : initial
        const encoded = encodeMessageContent(truncateOversizedMessageContent(content))
        prepareCached(db, 'UPDATE messages SET content = ? WHERE session_id = ? AND local_id = ? AND invoked_at IS NULL')
            .run(encoded, sessionId, localId)
        return { ...message, content }
    })()
}

export function copyMessageToSession(
    db: Database,
    sessionId: string,
    message: CopyStoredMessageInput
): StoredMessage {
    return runInTransaction(db, () => {
        const createdAt = Number.isFinite(message.createdAt) ? message.createdAt : Date.now()
        const nextSeq = getMaxSeq(db, sessionId) + 1

        let localId = message.localId
        if (localId) {
            const collision = prepareCached(db,
                'SELECT 1 FROM messages WHERE session_id = ? AND local_id = ? LIMIT 1'
            ).get(sessionId, localId) as { 1: number } | undefined
            if (collision) {
                // 中文注释：重复会话合并时如果 localId 撞车，给复制进目标会话的消息生成一个新 localId，避免误判成同一条已存在消息。
                localId = `${localId}:merged:${randomUUID().slice(0, 8)}`
            }
        }

        if (message.scheduledAt != null && !localId && message.invokedAt === null) {
            // 中文注释：未来计划消息仍需要 ack 路径；异常情况下若源数据缺少 localId，这里补一个稳定可写的新值以保留调度语义。
            localId = `merged-scheduled:${randomUUID()}`
        }

        const invokedAt = localId ? message.invokedAt : (message.invokedAt ?? createdAt)
        const id = randomUUID()
        prepareCached(db, `
            INSERT INTO messages (
                id, session_id, content, created_at, received_at, agent_delivered, joined_turn,
                seq, local_id, invoked_at, scheduled_at, delivery_state
            ) VALUES (
                @id, @session_id, @content, @created_at, @received_at, @agent_delivered, @joined_turn,
                @seq, @local_id, @invoked_at, @scheduled_at, @delivery_state
            )
        `).run({
            id,
            session_id: sessionId,
            // Lossless re-encode only — copies move existing history between
            // sessions, so no truncation here even for pre-codec oversized rows.
            content: encodeMessageContent(message.content),
            created_at: createdAt,
            // Carried, not re-stamped (#1717). A copy moves existing history
            // between sessions, so its hub arrival and its delivery
            // disposition belong to the original event — re-stamping arrival
            // at copy time made every copied row look like it reached the hub
            // now, which put a copied footer after the copied reply that
            // answered it. Falls back to `created_at` for pre-column history.
            received_at: message.receivedAt ?? createdAt,
            agent_delivered: message.agentDelivered ?? null,
            joined_turn: message.joinedTurn ?? null,
            seq: nextSeq,
            local_id: localId ?? null,
            invoked_at: invokedAt ?? null,
            scheduled_at: message.scheduledAt ?? null,
            delivery_state: message.deliveryState ?? 'queued'
        })
        indexMessageContent(db, {
            id,
            sessionId,
            content: message.content,
            seq: nextSeq,
            createdAt,
            invokedAt: invokedAt ?? null
        })

        const row = prepareCached(db, 'SELECT * FROM messages WHERE id = ?').get(id) as DbMessageRow | undefined
        if (!row) {
            throw new Error('Failed to copy message into target session')
        }

        // Copies preserve the source display timestamp, so a new high-seq row can
        // still land behind a Web client's cached composite tail cursor. Mark the
        // target history as structurally changed so incremental readers reset.
        recordUserMessage(db, sessionId, message.content, createdAt)
        bumpMessageEpoch(db, sessionId)
        return toStoredMessage(row)
    })
}

/**
 * Batch-hydrate a fork child: one transaction, contiguous seq allocation,
 * single epoch bump. Avoids O(n) max-seq lookups and epoch writes.
 */
export function copyMessagesToSession(
    db: Database,
    sessionId: string,
    messages: CopyStoredMessageInput[]
): number {
    if (messages.length === 0) return 0

    return db.transaction(() => {
        let nextSeq = getMaxSeq(db, sessionId) + 1
        const insert = prepareCached(db, `
            INSERT INTO messages (
                id, session_id, content, created_at, received_at, agent_delivered, joined_turn,
                seq, local_id, invoked_at, scheduled_at, delivery_state
            ) VALUES (
                @id, @session_id, @content, @created_at, @received_at, @agent_delivered, @joined_turn,
                @seq, @local_id, @invoked_at, @scheduled_at, @delivery_state
            )
        `)
        const collisionCheck = prepareCached(db,
            'SELECT 1 FROM messages WHERE session_id = ? AND local_id = ? LIMIT 1'
        )

        for (const message of messages) {
            const createdAt = Number.isFinite(message.createdAt) ? message.createdAt : Date.now()
            let localId = message.localId
            if (localId) {
                const collision = collisionCheck.get(sessionId, localId) as { 1: number } | undefined
                if (collision) {
                    localId = `${localId}:merged:${randomUUID().slice(0, 8)}`
                }
            }
            if (message.scheduledAt != null && !localId && message.invokedAt === null) {
                localId = `merged-scheduled:${randomUUID()}`
            }
            const invokedAt = localId ? message.invokedAt : (message.invokedAt ?? createdAt)
            const id = randomUUID()
            insert.run({
                id,
                session_id: sessionId,
                content: encodeMessageContent(message.content),
                created_at: createdAt,
                // Carried, not re-stamped — same reasoning as the single-row
                // copy above: a batch copy (fork hydration) also moves
                // EXISTING history, so its hub arrival and delivery
                // disposition belong to the original event, not to the
                // moment it was copied (#1717 cold-review round 34).
                received_at: message.receivedAt ?? createdAt,
                agent_delivered: message.agentDelivered ?? null,
                joined_turn: message.joinedTurn ?? null,
                seq: nextSeq,
                local_id: localId ?? null,
                invoked_at: invokedAt ?? null,
                scheduled_at: message.scheduledAt ?? null,
                delivery_state: message.deliveryState ?? 'queued'
            })
            indexMessageContent(db, {
                id,
                sessionId,
                content: message.content,
                seq: nextSeq,
                createdAt,
                invokedAt: invokedAt ?? null
            })
            recordUserMessage(db, sessionId, message.content, createdAt)
            nextSeq += 1
        }

        bumpMessageEpoch(db, sessionId)
        return messages.length
    })()
}

export function getMessages(
    db: Database,
    sessionId: string,
    limit: number = 200
): StoredMessage[] {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, limit)) : 200

    const rows = prepareCached(db,
        'SELECT * FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT ?'
    ).all(sessionId, safeLimit) as DbMessageRow[]

    return rows.reverse().map(toStoredMessage)
}

export function getAllMessages(
    db: Database,
    sessionId: string
): StoredMessage[] {
    const rows = prepareCached(db,
        'SELECT * FROM messages WHERE session_id = ? ORDER BY seq ASC'
    ).all(sessionId) as DbMessageRow[]

    return rows.map(toStoredMessage)
}

/**
 * Every message the agent was actually handed, oldest first (#1717).
 *
 * For "has anything answered this blocker?". A recency-bounded scan cannot
 * answer that across a merge: `mergeSessionMessages` shifts the destination's
 * seqs above every source row, so the newest-by-seq window can hold nothing but
 * destination messages while the reply that answered the blocker sits below it.
 * `invoked_at IS NOT NULL` is a necessary condition for a delivered reply, and
 * delivered operator prompts are a small fraction of a transcript, so this is
 * selective enough to take unbounded and exact rather than bounded and wrong.
 */
export function getInvokedMessages(
    db: Database,
    sessionId: string
): StoredMessage[] {
    const rows = prepareCached(db,
        'SELECT * FROM messages WHERE session_id = ? AND invoked_at IS NOT NULL ORDER BY seq ASC'
    ).all(sessionId) as DbMessageRow[]

    return rows.map(toStoredMessage)
}

export function getMessagesAfterSeq(
    db: Database,
    sessionId: string,
    afterSeq: number
): StoredMessage[] {
    const rows = prepareCached(db,
        'SELECT * FROM messages WHERE session_id = ? AND seq > ? ORDER BY seq ASC'
    ).all(sessionId, afterSeq) as DbMessageRow[]

    return rows.map(toStoredMessage)
}

/**
 * One bounded page of a transcript, oldest-of-the-page first (#1717).
 *
 * For a caller reading an entire long transcript who wants to yield the
 * event loop between chunks rather than decode everything in one
 * synchronous pass — see `getMessagesAfterSeq` for the unbounded
 * equivalent used where exactness within one call is required instead.
 */
export function getMessagesPage(
    db: Database,
    sessionId: string,
    afterSeq: number,
    limit: number
): StoredMessage[] {
    const rows = prepareCached(db,
        'SELECT * FROM messages WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?'
    ).all(sessionId, afterSeq, limit) as DbMessageRow[]

    return rows.map(toStoredMessage)
}

/** Current seq for a message that still lives on this session (merge-stable id). */
export function getMessageSeqById(
    db: Database,
    sessionId: string,
    messageId: string
): number | null {
    const row = prepareCached(db,
        'SELECT seq FROM messages WHERE id = ? AND session_id = ?'
    ).get(messageId, sessionId) as { seq: number } | undefined
    return row ? row.seq : null
}

export function getMessageById(
    db: Database,
    sessionId: string,
    messageId: string
): StoredMessage | null {
    const row = db.prepare(
        'SELECT * FROM messages WHERE id = ? AND session_id = ?'
    ).get(messageId, sessionId) as DbMessageRow | undefined
    return row ? toStoredMessage(row) : null
}

export function getFirstMessages(
    db: Database,
    sessionId: string,
    limit: number = 50
): StoredMessage[] {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, limit)) : 50

    const rows = prepareCached(db,
        'SELECT * FROM messages WHERE session_id = ? ORDER BY seq ASC LIMIT ?'
    ).all(sessionId, safeLimit) as DbMessageRow[]

    return rows.map(toStoredMessage)
}

/** CLI reconnect backfill: returns messages above the seq cursor that are
 *  deliverable now, i.e. excludes future-scheduled rows (scheduled_at > now).
 *  Without this filter, a CLI reconnect between schedule time and release time
 *  would replay future-scheduled rows via the normal message stream and the
 *  runner would consume them immediately, bypassing the mature-scan path.
 *  Only the CLI backfill route should use this; the Web thread API still calls
 *  byPosition / getMessages and needs the full set so scheduled rows surface in
 *  the queued floating bar. */
export function getDeliverableMessagesAfter(
    db: Database,
    sessionId: string,
    afterSeq: number,
    now: number,
    limit: number = 200
): StoredMessage[] {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, limit)) : 200
    const safeAfterSeq = Number.isFinite(afterSeq) ? afterSeq : 0

    const rows = prepareCached(db, `
        SELECT * FROM messages
        WHERE session_id = ?
          AND seq > ?
          AND (scheduled_at IS NULL OR scheduled_at <= ?)
          AND delivery_state = 'queued'
        ORDER BY seq ASC
        LIMIT ?
    `).all(sessionId, safeAfterSeq, now, safeLimit) as DbMessageRow[]

    return rows.map(toStoredMessage)
}

/** How far back to look for a stream's replaceable snapshots.
 *
 *  The CLI re-sends a growing reasoning buffer every few hundred milliseconds,
 *  so the previous snapshot of a stream is always among the newest rows of its
 *  session. Scanning a bounded tail keeps this off the hot path on sessions
 *  with tens of thousands of messages; anything older than the window is left
 *  alone, which errs toward keeping data. */
const REASONING_SNAPSHOT_LOOKBACK = 50

/** Drop the replaceable snapshots of one reasoning stream.
 *
 *  Only messages explicitly marked live are eligible, and `keepMessageId` is
 *  always spared. Callers run this *after* storing the message that supersedes
 *  them, so the stream never passes through a moment with no row at all — the
 *  two statements are separate transactions, and a crash between them must not
 *  be able to take the whole stream with it. Returns how many rows were
 *  removed. */
export function deleteLiveReasoningSnapshots(
    db: Database,
    sessionId: string,
    streamId: string,
    keepMessageId?: string
): number {
    if (db.inTransaction) {
        invalidateLiveTail(db, sessionId)
        const rows = prepareCached(db, `
            SELECT id, content FROM messages
            WHERE session_id = ?
            ORDER BY seq DESC
            LIMIT ?
        `).all(sessionId, REASONING_SNAPSHOT_LOOKBACK) as Array<Pick<DbMessageRow, 'id' | 'content'>>

        const staleIds = rows
            .filter((row) => row.id !== keepMessageId
                && getLiveReasoningStreamId(decodeMessageContent(row.content)) === streamId)
            .map((row) => row.id)
        if (staleIds.length === 0) return 0
        invalidateClaudeToolUseScans(db, sessionId)

        const placeholders = staleIds.map(() => '?').join(', ')
        const result = prepareCached(db,
            `DELETE FROM messages WHERE session_id = ? AND id IN (${placeholders})`
        ).run(sessionId, ...staleIds)
        return Number(result.changes)
    }

    const tail = getOrWarmLiveTail(db, sessionId)
    const streamIds = tail.reasoningSnapshots.get(streamId)
    if (!streamIds || streamIds.size === 0) return 0

    const staleIds = Array.from(streamIds).filter((id) => id !== keepMessageId)
    if (staleIds.length === 0) return 0
    invalidateClaudeToolUseScans(db, sessionId)

    const placeholders = staleIds.map(() => '?').join(', ')
    const result = prepareCached(db,
        `DELETE FROM messages WHERE session_id = ? AND id IN (${placeholders})`
    ).run(sessionId, ...staleIds)

    const staleSet = new Set(staleIds)
    tail.tailRows = tail.tailRows.filter((row) => !staleSet.has(row.id))
    const lookback = Math.max(TOOL_CALL_UPSERT_LOOKBACK, REASONING_SNAPSHOT_LOOKBACK)
    if (tail.tailRows.length < lookback) {
        const oldestSeq = tail.tailRows[0]?.seq ?? (tail.headSeq + 1)
        if (oldestSeq > 1) {
            const olderRows = prepareCached(db, `
                SELECT id, seq, content FROM messages
                WHERE session_id = ? AND seq < ?
                ORDER BY seq DESC
                LIMIT ?
            `).all(sessionId, oldestSeq, lookback - tail.tailRows.length) as Array<Pick<DbMessageRow, 'id' | 'seq' | 'content'>>
            if (olderRows.length > 0) {
                const prefix: TailRowMeta[] = []
                for (let i = olderRows.length - 1; i >= 0; i -= 1) {
                    const row = olderRows[i]!
                    prefix.push(classifyTailRow(row.id, row.seq, decodeMessageContent(row.content)))
                }
                tail.tailRows = [...prefix, ...tail.tailRows]
            }
        }
    }
    rebuildTailIndexes(tail)
    if (tail.headId && staleSet.has(tail.headId)) {
        invalidateLiveTail(db, sessionId)
    }
    return Number(result.changes)
}

/** Drop the replaceable live snapshots of one text stream.
 *
 *  Mirrors the reasoning sweep: the CLI re-sends an open text segment as a
 *  growing `live` snapshot under a stable id on every typing pause, and the
 *  boundary flush re-sends the full text under the same id without the live
 *  marker. Without this sweep every pause >1s left a stale prefix row in the
 *  transcript forever. Plain text messages (no stream id) never match.
 *
 *  This is only called from inside addMessageSweepingLiveSnapshots's
 *  transaction, so it takes the transactional path everywhere: invalidate the
 *  live-tail cache (its indexed ids are about to be deleted) and scan the
 *  same bounded lookback window the reasoning sweep uses. */
export function deleteLiveTextSnapshots(
    db: Database,
    sessionId: string,
    streamId: string,
    keepMessageId?: string
): number {
    if (db.inTransaction) {
        invalidateLiveTail(db, sessionId)
    }
    const rows = prepareCached(db, `
        SELECT id, content FROM messages
        WHERE session_id = ?
        ORDER BY seq DESC
        LIMIT ?
    `).all(sessionId, REASONING_SNAPSHOT_LOOKBACK) as Array<Pick<DbMessageRow, 'id' | 'content'>>

    const staleIds = rows
        .filter((row) => row.id !== keepMessageId
            && getTextLiveStreamId(decodeMessageContent(row.content)) === streamId)
        .map((row) => row.id)
    if (staleIds.length === 0) return 0
    invalidateClaudeToolUseScans(db, sessionId)

    const placeholders = staleIds.map(() => '?').join(', ')
    const result = prepareCached(db,
        `DELETE FROM messages WHERE session_id = ? AND id IN (${placeholders})`
    ).run(sessionId, ...staleIds)
    return Number(result.changes)
}

export type AddMessageSweepResult = {
    message: StoredMessage
    /** Discriminates against UpsertToolCallResult at the call site. */
    updated: false
    /** Replaceable live snapshot rows retired by the same transaction. */
    sweptSnapshots: number
}

/** Store a message and retire the live snapshots its streams supersede, in
 *  one transaction (INSERT first, then DELETE).
 *
 *  The CLI streams reasoning and text as growing `live` snapshots under a
 *  stable id; every stored stream message makes the earlier snapshots of
 *  that same id dead weight, and the settled message that closes the stream
 *  is never live so it always survives. Doing both statements in a single
 *  transaction is strictly crash-safer than the previous two-commit sequence
 *  (insert, then sweep): a crash now rolls back both, so the stream cannot
 *  lose its newest row either. */
export function addMessageSweepingLiveSnapshots(
    db: Database,
    sessionId: string,
    content: unknown,
    localId?: string,
    scheduledAt?: number | null,
    createdAt?: number,
    options?: AddMessageOptions
): AddMessageSweepResult {
    return db.transaction(() => {
        const message = addMessage(db, sessionId, content, localId, scheduledAt, createdAt, undefined, options)
        let sweptSnapshots = 0
        const reasoningStreamId = getReasoningStreamId(content)
        const textStreamId = getTextStreamId(content)
        const headSeq = reasoningStreamId !== null || textStreamId !== null
            ? getMaxSeq(db, sessionId)
            : message.seq
        if (reasoningStreamId !== null) {
            sweptSnapshots += deleteLiveReasoningSnapshots(db, sessionId, reasoningStreamId, message.id)
        }
        if (textStreamId !== null) {
            sweptSnapshots += deleteLiveTextSnapshots(db, sessionId, textStreamId, message.id)
        }
        // A duplicate local ID can return an older row while the sweep
        // deletes the current head. Invalidate cursors before seq is reused.
        if (sweptSnapshots > 0 && message.seq < headSeq && getMaxSeq(db, sessionId) < headSeq) {
            bumpMessageEpoch(db, sessionId)
        }
        return { message, updated: false as const, sweptSnapshots }
    })()
}

export type BackfillPairRowInput = {
    /** Full agent-message envelope stored as the row's content. */
    content: unknown
    /** Stable resend key: the (session, localId) pair stores once. */
    localId: string
    /** Epoch ms the row is stored invoked at (the part's own timestamp). */
    createdAt: number
}

export type AddBackfilledToolCallPairResult = {
    call: StoredMessage
    result: StoredMessage
    /** True when this transaction inserted the row; false when the local id
     *  already held one, returned untouched. */
    callInserted: boolean
    resultInserted: boolean
}

/** Store one backfilled tool call and its result in ONE transaction.
 *
 *  The two rows are one unit of work: a call without its result leaves a
 *  completed card with no output, and the CLI retries the pair under the
 *  same local ids, so the insert is deduplicated by them (an existing row is
 *  returned untouched — a resend of a pair whose acknowledgement was lost
 *  stores nothing new) and both rows land already invoked at their stamped
 *  createdAt, like a localId-less insert (the CLI never emits the
 *  messages-consumed ack for these). A failure while inserting either row
 *  rolls the transaction back, leaving neither half behind. */
export function addBackfilledToolCallPair(
    db: Database,
    sessionId: string,
    call: BackfillPairRowInput,
    result: BackfillPairRowInput
): AddBackfilledToolCallPairResult {
    return db.transaction(() => {
        const callExisted = Boolean(prepareCached(db,
            'SELECT 1 FROM messages WHERE session_id = ? AND local_id = ? LIMIT 1'
        ).get(sessionId, call.localId))
        const callRow = addMessage(db, sessionId, call.content, call.localId, undefined, call.createdAt, undefined, { invokedAtInsert: true })
        const resultExisted = Boolean(prepareCached(db,
            'SELECT 1 FROM messages WHERE session_id = ? AND local_id = ? LIMIT 1'
        ).get(sessionId, result.localId))
        const resultRow = addMessage(db, sessionId, result.content, result.localId, undefined, result.createdAt, undefined, { invokedAtInsert: true })
        return { call: callRow, result: resultRow, callInserted: !callExisted, resultInserted: !resultExisted }
    })()
}

/** Paginate messages by COALESCE(invoked_at, created_at) DESC, seq DESC.
 *  Results are returned in ascending display order. */
export function getMessagesByPosition(
    db: Database,
    sessionId: string,
    limit: number,
    before?: MessagePosition
): StoredMessage[] {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, limit)) : 200
    const beforeClause = before
        ? 'AND (COALESCE(invoked_at, created_at) < @beforeAt OR (COALESCE(invoked_at, created_at) = @beforeAt AND seq < @beforeSeq))'
        : ''
    const rows = prepareCached(db, `
        SELECT *, COALESCE(invoked_at, created_at) AS position_at
        FROM messages
        WHERE session_id = @sessionId
          ${beforeClause}
        ORDER BY position_at DESC, seq DESC
        LIMIT @limit
    `).all({
        sessionId,
        beforeAt: before?.at ?? null,
        beforeSeq: before?.seq ?? null,
        limit: safeLimit
    }) as DbMessageRow[]
    // Reverse so results are in ascending display order (oldest first)
    return rows.reverse().map(toStoredMessage)
}

/** Return messages strictly after a display-position cursor in ascending order.
 *  `until`, when supplied, is an inclusive fixed snapshot head so a catch-up
 *  loop does not chase messages appended while it is running. */
export function getMessagesAfterPosition(
    db: Database,
    sessionId: string,
    limit: number,
    after: MessagePosition,
    until?: MessagePosition
): StoredMessage[] {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, limit)) : 200
    const untilClause = until
        ? `AND (
            COALESCE(invoked_at, created_at) < @untilAt
            OR (COALESCE(invoked_at, created_at) = @untilAt AND seq <= @untilSeq)
        )`
        : ''
    const rows = prepareCached(db, `
        SELECT *, COALESCE(invoked_at, created_at) AS position_at
        FROM messages
        WHERE session_id = @sessionId
          AND (
            COALESCE(invoked_at, created_at) > @afterAt
            OR (COALESCE(invoked_at, created_at) = @afterAt AND seq > @afterSeq)
          )
          ${untilClause}
        ORDER BY position_at ASC, seq ASC
        LIMIT @limit
    `).all({
        sessionId,
        afterAt: after.at,
        afterSeq: after.seq,
        untilAt: until?.at ?? null,
        untilSeq: until?.seq ?? null,
        limit: safeLimit
    }) as DbMessageRow[]
    return rows.map(toStoredMessage)
}

export function getNewestMessagePosition(db: Database, sessionId: string): MessagePosition | null {
    const row = prepareCached(db, `
        SELECT COALESCE(invoked_at, created_at) AS position_at, seq
        FROM messages
        WHERE session_id = ?
        ORDER BY position_at DESC, seq DESC
        LIMIT 1
    `).get(sessionId) as { position_at: number; seq: number } | undefined
    return row ? { at: row.position_at, seq: row.seq } : null
}

export function getMessageEpoch(db: Database, sessionId: string): number {
    const row = prepareCached(db,
        'SELECT epoch FROM message_epochs WHERE session_id = ?'
    ).get(sessionId) as { epoch: number } | undefined
    return row?.epoch ?? 0
}

export function bumpMessageEpoch(db: Database, sessionId: string): number {
    invalidateLiveTail(db, sessionId)
    invalidateClaudeToolUseScans(db, sessionId)
    prepareCached(db, `
        INSERT INTO message_epochs (session_id, epoch)
        VALUES (?, 1)
        ON CONFLICT(session_id) DO UPDATE SET epoch = epoch + 1
    `).run(sessionId)
    return getMessageEpoch(db, sessionId)
}

// The display epoch must change for a backdated append, but usage indexing
// walks by seq. Retain valid persisted cursors and identify consecutive
// append epochs so in-flight scans can finish their original sequence range.
function bumpAppendEpoch(db: Database, sessionId: string): void {
    const current = bumpMessageEpoch(db, sessionId)
    const previous = current - 1
    prepareCached(db, `
        INSERT INTO usage_append_epochs (session_id, first_epoch, last_epoch)
        VALUES (?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
            first_epoch = CASE WHEN usage_append_epochs.last_epoch = excluded.first_epoch
                THEN usage_append_epochs.first_epoch ELSE excluded.first_epoch END,
            last_epoch = excluded.last_epoch
    `).run(sessionId, previous, current)
    prepareCached(db, 'UPDATE usage_scan_state SET message_epoch = ? WHERE session_id = ? AND message_epoch = ?')
        .run(current, sessionId, previous)
}

export function getMessageRewriteEpoch(db: Database, sessionId: string, messageEpoch: number): number {
    const row = prepareCached(db, 'SELECT first_epoch FROM usage_append_epochs WHERE session_id = ? AND last_epoch = ?')
        .get(sessionId, messageEpoch) as { first_epoch: number } | null
    return row?.first_epoch ?? messageEpoch
}

/** Returns user messages that have a localId but no invoked_at.
 *  Includes future scheduled messages — used to surface all queued messages
 *  (including scheduled) for the Web floating bar on refresh / secondary clients. */
export function getUninvokedLocalMessages(
    db: Database,
    sessionId: string,
    options?: { deliverableOnly?: boolean }
): StoredMessage[] {
    const deliverableClause = options?.deliverableOnly ? " AND delivery_state = 'queued'" : ''
    const rows = prepareCached(db,
        `SELECT * FROM messages WHERE session_id = ? AND invoked_at IS NULL AND local_id IS NOT NULL${deliverableClause} ORDER BY seq ASC`
    ).all(sessionId) as DbMessageRow[]
    return rows.map(toStoredMessage)
}

export type LocalMessageState = {
    localId: string
    invokedAt: number | null
    deliveryState?: string | null
}

export function getLocalMessageStates(
    db: Database,
    sessionId: string,
    localIds: string[]
): LocalMessageState[] {
    if (localIds.length === 0) {
        return []
    }
    const placeholders = localIds.map(() => '?').join(', ')
    const rows = prepareCached(db, `
        SELECT local_id, invoked_at, delivery_state
        FROM messages
        WHERE session_id = ? AND local_id IN (${placeholders})
        ORDER BY seq ASC
    `).all(sessionId, ...localIds) as Array<{
        local_id: string
        invoked_at: number | null
        delivery_state: string | null
    }>
    return rows.map((row) => ({
        localId: row.local_id,
        invokedAt: row.invoked_at,
        ...(row.delivery_state && row.delivery_state !== 'queued'
            ? { deliveryState: row.delivery_state }
            : {})
    }))
}

/** Returns scheduled messages across all sessions whose scheduled_at <= beforeTime
 *  and have not yet been invoked.  Used by the hub tick to emit mature messages to CLI.
 *  Ordered by scheduled_at ASC (oldest first). */
export function getMatureScheduledMessages(
    db: Database,
    beforeTime: number
): StoredMessage[] {
    const rows = prepareCached(db,
        "SELECT * FROM messages WHERE scheduled_at IS NOT NULL AND scheduled_at <= ? AND invoked_at IS NULL AND delivery_state = 'queued' ORDER BY scheduled_at ASC"
    ).all(beforeTime) as DbMessageRow[]
    return rows.map(toStoredMessage)
}

/** Returns immediate-queued local messages for a session — i.e. rows that have
 *  no scheduled_at (scheduled_at IS NULL).  Used by the session-end sweep
 *  (sweepImmediateQueuedOnSessionEnd): these are messages the user posted to a
 *  CLI session that ended before the runner consumed them, so they cannot ever
 *  be delivered and must be force-invoked to clear the floating bar.
 *
 *  Scoped to role='user' on purpose. Some agent session events (the opencode
 *  compaction ":started" status) also carry a durable localId but have no ack
 *  path — nothing ever flips their invoked_at — so without this scope they
 *  matched "queued prompt" selections forever: the session-end sweep would
 *  force-invoke them at reopen time, restamping their display position
 *  (COALESCE(invoked_at, created_at)) to "now" and resurfacing days-old events
 *  at the bottom of the thread as if they had just arrived. Session events are
 *  already stored and rendered; they are never deliverable prompts and must
 *  keep their original position. The check unwraps role-wrapped envelopes via
 *  unwrapRoleWrappedRecordEnvelope, the same helper the delivery/export paths
 *  use (isQueuedUserMessage), so both sides agree on what a queued user prompt
 *  is even if a row stores the role inside an envelope. It runs on the decoded
 *  content rather than json_extract in SQL because compressed rows store
 *  content as a zstd BLOB, which SQLite's JSON functions reject ("malformed
 *  JSON").
 *
 *  Scheduled rows (scheduled_at IS NOT NULL) are *deliberately excluded*, mature
 *  or not.  The mature-scan path (releaseMatureScheduledMessages) is the sole
 *  emit channel for scheduled rows and it does not write invoked_at — the CLI
 *  ack does.  If the session-end sweep stamped a mature scheduled row as
 *  invoked, a subsequent CLI re-attach would never see the row in the
 *  mature-scan results (it filters on invoked_at IS NULL), and the user's
 *  scheduled prompt would be silently dropped.  See HAPI Bot R4 finding. */
export function getImmediateQueuedLocalMessages(
    db: Database,
    sessionId: string
): StoredMessage[] {
    const rows = prepareCached(db, `
        SELECT * FROM messages
        WHERE session_id = ?
          AND invoked_at IS NULL
          AND local_id IS NOT NULL
          AND scheduled_at IS NULL
          AND delivery_state = 'queued'
        ORDER BY seq ASC
    `).all(sessionId) as DbMessageRow[]
    return rows.map(toStoredMessage)
        .filter((message) => unwrapRoleWrappedRecordEnvelope(message.content)?.role === 'user')
}

/**
 * Total messages persisted for a session - any role, any state (including
 * future-scheduled and never-invoked queued rows). Used as the
 * "is this session non-trivial?" signal for the cursor migrator's size
 * sanity check; intentionally broad so a session with 6 000 unread agent
 * outputs and zero invoked user turns still counts as non-trivial.
 * tiann/hapi#872.
 */
export function countMessages(db: Database, sessionId: string): number {
    const row = prepareCached(db,
        'SELECT COUNT(*) AS count FROM messages WHERE session_id = ?'
    ).get(sessionId) as { count: number } | undefined
    return row?.count ?? 0
}

/** Count uninvoked local messages scheduled for a future time (session list indicator). */
export function countFutureScheduledLocalMessages(
    db: Database,
    sessionId: string,
    now: number
): number {
    const row = prepareCached(db, `
        SELECT COUNT(*) AS count
        FROM messages
        WHERE session_id = ?
          AND invoked_at IS NULL
          AND local_id IS NOT NULL
          AND scheduled_at IS NOT NULL
          AND scheduled_at > ?
          AND delivery_state = 'queued'
    `).get(sessionId, now) as { count: number } | undefined
    return row?.count ?? 0
}

/** Batch variant for GET /sessions — one query for all session IDs in a namespace. */
export function countFutureScheduledBySessionIds(
    db: Database,
    sessionIds: string[],
    now: number
): Map<string, number> {
    const counts = new Map<string, number>()
    if (sessionIds.length === 0) {
        return counts
    }

    const placeholders = sessionIds.map(() => '?').join(',')
    const rows = prepareCached(db, `
        SELECT session_id, COUNT(*) AS count
        FROM messages
        WHERE session_id IN (${placeholders})
          AND invoked_at IS NULL
          AND local_id IS NOT NULL
          AND scheduled_at IS NOT NULL
          AND scheduled_at > ?
          AND delivery_state = 'queued'
        GROUP BY session_id
    `).all(...sessionIds, now) as { session_id: string; count: number }[]

    for (const row of rows) {
        counts.set(row.session_id, row.count)
    }
    return counts
}

/** Earliest future scheduled_at per session (session-list clock tooltip). */
export function minFutureScheduledAtBySessionIds(
    db: Database,
    sessionIds: string[],
    now: number
): Map<string, number> {
    const nextAt = new Map<string, number>()
    if (sessionIds.length === 0) {
        return nextAt
    }

    const placeholders = sessionIds.map(() => '?').join(',')
    const rows = prepareCached(db, `
        SELECT session_id, MIN(scheduled_at) AS next_at
        FROM messages
        WHERE session_id IN (${placeholders})
          AND invoked_at IS NULL
          AND local_id IS NOT NULL
          AND scheduled_at IS NOT NULL
          AND scheduled_at > ?
          AND delivery_state = 'queued'
        GROUP BY session_id
    `).all(...sessionIds, now) as { session_id: string; next_at: number }[]

    for (const row of rows) {
        nextAt.set(row.session_id, row.next_at)
    }
    return nextAt
}

export function getMaxSeq(db: Database, sessionId: string): number {
    const row = prepareCached(db,
        'SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM messages WHERE session_id = ?'
    ).get(sessionId) as { maxSeq: number } | undefined
    return row?.maxSeq ?? 0
}

/** Lowest seq still stored for the session (null when the session is empty). */
export function getMinSeq(db: Database, sessionId: string): number | null {
    const row = db.prepare(
        'SELECT MIN(seq) AS minSeq FROM messages WHERE session_id = ?'
    ).get(sessionId) as { minSeq: number | null } | undefined
    return row?.minSeq ?? null
}

export type CancelQueuedMessageResult =
    | { status: 'cancelled'; localId: string | null }
    | { status: 'invoked'; message: StoredMessage }
    | { status: 'busy'; localId: string }

/** Delete a queued (invoked_at IS NULL) message by session + message id.
 *
 * Runs inside a transaction to eliminate the SELECT-then-DELETE race window.
 * Returns a discriminated union so callers can distinguish two zero-delete cases:
 *   - 'cancelled': row was absent (already cancelled, or wrong id/session) — treat as success.
 *   - 'invoked':   row exists but invoked_at IS NOT NULL (CLI consumed it first) —
 *                  caller must revert any optimistic removal using the returned row,
 *                  not a stale client-side snapshot, so invokedAt is authoritative.
 *
 * The invoked_at IS NULL guard ensures cancel and invoke are mutually exclusive at
 * the DB level (first-write-wins, mirrors markMessagesInvoked). */
export function cancelQueuedMessage(
    db: Database,
    sessionId: string,
    messageId: string
): CancelQueuedMessageResult {
    return db.transaction(() => {
        // Accept either the server-assigned uuid (id) or the client localId.
        // This handles the pre-echo window where the web client still holds
        // msg.id === localId and passes that as the messageId parameter.
        // Note: local_id = ? evaluates to NULL (no match) when local_id IS NULL,
        // which is safe — messages without a localId are inserted with invoked_at set
        // and are never queued, so they cannot reach this code path anyway.
        const row = prepareCached(db, `
            SELECT * FROM messages
            WHERE session_id = ? AND (id = ? OR local_id = ?)
            LIMIT 1
        `).get(sessionId, messageId, messageId) as DbMessageRow | undefined

        if (!row) {
            // Row absent: already cancelled or wrong id — fold into 'cancelled'
            return { status: 'cancelled' as const, localId: null }
        }

        if (row.invoked_at !== null) {
            // CLI already consumed this message before the cancel arrived.
            // Return the full row so the web client can restore authoritative invoked state
            // rather than reverting to a stale queued snapshot (invokedAt: null).
            return { status: 'invoked' as const, message: toStoredMessage(row) }
        }

        const deleted = prepareCached(db, `
            DELETE FROM messages
            WHERE session_id = ? AND (id = ? OR local_id = ?) AND invoked_at IS NULL
        `).run(sessionId, messageId, messageId)

        if (deleted.changes > 0) {
            removeMessageContentSearchIndex(db, row.id)
            bumpMessageEpoch(db, sessionId)
        }

        return { status: 'cancelled' as const, localId: row.local_id }
    })()
}

export type LookupQueuedMessageResult =
    | { status: 'absent' }
    | { status: 'invoked'; message: StoredMessage }
    | { status: 'queued'; localId: string | null; resolvedId: string; scheduledAt: number | null }
    | { status: 'dispatching'; localId: string | null; resolvedId: string; scheduledAt: number | null }
    | { status: 'indeterminate'; localId: string | null; resolvedId: string; scheduledAt: number | null }

/** Look up a queued message without deleting it.
 *
 * Returns one of three discriminated states:
 *   - 'absent':  row not found (already cancelled or wrong id).
 *   - 'invoked': row exists but invoked_at IS NOT NULL (CLI consumed it first).
 *   - 'queued':  row exists and is cancellable; resolvedId is the server-assigned uuid.
 *
 * Used by the service layer to inspect state before issuing a CLI ack round-trip.
 * The actual DELETE (after CLI ack) is performed by deleteQueuedMessageById. */
export function lookupQueuedMessage(
    db: Database,
    sessionId: string,
    messageId: string
): LookupQueuedMessageResult {
    const row = prepareCached(db, `
        SELECT * FROM messages
        WHERE session_id = ? AND (id = ? OR local_id = ?)
        LIMIT 1
    `).get(sessionId, messageId, messageId) as DbMessageRow | undefined

    if (!row) {
        return { status: 'absent' as const }
    }

    if (row.invoked_at !== null) {
        return { status: 'invoked' as const, message: toStoredMessage(row) }
    }

    if (row.delivery_state === 'dispatching') {
        return { status: 'dispatching' as const, localId: row.local_id, resolvedId: row.id, scheduledAt: row.scheduled_at }
    }
    if (row.delivery_state === 'indeterminate') {
        return { status: 'indeterminate' as const, localId: row.local_id, resolvedId: row.id, scheduledAt: row.scheduled_at }
    }

    return { status: 'queued' as const, localId: row.local_id, resolvedId: row.id, scheduledAt: row.scheduled_at }
}

/** Delete a queued (invoked_at IS NULL) message by id or local_id.
 *
 * This is the "confirmed DELETE" step after the service layer has received a
 * CLI ack with removed:true.  Uses the same first-write-wins guard as the
 * original cancelQueuedMessage. */
/** Claim a durable unknown-delivery row for an explicit retry. */
export function claimIndeterminateMessage(
    db: Database,
    sessionId: string,
    messageId: string
): StoredMessage | null {
    return db.transaction(() => {
        const claimed = prepareCached(db, `
            UPDATE messages
            SET delivery_state = 'dispatching'
            WHERE session_id = ?
              AND (id = ? OR local_id = ?)
              AND invoked_at IS NULL
              AND delivery_state = 'indeterminate'
        `).run(sessionId, messageId, messageId)
        if (claimed.changes === 0) return null
        const updated = prepareCached(db, `
            SELECT * FROM messages
            WHERE session_id = ? AND (id = ? OR local_id = ?)
              AND invoked_at IS NULL
              AND delivery_state = 'dispatching'
            LIMIT 1
        `).get(sessionId, messageId, messageId) as DbMessageRow | undefined
        return updated ? toStoredMessage(updated) : null
    })()
}

export function deleteQueuedMessageById(
    db: Database,
    sessionId: string,
    messageId: string
): boolean {
    return db.transaction(() => {
        const row = prepareCached(db, `
            SELECT id FROM messages
            WHERE session_id = ? AND (id = ? OR local_id = ?) AND invoked_at IS NULL
            LIMIT 1
        `).get(sessionId, messageId, messageId) as { id: string } | undefined
        const deleted = prepareCached(db, `
            DELETE FROM messages
            WHERE session_id = ? AND (id = ? OR local_id = ?) AND invoked_at IS NULL
        `).run(sessionId, messageId, messageId)
        if (deleted.changes > 0) {
            if (row) removeMessageContentSearchIndex(db, row.id)
            bumpMessageEpoch(db, sessionId)
            return true
        }
        return false
    })()
}
/** Mark messages as invoked at the given server timestamp.
 *  Only updates rows whose local_id is in localIds.
 *  First-write-wins: rows with a non-NULL invoked_at are not updated.  A duplicate
 *  ack (e.g. a CLI re-emit) would otherwise re-stamp the timestamp and shuffle
 *  the message's position in the byPosition-ordered thread. */
/** Mark rows invoked by the session-end sweep, not by a runtime ACK (#1717). */
export function markMessagesSwept(
    db: Database,
    sessionId: string,
    localIds: string[],
    sweptAt: number
): number {
    if (localIds.length === 0) return 0
    const placeholders = localIds.map(() => '?').join(', ')
    return prepareCached(db,
        `UPDATE messages SET swept_at = ?
         WHERE session_id = ? AND local_id IN (${placeholders})`
    ).run(sweptAt, sessionId, ...localIds).changes
}

export function markMessagesInvoked(
    db: Database,
    sessionId: string,
    localIds: string[],
    invokedAt: number,
    options?: { agentDelivered?: boolean; joinedTurn?: boolean }
): number {
    if (localIds.length === 0) return 0
    return runInTransaction(db, () => {
        const previousHead = getNewestMessagePosition(db, sessionId)
        const placeholders = localIds.map(() => '?').join(', ')
        const changes = prepareCached(db,
            `UPDATE messages
             SET invoked_at = ?,
                 agent_delivered = ?,
                 joined_turn = ?,
                 delivery_state = 'queued'
             WHERE session_id = ?
               AND local_id IN (${placeholders})
               AND invoked_at IS NULL`
        ).run(
            invokedAt,
            options?.agentDelivered === false ? 0 : 1,
            options?.joinedTurn === undefined ? null : Number(options.joinedTurn),
            sessionId,
            ...localIds
        ).changes
        if (changes > 0) {
            const rows = prepareCached(db, `
                SELECT id, session_id, content, created_at, seq, invoked_at
                FROM messages
                WHERE session_id = ? AND local_id IN (${placeholders}) AND invoked_at IS NOT NULL
            `).all(sessionId, ...localIds) as DbMessageRow[]
            // A confirmation can place a row below the head: an agy steer is
            // stamped with its send time, behind later rows. Full (position,
            // seq) order decides ties, and a row confirmed in place is no move.
            if (previousHead && rows.some((row) => row.invoked_at === invokedAt
                && (invokedAt < previousHead.at
                    || (invokedAt === previousHead.at && row.seq < previousHead.seq)))) {
                bumpMessageEpoch(db, sessionId)
            }
            for (const row of rows) {
                indexMessageContent(db, {
                    id: row.id,
                    sessionId: row.session_id,
                    content: decodeMessageContent(row.content),
                    seq: row.seq,
                    createdAt: row.created_at,
                    invokedAt: row.invoked_at
                })
            }
        }
        return changes
    })
}
/** Move an uninvoked steer through its durable delivery states. */
export function setMessagesDeliveryState(
    db: Database,
    sessionId: string,
    localIds: string[],
    state: SteerDeliveryState
): number {
    if (localIds.length === 0) return 0
    const placeholders = localIds.map(() => '?').join(', ')
    const fromStates = state === 'queued'
        ? "'dispatching', 'indeterminate'"
        : state === 'dispatching'
            ? "'queued', 'indeterminate'"
            : "'queued', 'dispatching'"
    return prepareCached(db,
        `UPDATE messages
         SET delivery_state = ?
         WHERE session_id = ?
           AND local_id IN (${placeholders})
           AND invoked_at IS NULL
           AND delivery_state IN (${fromStates})`
    ).run(state, sessionId, ...localIds).changes
}

/** Release confirmation-only state when the owning OpenCode worker ends or is replaced. */
export function markDispatchingMessagesIndeterminate(db: Database, sessionId: string): string[] {
    const rows = prepareCached(db, `
        UPDATE messages SET delivery_state = 'indeterminate'
        WHERE session_id = ? AND delivery_state = 'dispatching'
          AND invoked_at IS NULL AND local_id IS NOT NULL
        RETURNING local_id
    `).all(sessionId) as Array<{ local_id: string }>
    return rows.map(row => row.local_id)
}

/** Hold an ambiguous steer out of automatic replay without claiming delivery. */
export function markMessagesIndeterminate(
    db: Database,
    sessionId: string,
    localIds: string[]
): number {
    return setMessagesDeliveryState(db, sessionId, localIds, 'indeterminate')
}

/** Settle immediate queued rows on an archived clear source without touching
 * scheduled rows, which must remain uninvoked for transfer to the replacement. */
export function markUninvokedImmediateMessages(
    db: Database,
    sessionId: string,
    invokedAt: number
): string[] {
    return runInTransaction(db, () => {
        const rows = prepareCached(db, `
            SELECT local_id FROM messages
            WHERE session_id = ?
              AND local_id IS NOT NULL
              AND scheduled_at IS NULL
              AND invoked_at IS NULL
              AND delivery_state = 'queued'
            ORDER BY seq ASC
        `).all(sessionId) as Array<{ local_id: string }>
        if (rows.length === 0) return []

        prepareCached(db, `
            UPDATE messages
            SET invoked_at = ?
            WHERE session_id = ?
              AND local_id IS NOT NULL
              AND scheduled_at IS NULL
              AND invoked_at IS NULL
              AND delivery_state = 'queued'
        `).run(invokedAt, sessionId)
        const invokedRows = prepareCached(db, `
            SELECT id, session_id, content, created_at, seq, invoked_at
            FROM messages
            WHERE session_id = ? AND local_id IS NOT NULL AND scheduled_at IS NULL AND invoked_at = ?
        `).all(sessionId, invokedAt) as DbMessageRow[]
        for (const row of invokedRows) {
            indexMessageContent(db, {
                id: row.id,
                sessionId: row.session_id,
                content: decodeMessageContent(row.content),
                seq: row.seq,
                createdAt: row.created_at,
                invokedAt: row.invoked_at
            })
        }
        return rows.map((row) => row.local_id)
    })
}
/**
 * Reassign only uninvoked scheduled rows when an archived OpenCode session
 * is replaced by /clear. The transaction preserves ids/localIds so the normal
 * scheduled-message ack path continues on the replacement session.
 */
export function moveUninvokedScheduledMessages(
    db: Database,
    fromSessionId: string,
    toSessionId: string
): number {
    if (fromSessionId === toSessionId) return 0

    const rows = prepareCached(db, `
        SELECT id, content, created_at FROM messages
        WHERE session_id = ?
          AND scheduled_at IS NOT NULL
          AND invoked_at IS NULL
        ORDER BY seq ASC
    `).all(fromSessionId) as Array<{ id: string; content: string | Uint8Array; created_at: number }>
    if (rows.length === 0) return 0

    try {
        db.exec('BEGIN')
        let nextSeq = getMaxSeq(db, toSessionId)
        const update = prepareCached(db, 'UPDATE messages SET session_id = ?, seq = ? WHERE id = ?')
        for (const row of rows) {
            nextSeq += 1
            update.run(toSessionId, nextSeq, row.id)
            recordUserMessage(db, toSessionId, decodeMessageContent(row.content), row.created_at)
        }
        bumpMessageEpoch(db, fromSessionId)
        bumpMessageEpoch(db, toSessionId)
        db.exec('COMMIT')
        return rows.length
    } catch (error) {
        db.exec('ROLLBACK')
        throw error
    }
}

/**
 * Move every still-held prompt to a reserved replacement, preserving FIFO.
 * If both sessions already contain the same non-null localId, the replacement
 * row is authoritative (it represents the retry/new owner) and only the
 * uninvoked source duplicate is discarded.
 */
export function moveUninvokedMessages(db: Database, fromSessionId: string, toSessionId: string): number {
    if (fromSessionId === toSessionId) return 0
    return db.transaction(() => {
        const discarded = prepareCached(db, `
            DELETE FROM messages
            WHERE session_id = ?
              AND invoked_at IS NULL
              AND local_id IS NOT NULL
              AND EXISTS (
                  SELECT 1 FROM messages AS target
                  WHERE target.session_id = ?
                    AND target.local_id = messages.local_id
              )
        `).run(fromSessionId, toSessionId).changes
        const rows = prepareCached(db, `
            SELECT id, session_id, content, created_at FROM messages
            WHERE session_id IN (?, ?) AND invoked_at IS NULL
            -- created_at is millisecond-granularity; rowid is the durable
            -- cross-session insertion order for ties within this database.
            ORDER BY created_at ASC,
                     rowid ASC,
                     seq ASC,
                     id ASC
        `).all(fromSessionId, toSessionId) as Array<{ id: string; session_id: string; content: string | Uint8Array; created_at: number }>
        const moved = rows.filter((row) => row.session_id === fromSessionId).length
        if (discarded === 0 && moved === 0) return 0
        const invokedMax = prepareCached(db, `
            SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM messages
            WHERE session_id = ? AND invoked_at IS NOT NULL
        `).get(toSessionId) as { maxSeq: number }
        let nextSeq = invokedMax.maxSeq
        const update = prepareCached(db, 'UPDATE messages SET session_id = ?, seq = ? WHERE id = ?')
        for (const row of rows) {
            update.run(toSessionId, ++nextSeq, row.id)
            recordUserMessage(db, toSessionId, decodeMessageContent(row.content), row.created_at)
        }
        bumpMessageEpoch(db, fromSessionId)
        bumpMessageEpoch(db, toSessionId)
        return discarded + moved
    })()
}

export function mergeSessionMessages(
    db: Database,
    fromSessionId: string,
    toSessionId: string
): { moved: number; oldMaxSeq: number; newMaxSeq: number } {
    if (fromSessionId === toSessionId) {
        return { moved: 0, oldMaxSeq: 0, newMaxSeq: 0 }
    }

    const oldMaxSeq = getMaxSeq(db, fromSessionId)
    const newMaxSeq = getMaxSeq(db, toSessionId)

    return db.transaction(() => {
        if (newMaxSeq > 0 && oldMaxSeq > 0) {
            // Only `seq` moves. Nothing the notify ordering depends on is a
            // position any more, precisely because this renumbering makes
            // cross-session positions synthetic rather than real (#1717).
            prepareCached(db,
                'UPDATE messages SET seq = seq + ? WHERE session_id = ?'
            ).run(oldMaxSeq, toSessionId)
        }

        const collisions = prepareCached(db, `
            SELECT local_id FROM messages
            WHERE session_id = ? AND local_id IS NOT NULL
            INTERSECT
            SELECT local_id FROM messages
            WHERE session_id = ? AND local_id IS NOT NULL
        `).all(toSessionId, fromSessionId) as Array<{ local_id: string }>

        if (collisions.length > 0) {
            const localIds = collisions.map((row) => row.local_id)
            const placeholders = localIds.map(() => '?').join(', ')
            // Force-invoke the older copy: clearing local_id severs its ack path
            // (markMessagesInvoked matches by local_id), so leaving invoked_at
            // NULL would strand the row in the queued floating bar forever.
            // Use COALESCE so an already-invoked row keeps its server timestamp.
            //
            // A row synthesized this way was never actually handed to the
            // agent — it is settled purely to unstick the floating bar, not
            // because anything happened. Without agent_delivered = 0, it
            // still passes isDeliveredOperatorReply and can stand in as the
            // reply that answered a footer nothing ever actually answered
            // (#1717 cold-review round 36). Only for rows that were still
            // queued: an already-invoked row's recorded delivery state is
            // real evidence and must not be overwritten.
            prepareCached(db,
                `UPDATE messages
                 SET local_id = NULL,
                     agent_delivered = CASE WHEN invoked_at IS NULL THEN 0 ELSE agent_delivered END,
                     invoked_at = COALESCE(invoked_at, created_at)
                 WHERE session_id = ? AND local_id IN (${placeholders})`
            ).run(fromSessionId, ...localIds)
        }

        // Revisions belong to a session, unlike stable message IDs. Translate
        // only unread source outputs above the destination head; already-read
        // history is a baseline and must not light up the destination.
        const source = prepareCached(db, 'SELECT content_revision, read_revision, manual_unread FROM sessions WHERE id = ?')
            .get(fromSessionId) as { content_revision: number; read_revision: number; manual_unread: number }
        const target = prepareCached(db, 'SELECT content_revision FROM sessions WHERE id = ?')
            .get(toSessionId) as { content_revision: number }
        prepareCached(db, `UPDATE messages SET content_revision = CASE WHEN content_revision > ?
            THEN ? + content_revision - ? ELSE 0 END WHERE session_id = ?`)
            .run(source.read_revision, target.content_revision, source.read_revision, fromSessionId)
        const additional = Math.max(0, source.content_revision - source.read_revision)
        prepareCached(db, `UPDATE sessions SET content_revision = content_revision + ?,
            manual_unread = MAX(manual_unread, ?),
            read_state_version = read_state_version + CASE WHEN manual_unread < ? THEN 1 ELSE 0 END WHERE id = ?`)
            .run(additional, source.manual_unread, source.manual_unread, toSessionId)
        const result = prepareCached(db,
            'UPDATE messages SET session_id = ? WHERE session_id = ?'
        ).run(toSessionId, fromSessionId)
        // History moves can keep the source session alive. Retire its old
        // unread state as well, so a second merge cannot count it again.
        prepareCached(db, `UPDATE sessions SET read_revision = content_revision, manual_unread = 0,
            read_state_version = read_state_version + 1 WHERE id = ?
            AND (read_revision < content_revision OR manual_unread = 1)`).run(fromSessionId)

        if (result.changes > 0) {
            rebuildMessageContentSearchForSessions(db, [fromSessionId, toSessionId], true)
            prepareCached(db, `
                UPDATE sessions SET last_user_message_at = MAX(COALESCE(last_user_message_at, 0),
                    (SELECT last_user_message_at FROM sessions WHERE id = ?))
                WHERE id = ? AND (SELECT last_user_message_at FROM sessions WHERE id = ?) IS NOT NULL
            `).run(fromSessionId, toSessionId, fromSessionId)
            bumpMessageEpoch(db, fromSessionId)
            bumpMessageEpoch(db, toSessionId)
        }

        return { moved: result.changes, oldMaxSeq, newMaxSeq }
    })()
}

const BACKFILL_LOCAL_ID_PREFIX = 'opencode-backfill:'
const BACKFILL_CALL_SUFFIX = ':call'
const BACKFILL_RESULT_SUFFIX = ':result'

/** True when a local id marks one half of a backfilled tool call pair. */
export function isBackfillLocalId(localId: string): boolean {
    return localId.startsWith(BACKFILL_LOCAL_ID_PREFIX)
}

export function backfillPartnerLocalId(localId: string): string | null {
    if (!localId.startsWith(BACKFILL_LOCAL_ID_PREFIX)) return null
    if (localId.endsWith(BACKFILL_CALL_SUFFIX) && localId.length > BACKFILL_LOCAL_ID_PREFIX.length + BACKFILL_CALL_SUFFIX.length) {
        return `${localId.slice(0, -BACKFILL_CALL_SUFFIX.length)}${BACKFILL_RESULT_SUFFIX}`
    }
    if (localId.endsWith(BACKFILL_RESULT_SUFFIX) && localId.length > BACKFILL_LOCAL_ID_PREFIX.length + BACKFILL_RESULT_SUFFIX.length) {
        return `${localId.slice(0, -BACKFILL_RESULT_SUFFIX.length)}${BACKFILL_CALL_SUFFIX}`
    }
    return null
}

/** The native message id a backfill row records in its content meta, or
 *  undefined when the row predates native ids or its content is not an
 *  envelope. Read from the decoded content instead of a SQL json_extract:
 *  compressed rows store content as a zstd BLOB, which SQLite's JSON
 *  functions reject. */
export function backfillRowNativeMessageId(content: unknown): string | undefined {
    if (!content || typeof content !== 'object' || Array.isArray(content)) return undefined
    const meta = (content as Record<string, unknown>).meta
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined
    const nativeMessageId = (meta as Record<string, unknown>).nativeMessageId
    return typeof nativeMessageId === 'string' && nativeMessageId.length > 0 ? nativeMessageId : undefined
}

function backfillNativeMessageId(content: string | Uint8Array): string | undefined {
    return backfillRowNativeMessageId(decodeMessageContent(content))
}

/** Record the native message id in the stored content's meta, alongside the
 *  other backfill provenance, on both halves alike. The rewind cut reads it
 *  back to keep or drop the pair with the native message it came from. */
export function withBackfillNativeMessageId(content: unknown, nativeMessageId: string): unknown {
    if (!content || typeof content !== 'object' || Array.isArray(content)) return content
    const envelope = content as Record<string, unknown>
    const existing = envelope.meta && typeof envelope.meta === 'object' && !Array.isArray(envelope.meta)
        ? envelope.meta as Record<string, unknown>
        : {}
    return { ...envelope, meta: { ...existing, nativeMessageId } }
}

/**
 * Truncate the invocation-ordered suffix at the boundary identified by seq,
 * and bump message epoch so web clients reset their window.
 *
 * The positional cut is one SQL DELETE. When the session's native message ids
 * are supplied, a backfilled tool-call pair travels with its native message
 * only when the pair's native id is one the session's own checkpoint knows:
 * a known pair is kept whole when its native message is retained and deleted
 * whole when it is not, wherever its timestamps fall. A pair whose native id
 * the checkpoint does not know — for example one copied verbatim from a fork
 * source — and a pair without a native message id keep the positional
 * behavior, where a half-cut pair takes its partner with it. Only backfill
 * rows are read and decoded.
 */
export function truncateOpenCodeRewind(
    db: Database,
    sessionId: string,
    cutoffSeq: number,
    boundaryId: string,
    nativeMessageIds?: { known: ReadonlySet<string>; retained: ReadonlySet<string> }
): number {
    return db.transaction(() => {
        const target = prepareCached(db, `
            SELECT seq, COALESCE(invoked_at, created_at) AS position_at
            FROM messages WHERE session_id = ? AND id = ? AND seq = ?
        `).get(sessionId, boundaryId, cutoffSeq) as { seq: number; position_at: number } | undefined
        if (!target) throw new Error('Rewind boundary not found')

        const deleteById = prepareCached(db, 'DELETE FROM messages WHERE session_id = ? AND id = ?')
        const deletedIds = new Set<string>()
        const keptIds: string[] = []
        if (nativeMessageIds !== undefined) {
            // Only backfill rows are read and decoded. A pair travels with its
            // native message only when that id belongs to this session's own
            // checkpoint: a known retained message keeps its rows wherever
            // they sit, a known dropped message takes its rows even from
            // beyond the cut, and an unknown id falls back to the positional
            // cut below.
            const backfillRows = prepareCached(db, `
                SELECT id, content FROM messages
                WHERE session_id = ? AND local_id LIKE 'opencode-backfill:%'
            `).all(sessionId) as Array<{ id: string; content: string | Uint8Array }>
            for (const row of backfillRows) {
                const nativeId = backfillNativeMessageId(row.content)
                if (nativeId === undefined) continue
                if (!nativeMessageIds.known.has(nativeId)) continue
                if (nativeMessageIds.retained.has(nativeId)) {
                    keptIds.push(row.id)
                } else {
                    deleteById.run(sessionId, row.id)
                    deletedIds.add(row.id)
                }
            }
        }

        // Positional cut: one DELETE keeps long sessions cheap. Kept backfill
        // rows are excluded from it because runner-clock position cannot decide
        // their fate; a half-cut row's partner outside the cut is found below.
        const keptJson = JSON.stringify(keptIds)
        const deletedRows = prepareCached(db, `
            SELECT id, local_id FROM messages WHERE session_id = ? AND (
                COALESCE(invoked_at, created_at) > ?
                OR (COALESCE(invoked_at, created_at) = ? AND seq >= ?)
            ) AND id NOT IN (SELECT value FROM json_each(?))
        `).all(sessionId, target.position_at, target.position_at, target.seq, keptJson) as Array<{ id: string; local_id: string | null }>
        const kept = new Set(keptIds)
        const positionalIds = new Set(deletedRows.map(row => row.id))
        const partnerIds: string[] = []
        if (deletedRows.length > 0) {
            const selectPartner = prepareCached(db, 'SELECT id FROM messages WHERE session_id = ? AND local_id = ? LIMIT 1')
            for (const row of deletedRows) {
                if (!row.local_id) continue
                const partnerLocalId = backfillPartnerLocalId(row.local_id)
                if (!partnerLocalId) continue
                const partner = selectPartner.get(sessionId, partnerLocalId) as { id: string } | undefined
                if (partner && !positionalIds.has(partner.id) && !kept.has(partner.id) && !deletedIds.has(partner.id)) {
                    deletedIds.add(partner.id)
                    partnerIds.push(partner.id)
                }
            }
        }
        prepareCached(db, `
            DELETE FROM messages WHERE session_id = ? AND (
                COALESCE(invoked_at, created_at) > ?
                OR (COALESCE(invoked_at, created_at) = ? AND seq >= ?)
            ) AND id NOT IN (SELECT value FROM json_each(?))
        `).run(sessionId, target.position_at, target.position_at, target.seq, keptJson)
        for (const row of deletedRows) deletedIds.add(row.id)
        for (const id of partnerIds) deleteById.run(sessionId, id)
        invalidateMessageContentSearchInjectedTurnCache(db, [sessionId])
        for (const id of deletedIds) removeMessageContentSearchIndex(db, id)
        prepareCached(db, `UPDATE sessions SET read_revision = content_revision, read_state_version = read_state_version + 1
            WHERE id = ? AND read_revision < content_revision AND NOT EXISTS (
                SELECT 1 FROM messages WHERE session_id = sessions.id AND content_revision > sessions.read_revision
            )`).run(sessionId)
        return bumpMessageEpoch(db, sessionId)
    })()
}

export function truncateMessagesFromLocalId(
    db: Database,
    sessionId: string,
    localId: string,
    replacement: Array<{
        content: unknown
        localId?: string | null
        createdAt?: number
        invokedAt?: number | null
    }> = [],
    // Rows created after the rewind was dispatched have a higher seq and
    // must survive a delayed or recovery cut.
    upToSeq: number = Number.MAX_SAFE_INTEGER
): { deleted: number; inserted: number; epoch: number } {
    return db.transaction(() => {
        const target = prepareCached(db, `
            SELECT id, seq, COALESCE(invoked_at, created_at) AS position_at
            FROM messages
            WHERE session_id = ? AND local_id = ?
            LIMIT 1
        `).get(sessionId, localId) as { id: string; seq: number; position_at: number } | undefined

        if (!target) {
            throw new Error(`Message not found for localId: ${localId}`)
        }

        const deletedRows = prepareCached(db, `
            SELECT id FROM messages
            WHERE session_id = ?
              AND seq <= ?
              AND (
                COALESCE(invoked_at, created_at) > ?
                OR (COALESCE(invoked_at, created_at) = ? AND seq >= ?)
              )
        `).all(sessionId, upToSeq, target.position_at, target.position_at, target.seq) as Array<{ id: string }>
        const deleted = prepareCached(db, `
            DELETE FROM messages
            WHERE session_id = ?
              AND seq <= ?
              AND (
                COALESCE(invoked_at, created_at) > ?
                OR (COALESCE(invoked_at, created_at) = ? AND seq >= ?)
              )
        `).run(sessionId, upToSeq, target.position_at, target.position_at, target.seq)
        invalidateMessageContentSearchInjectedTurnCache(db, [sessionId])
        for (const row of deletedRows) removeMessageContentSearchIndex(db, row.id)

        let inserted = 0
        for (const message of replacement) {
            const now = Date.now()
            const msgSeqRow = prepareCached(db,
                'SELECT COALESCE(MAX(seq), 0) + 1 AS nextSeq FROM messages WHERE session_id = ?'
            ).get(sessionId) as { nextSeq: number }
            const id = randomUUID()
            const createdAt = message.createdAt ?? now
            const invokedAt = message.invokedAt === undefined ? createdAt : message.invokedAt
            const rowLocalId = message.localId ?? null
            prepareCached(db, `
                INSERT INTO messages (id, session_id, content, created_at, seq, local_id, invoked_at, scheduled_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
            `).run(
                id,
                sessionId,
                encodeMessageContent(message.content),
                createdAt,
                msgSeqRow.nextSeq,
                rowLocalId,
                invokedAt
            )
            indexMessageContent(db, {
                id,
                sessionId,
                content: message.content,
                seq: msgSeqRow.nextSeq,
                createdAt,
                invokedAt
            })
            recordUserMessage(db, sessionId, message.content, createdAt)
            inserted += 1
        }

        // If rewind removed all unread output, retire that activity without
        // reusing its revision numbers. Explicit manual-unread survives.
        prepareCached(db, `UPDATE sessions SET read_revision = content_revision, read_state_version = read_state_version + 1
            WHERE id = ? AND read_revision < content_revision AND NOT EXISTS (
                SELECT 1 FROM messages WHERE session_id = sessions.id AND content_revision > sessions.read_revision
            )`).run(sessionId)
        const epoch = bumpMessageEpoch(db, sessionId)
        return { deleted: deleted.changes, inserted, epoch }
    })()
}
