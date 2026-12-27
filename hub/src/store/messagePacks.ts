import type { Database } from 'bun:sqlite'
import { zstdDecompressSync } from 'node:zlib'

import { prepareCached } from './statementCache'

/**
 * A pack is one zstd frame holding the raw JSON of many messages of an idle
 * session, one per line. The rows stay; only their `content` becomes
 * `pack:<pack id>:<byte offset>:<byte length>` into the unpacked data.
 *
 * Triggers count the rows that refer to a pack and drop it with the last one,
 * so no code that edits, moves or deletes messages has to know about packs.
 * The count has its own table because SQLite rewrites whole rows, and a pack
 * can be over a megabyte. AUTOINCREMENT: a pack id must never be reused.
 */
const PACK_REFERENCE_PREFIX = 'pack:'
const PACK_REFERENCE = /^pack:(\d+):(\d+):(\d+)$/

export function createMessagePackTables(db: Database): void {
    db.exec(`
        CREATE TABLE IF NOT EXISTS message_packs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            data BLOB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS message_pack_refs (
            pack_id INTEGER PRIMARY KEY,
            refs INTEGER NOT NULL
        );
        CREATE TRIGGER IF NOT EXISTS message_pack_unreferenced AFTER UPDATE OF refs ON message_pack_refs
        WHEN NEW.refs <= 0
        BEGIN
            DELETE FROM message_packs WHERE id = NEW.pack_id;
            DELETE FROM message_pack_refs WHERE pack_id = NEW.pack_id;
        END;
    `)
    // Partial legacy databases may have no messages table to put triggers on.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get()) return
    const release = `
        UPDATE message_pack_refs SET refs = refs - 1
        WHERE pack_id = CAST(substr(OLD.content, ${PACK_REFERENCE_PREFIX.length + 1}) AS INTEGER);
    `
    const wasPacked = `substr(OLD.content, 1, ${PACK_REFERENCE_PREFIX.length}) = '${PACK_REFERENCE_PREFIX}'`
    db.exec(`
        CREATE TRIGGER IF NOT EXISTS message_pack_row_deleted AFTER DELETE ON messages
        WHEN ${wasPacked}
        BEGIN ${release} END;
        CREATE TRIGGER IF NOT EXISTS message_pack_row_rewritten AFTER UPDATE OF content ON messages
        WHEN ${wasPacked} AND NEW.content IS NOT OLD.content
        BEGIN ${release} END;
    `)
}

export function formatPackReference(packId: number, offset: number, length: number): string {
    return `${PACK_REFERENCE_PREFIX}${packId}:${offset}:${length}`
}

export function isPackReference(content: string): boolean {
    return content.startsWith(PACK_REFERENCE_PREFIX)
}

export type PackReference = { packId: number; offset: number; length: number }

export function parsePackReference(content: string | Uint8Array | null): PackReference | null {
    const match = typeof content === 'string' ? PACK_REFERENCE.exec(content) : null
    return match && { packId: Number(match[1]), offset: Number(match[2]), length: Number(match[3]) }
}

// A page of messages lies in one or two packs, more after merges.
const MAX_CACHED_PACKS = 4
// Packs never change, so entries cannot go stale. A damaged pack is kept as
// null: otherwise each of its rows would decompress it again just to fail.
const unpackedByDb = new WeakMap<Database, Map<number, Buffer | null>>()

/** The unpacked data, or null when the pack is damaged or missing. */
export function readPack(db: Database, packId: number): Buffer | null {
    let cache = unpackedByDb.get(db)
    if (!cache) {
        cache = new Map()
        unpackedByDb.set(db, cache)
    }
    let unpacked = cache.get(packId)
    if (unpacked === undefined) {
        const row = prepareCached(db, 'SELECT data FROM message_packs WHERE id = ?').get(packId) as { data: Uint8Array } | null
        try {
            if (!row) throw new Error('not found')
            unpacked = zstdDecompressSync(row.data)
        } catch (error) {
            console.error(`[Store] Message pack ${packId} is unreadable:`, error)
            unpacked = null
        }
    }
    // Re-inserting keeps the map in least-recently-used order.
    cache.delete(packId)
    cache.set(packId, unpacked)
    if (cache.size > MAX_CACHED_PACKS) cache.delete(cache.keys().next().value!)
    return unpacked
}

/** Raw JSON behind a pack reference, or null when it cannot be read. */
export function readPackedJson(db: Database, reference: string): string | null {
    const parsed = parsePackReference(reference)
    if (!parsed) return null
    return readPack(db, parsed.packId)?.toString('utf8', parsed.offset, parsed.offset + parsed.length) ?? null
}
