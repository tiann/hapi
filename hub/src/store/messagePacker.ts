import type { Database } from 'bun:sqlite'
import { promisify } from 'node:util'
import { constants, zstdCompress, zstdDecompress, zstdDecompressSync } from 'node:zlib'

import { getLiveReasoningStreamId, getTextLiveStreamId } from '@hapi/protocol/messages'
import { formatPackReference } from './messagePacks'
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
type Cursor = { seq: number; rowId: number }
export type PackTotals = { packs: number; messages: number; bytesBefore: number; bytesAfter: number }
export type PackOptions = {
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

const LAST_ACTIVITY = 'MAX(updated_at, COALESCE(active_at, 0))'

function isIdle(db: Database, sessionId: string, cutoff: number): boolean {
    return Boolean(prepareCached(db, `SELECT 1 FROM sessions WHERE id = ? AND active = 0 AND ${LAST_ACTIVITY} < ?`)
        .get(sessionId, cutoff))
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

/** Fills `buffer` with the next rows of the session and moves `cursor` past them. */
async function collectRows(
    db: Database, sessionId: string, cursor: Cursor, buffer: Buffer, pacer: Pacer, isStopped: () => boolean
): Promise<{ rows: PackedRow[]; size: number; atEnd: boolean }> {
    const rows: PackedRow[] = []
    let size = 0
    while (!isStopped()) {
        // Rows not invoked yet are queued or scheduled.
        const batch = prepareCached(db, `
            SELECT rowid AS rowId, seq,
                invoked_at IS NOT NULL AND (typeof(content) = 'blob' OR substr(content, 1, 5) <> 'pack:') AS packable
            FROM messages
            WHERE session_id = ? AND (seq, rowid) > (?, ?)
            ORDER BY seq, rowid
            LIMIT ${SCAN_BATCH}
        `).all(sessionId, cursor.seq, cursor.rowId) as Array<Cursor & { packable: number }>
        if (batch.length === 0) break
        for (const { rowId, seq, packable } of batch) {
            // CAST gives the exact bytes; reading TEXT would repair invalid UTF-8.
            const row = packable ? prepareCached(db, `
                SELECT id, typeof(content) AS type, CASE WHEN length(content) < ? THEN CAST(content AS BLOB) END AS stored
                FROM messages WHERE rowid = ? AND session_id = ? AND invoked_at IS NOT NULL
            `).get(PACK_RAW_BYTES, rowId, sessionId) as SourceRow | null : null
            const raw = row && readRawJson(row)
            if (raw) {
                if (size + raw.length + 1 > PACK_RAW_BYTES) return { rows, size, atEnd: false }
                buffer.set(raw, size)
                buffer[size + raw.length] = NEWLINE
                rows.push({ id: row.id, type: row.type, stored: row.stored!, offset: size, length: raw.length })
                size += raw.length + 1
            }
            cursor.seq = seq
            cursor.rowId = rowId
            await pacer.restIfDue()
        }
    }
    return { rows, size, atEnd: true }
}

/**
 * Points unchanged rows at the pack, in batches that are each complete on
 * their own: the count grows in the same transaction as the rows switch, so a
 * hub killed between two batches leaves a smaller but valid pack.
 */
async function replaceRows(
    db: Database, sessionId: string, cutoff: number, data: Buffer, rows: PackedRow[], pacer: Pacer, isStopped: () => boolean
): Promise<number> {
    const replace = prepareCached(db, `
        UPDATE messages SET content = ?
        WHERE id = ? AND session_id = ? AND invoked_at IS NOT NULL AND typeof(content) = ? AND CAST(content AS BLOB) = ?
    `)
    // SQLite merges half-empty pages only when a row is deleted, so after plain
    // updates the file could never shrink. Assigning rowid deletes and inserts
    // the row again, unchanged. That rewrites its index entries too, but one row
    // per few neighbouring pages is enough.
    const mergePages = prepareCached(db, 'UPDATE messages SET rowid = rowid WHERE id = ?')
    let packId = 0
    let replaced = 0
    for (let start = 0; start < rows.length && !isStopped(); start += REPLACE_BATCH) {
        const changed = db.transaction(() => {
            if (!isIdle(db, sessionId, cutoff)) return 0
            if (start === 0) {
                packId = Number(prepareCached(db, 'INSERT INTO message_packs (data) VALUES (?)').run(data).lastInsertRowid)
                prepareCached(db, 'INSERT INTO message_pack_refs (pack_id, refs) VALUES (?, 0)').run(packId)
            } else if (!prepareCached(db, 'SELECT 1 FROM message_pack_refs WHERE pack_id = ?').get(packId)) {
                // Everything switched so far was deleted meanwhile, and the pack with it.
                return 0
            }
            const switched = rows.slice(start, start + REPLACE_BATCH).filter((row) => replace.run(
                formatPackReference(packId, row.offset, row.length), row.id, sessionId, row.type, row.stored
            ).changes > 0)
            for (let i = 0; i < switched.length; i += MERGE_PAGES_EVERY) mergePages.run(switched[i]!.id)
            // With no row switched the new pack's count stays 0, which drops it.
            prepareCached(db, 'UPDATE message_pack_refs SET refs = refs + ? WHERE pack_id = ?').run(switched.length, packId)
            return switched.length
        })()
        if (changed === 0) break
        replaced += changed
        await pacer.rest()
    }
    return replaced
}

async function packSession(
    db: Database, sessionId: string, cutoff: number, buffer: Buffer, pacer: Pacer, isStopped: () => boolean, totals: PackTotals
): Promise<void> {
    const openingSeq = findFirstConversationSeq(db, sessionId)
    if (openingSeq === null) return
    const cursor: Cursor = { seq: openingSeq, rowId: Number.MAX_SAFE_INTEGER }
    let atEnd = false
    while (!atEnd && !isStopped() && isIdle(db, sessionId, cutoff)) {
        const group = await collectRows(db, sessionId, cursor, buffer, pacer, isStopped)
        atEnd = group.atEnd
        if (group.rows.length === 0 || isStopped()) continue

        const raw = buffer.subarray(0, group.size)
        const data = await pacer.offThread(compress(raw, PACK_OPTIONS))
        // References take space too, about 40 bytes per row with the overhead of a pack.
        const bytesBefore = group.rows.reduce((sum, row) => sum + row.stored.byteLength, 0)
        const bytesAfter = data.length + group.rows.length * 40
        if (bytesAfter >= bytesBefore) continue
        const unpacked = await pacer.offThread(decompress(data))
        if (!unpacked.equals(raw)) throw new Error('compressed pack does not match its messages')
        if (isStopped()) return

        const messages = await replaceRows(db, sessionId, cutoff, data, group.rows, pacer, isStopped)
        if (messages === 0) continue
        totals.packs += 1
        totals.messages += messages
        totals.bytesBefore += bytesBefore
        totals.bytesAfter += bytesAfter
    }
}

/** Packs every session idle for a week, least recently used first. */
export async function packIdleSessions(db: Database, options: PackOptions = {}): Promise<PackTotals> {
    const { isStopped = () => false, done = new Map<string, string>() } = options
    const cutoff = (options.now ?? Date.now()) - IDLE_MS
    const totals: PackTotals = { packs: 0, messages: 0, bytesBefore: 0, bytesAfter: 0 }
    const pacer = new Pacer()
    const buffer = Buffer.allocUnsafe(PACK_RAW_BYTES)
    const sessions = prepareCached(db, `
        SELECT id, ${LAST_ACTIVITY} || ':' || COALESCE((SELECT MAX(seq) FROM messages WHERE session_id = sessions.id), 0) AS state
        FROM sessions
        WHERE active = 0 AND ${LAST_ACTIVITY} < ?
        ORDER BY ${LAST_ACTIVITY} ASC
    `).all(cutoff) as Array<{ id: string; state: string }>
    for (const session of sessions) {
        if (isStopped()) break
        if (done.get(session.id) === session.state) continue
        try {
            await packSession(db, session.id, cutoff, buffer, pacer, isStopped, totals)
            // Imports and merges add messages without counting as activity, so
            // the state includes the newest seq. A failed session is retried.
            done.set(session.id, session.state)
        } catch (error) {
            if (isStopped()) break
            console.error(`[Store] Could not pack session ${session.id}:`, error)
        }
    }
    return totals
}

/** Runs a pass shortly after startup and then every hour. */
export function startMessagePacker(db: Database): () => void {
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const done = new Map<string, string>()
    const isStopped = () => stopped
    const schedule = (delay: number) => {
        timer = setTimeout(async () => {
            try {
                const { packs, messages, bytesBefore, bytesAfter } = await packIdleSessions(db, { isStopped, done })
                if (packs > 0) {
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
