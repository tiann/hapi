import type { Database } from 'bun:sqlite'
import { promisify } from 'node:util'
import { constants, zstdCompress, zstdDecompress, zstdDecompressSync } from 'node:zlib'

import { getLiveReasoningStreamId, getTextLiveStreamId } from '@hapi/protocol/messages'
import { formatPackReference, parsePackReference, readPack, type PackReference } from './messagePacks'
import { findFirstConversationSeq } from './messages'
import { prepareCached } from './statementCache'

const IDLE_MS = 7 * 24 * 60 * 60 * 1000
/** Raw JSON per pack. Larger packs save little more and are slower to read. */
const PACK_RAW_BYTES = 4 * 1024 * 1024
const START_DELAY_MS = 60_000
const PASS_INTERVAL_MS = 60 * 60 * 1000
/** The hub is one thread: work this long at most, then rest three times as long. */
const SLICE_MS = 8
const REST_RATIO = 3
/** Rows looked at per query; rows that are already packed are passed over in bulk. */
const SCAN_BATCH = 25
/** Rows switched to a pack per transaction. */
const REPLACE_BATCH = 50
const MERGE_PAGES_EVERY = 3

const NEWLINE = 0x0a
const compress = promisify(zstdCompress)
const decompress = promisify(zstdDecompress)
const PACK_OPTIONS = {
    params: {
        [constants.ZSTD_c_compressionLevel]: 9,
        [constants.ZSTD_c_checksumFlag]: 1
    }
}

type SourceRow = {
    id: string
    type: 'text' | 'blob'
    /** Exact stored bytes, or null when the row is too large to pack. */
    stored: Uint8Array | null
}
type PackedRow = { id: string; type: string; stored: Uint8Array; offset: number; length: number }
type Position = { seq: number; rowId: number }
/** `lastPacked`: where the packed rows before this position end, in their pack. */
type Cursor = Position & { lastPacked: PackReference | null }
/** Rows for a new pack, or the rest of the rows of `packId`, which packing left unfinished. */
type Group = { rows: PackedRow[]; size: number; packId: number | null; atEnd: boolean }
export type PackTotals = { packs: number; messages: number; bytesBefore: number; bytesAfter: number }
export type PackHooks = {
    /** Only the hub's memory knows whether an agent is connected; the sessions table does not. */
    isActive?: (sessionId: string) => boolean
    /** Called once per session, before its newest messages are packed. */
    beforePackingNewest?: (sessionId: string) => void
}
export type PackOptions = PackHooks & {
    now?: number
    isStopped?: () => boolean
    /** Sessions finished by earlier passes, with their state at that time. */
    done?: Map<string, string>
}

/** Keeps the packer from holding the event loop, and spreads its load. */
class Pacer {
    private sliceStart = performance.now()

    async rest(): Promise<void> {
        await Bun.sleep((performance.now() - this.sliceStart) * REST_RATIO)
        this.sliceStart = performance.now()
    }

    async restIfDue(): Promise<void> {
        if (performance.now() - this.sliceStart >= SLICE_MS) await this.rest()
    }

    /** Waits for work on another thread, which does not count as a slice. */
    async offThread<T>(work: Promise<T>): Promise<T> {
        const result = await work
        this.sliceStart = performance.now()
        return result
    }
}

/**
 * What tells one idle state of a session from the next, or null while it is not
 * idle. Imports and merges add messages without counting as activity, so this
 * includes the newest seq. Agent output does not count as activity either, so
 * the newest message must be old as well.
 */
type IdleState = (sessionId: string) => string | null

function createIdleState(db: Database, cutoff: number, isActive: (sessionId: string) => boolean): IdleState {
    return (sessionId) => {
        if (isActive(sessionId)) return null
        const row = prepareCached(db, `
            SELECT MAX(updated_at, COALESCE(active_at, 0)) AS lastActivity,
                (SELECT COALESCE(invoked_at, created_at) FROM messages WHERE session_id = sessions.id
                    ORDER BY COALESCE(invoked_at, created_at) DESC, seq DESC LIMIT 1) AS lastMessage,
                (SELECT MAX(seq) FROM messages WHERE session_id = sessions.id) AS lastSeq
            FROM sessions WHERE id = ?
        `).get(sessionId) as { lastActivity: number; lastMessage: number | null; lastSeq: number | null } | null
        if (!row || Math.max(row.lastActivity, row.lastMessage ?? 0) >= cutoff) return null
        return `${row.lastActivity}:${row.lastSeq}`
    }
}

/** The raw JSON to pack for a row, or null when the row must stay as it is. */
function readRawJson(row: SourceRow): Uint8Array | null {
    if (!row.stored) return null
    let raw: Buffer
    try {
        raw = row.type === 'blob'
            ? zstdDecompressSync(row.stored, { maxOutputLength: PACK_RAW_BYTES })
            : Buffer.from(row.stored.buffer, row.stored.byteOffset, row.stored.byteLength)
    } catch {
        return null
    }
    // One message per line, and a message fills at most one pack.
    if (raw.length >= PACK_RAW_BYTES || raw.includes(NEWLINE)) return null
    if (raw.includes('"live":true')) {
        try {
            const content = JSON.parse(raw.toString('utf8')) as unknown
            if (getTextLiveStreamId(content) !== null || getLiveReasoningStreamId(content) !== null) return null
        } catch {
            return null
        }
    }
    return raw
}

/** Offset at which an interrupted pack already holds this row, or null. */
function offsetInUnfinishedPack(db: Database, lastPacked: PackReference | null, raw: Uint8Array): number | null {
    if (!lastPacked) return null
    const offset = lastPacked.offset + lastPacked.length + 1
    const next = readPack(db, lastPacked.packId)?.subarray(offset, offset + raw.length + 1)
    return next?.length === raw.length + 1 && next.at(-1) === NEWLINE && next.subarray(0, -1).equals(raw) ? offset : null
}

/** Collects the next rows of the session, in `buffer` when they need a new pack,
 *  and moves `cursor` past them. */
async function collectRows(
    db: Database, sessionId: string, cursor: Cursor, buffer: Buffer, pacer: Pacer, isStopped: () => boolean
): Promise<Group> {
    const rows: PackedRow[] = []
    let size = 0
    let packId: number | null = null
    while (!isStopped()) {
        // Rows not invoked yet are queued or scheduled.
        const batch = prepareCached(db, `
            SELECT rowid AS rowId, seq, invoked_at IS NOT NULL AS settled,
                CASE WHEN typeof(content) = 'text' AND substr(content, 1, 5) = 'pack:' THEN content END AS packed
            FROM messages
            WHERE session_id = ? AND (seq, rowid) > (?, ?)
            ORDER BY seq, rowid
            LIMIT ${SCAN_BATCH}
        `).all(sessionId, cursor.seq, cursor.rowId) as Array<Position & { settled: number; packed: string | null }>
        if (batch.length === 0) break
        for (const { rowId, seq, settled, packed } of batch) {
            if (packed !== null) cursor.lastPacked = parsePackReference(packed)
            // CAST gives the exact bytes; reading TEXT would repair invalid UTF-8.
            const row = settled && packed === null ? prepareCached(db, `
                SELECT id, typeof(content) AS type, CASE WHEN length(content) < ? THEN CAST(content AS BLOB) END AS stored
                FROM messages WHERE rowid = ? AND session_id = ? AND invoked_at IS NOT NULL
            `).get(PACK_RAW_BYTES, rowId, sessionId) as SourceRow | null : null
            const raw = row && readRawJson(row)
            if (raw) {
                const unfinishedOffset = offsetInUnfinishedPack(db, cursor.lastPacked, raw)
                const target = unfinishedOffset === null ? null : cursor.lastPacked!.packId
                if (rows.length > 0 && (target !== packId || (target === null && size + raw.length + 1 > PACK_RAW_BYTES))) {
                    return { rows, size, packId, atEnd: false }
                }
                packId = target
                const offset = unfinishedOffset ?? size
                rows.push({ id: row.id, type: row.type, stored: row.stored!, offset, length: raw.length })
                if (target === null) {
                    buffer.set(raw, size)
                    buffer[size + raw.length] = NEWLINE
                    size += raw.length + 1
                    cursor.lastPacked = null
                } else {
                    cursor.lastPacked = { packId: target, offset, length: raw.length }
                }
            }
            cursor.seq = seq
            cursor.rowId = rowId
            await pacer.restIfDue()
        }
    }
    return { rows, size, packId, atEnd: true }
}

/**
 * Points unchanged rows at a new pack with `data`, or at an existing one, in
 * batches that are each complete on their own: the count grows in the same
 * transaction as the rows switch. A hub killed between two batches leaves a
 * valid pack, and the next pass switches the remaining rows. `complete` is
 * false when it stopped before the last batch.
 */
async function replaceRows(
    db: Database, sessionId: string, idleState: IdleState, pack: { data: Buffer } | { packId: number },
    rows: PackedRow[], pacer: Pacer, isStopped: () => boolean
): Promise<{ replaced: number; complete: boolean }> {
    const replace = prepareCached(db, `
        UPDATE messages SET content = ?
        WHERE id = ? AND session_id = ? AND invoked_at IS NOT NULL AND typeof(content) = ? AND CAST(content AS BLOB) = ?
    `)
    // SQLite merges half-empty pages only when a row is deleted, so after plain
    // updates the file could never shrink. Assigning rowid deletes and inserts
    // the row again, unchanged. That rewrites its index entries too, but one row
    // per few neighbouring pages is enough.
    const mergePages = prepareCached(db, 'UPDATE messages SET rowid = rowid WHERE id = ?')
    let packId = 'packId' in pack ? pack.packId : 0
    let replaced = 0
    for (let start = 0; start < rows.length; start += REPLACE_BATCH) {
        if (isStopped() || idleState(sessionId) === null) return { replaced, complete: false }
        const changed = db.transaction(() => {
            if (packId === 0 && 'data' in pack) {
                packId = Number(prepareCached(db, 'INSERT INTO message_packs (data) VALUES (?)').run(pack.data).lastInsertRowid)
                prepareCached(db, 'INSERT INTO message_pack_refs (pack_id, refs) VALUES (?, 0)').run(packId)
            } else if (!prepareCached(db, 'SELECT 1 FROM message_pack_refs WHERE pack_id = ?').get(packId)) {
                // No row refers to the pack any more, so it is gone.
                return null
            }
            const switched = rows.slice(start, start + REPLACE_BATCH).filter((row) => replace.run(
                formatPackReference(packId, row.offset, row.length), row.id, sessionId, row.type, row.stored
            ).changes > 0)
            for (let i = 0; i < switched.length; i += MERGE_PAGES_EVERY) mergePages.run(switched[i]!.id)
            // With no row switched the new pack's count stays 0, which drops it.
            prepareCached(db, 'UPDATE message_pack_refs SET refs = refs + ? WHERE pack_id = ?').run(switched.length, packId)
            return switched.length
        })()
        if (changed === null) return { replaced, complete: false }
        replaced += changed
        await pacer.rest()
    }
    return { replaced, complete: true }
}

/** Returns whether every message that can be packed was looked at. */
async function packSession(
    db: Database, sessionId: string, idleState: IdleState, beforePackingNewest: (sessionId: string) => void,
    buffer: Buffer, pacer: Pacer, isStopped: () => boolean, totals: PackTotals
): Promise<boolean> {
    const openingSeq = findFirstConversationSeq(db, sessionId)
    if (openingSeq === null) return true
    const cursor: Cursor = { seq: openingSeq, rowId: Number.MAX_SAFE_INTEGER, lastPacked: null }
    let atEnd = false
    while (!atEnd) {
        if (isStopped() || idleState(sessionId) === null) return false
        const group = await collectRows(db, sessionId, cursor, buffer, pacer, isStopped)
        atEnd = group.atEnd
        if (isStopped()) return false
        if (group.rows.length === 0) continue

        const bytesBefore = group.rows.reduce((sum, row) => sum + row.stored.byteLength, 0)
        // References take space too, about 40 bytes per row with the overhead of a pack.
        let bytesAfter = group.rows.length * 40
        let pack: { data: Buffer } | { packId: number }
        if (group.packId !== null) {
            pack = { packId: group.packId }
        } else {
            const raw = buffer.subarray(0, group.size)
            const data = await pacer.offThread(compress(raw, PACK_OPTIONS))
            bytesAfter += data.length
            if (bytesAfter >= bytesBefore) continue
            const unpacked = await pacer.offThread(decompress(data))
            if (!unpacked.equals(raw)) throw new Error('compressed pack does not match its messages')
            if (isStopped()) return false
            pack = { data }
        }
        if (atEnd) {
            beforePackingNewest(sessionId)
            await pacer.restIfDue()
        }

        const { replaced, complete } = await replaceRows(db, sessionId, idleState, pack, group.rows, pacer, isStopped)
        if (replaced > 0) {
            if (group.packId === null) totals.packs += 1
            totals.messages += replaced
            totals.bytesBefore += bytesBefore
            totals.bytesAfter += bytesAfter
        }
        if (!complete) return false
    }
    return true
}

/** Packs every session idle for a week, least recently used first. */
export async function packIdleSessions(db: Database, options: PackOptions = {}): Promise<PackTotals> {
    const { isStopped = () => false, isActive = () => false, beforePackingNewest = () => {}, done = new Map<string, string>() } = options
    const cutoff = (options.now ?? Date.now()) - IDLE_MS
    const idleState = createIdleState(db, cutoff, isActive)
    const totals: PackTotals = { packs: 0, messages: 0, bytesBefore: 0, bytesAfter: 0 }
    const pacer = new Pacer()
    const buffer = Buffer.allocUnsafe(PACK_RAW_BYTES)
    const sessions = prepareCached(db, `
        SELECT id FROM sessions WHERE updated_at < ? ORDER BY updated_at ASC
    `).all(cutoff) as Array<{ id: string }>
    for (const { id } of sessions) {
        await pacer.restIfDue()
        if (isStopped()) break
        try {
            const state = idleState(id)
            if (state === null || done.get(id) === state) continue
            // A session that failed or was interrupted is tried again in the next pass.
            if (await packSession(db, id, idleState, beforePackingNewest, buffer, pacer, isStopped, totals)) done.set(id, state)
        } catch (error) {
            if (isStopped()) break
            console.error(`[Store] Could not pack session ${id}:`, error)
        }
    }
    return totals
}

/** Runs a pass shortly after startup and then every hour. */
export function startMessagePacker(db: Database, hooks: PackHooks): () => void {
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const done = new Map<string, string>()
    const isStopped = () => stopped
    const schedule = (delay: number) => {
        timer = setTimeout(async () => {
            try {
                const { messages, bytesBefore, bytesAfter } = await packIdleSessions(db, { ...hooks, isStopped, done })
                if (messages > 0) {
                    const mb = (bytes: number) => (bytes / 1e6).toFixed(1)
                    console.log(`[Store] Packed ${messages} idle messages: ${mb(bytesBefore)} MB to ${mb(bytesAfter)} MB`)
                }
            } catch (error) {
                console.error('[Store] Packing idle sessions failed:', error)
            }
            if (!stopped) schedule(PASS_INTERVAL_MS)
        }, delay)
        timer.unref()
    }
    schedule(START_DELAY_MS)
    return () => {
        stopped = true
        clearTimeout(timer)
    }
}
