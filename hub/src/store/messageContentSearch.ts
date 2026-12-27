import type { Database } from 'bun:sqlite'

import {
    extractAssistantParentUuid,
    extractInjectedTurnUuid,
    extractMessageRenderKey,
    extractSearchableMessageText,
    getLiveReasoningStreamId,
    isLiveStreamSnapshot,
    unwrapRoleWrappedRecordEnvelope
} from '@hapi/protocol/messages'
import { decodeMessageContent } from './contentCodec'
import { prepareCached } from './statementCache'

export const MESSAGE_CONTENT_SEARCH_TABLE = 'message_content_search'
// Bind scoped session IDs as one JSON value instead of expanding them into
// one SQLite variable per ID. Keep a byte bound for defensive request sizing.
export const MAX_CONTENT_SEARCH_SESSION_SCOPE_BYTES = 256 * 1024
const MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE = 'message_content_search_lookup'
const MESSAGE_CONTENT_SEARCH_SHORT_TABLE = 'message_content_search_short'
const initializedDatabases = new WeakSet<object>()
const injectedTurnUuidCaches = new WeakMap<object, Map<string, Set<string>>>()

export type MessageContentSearchMatch = {
    sessionId: string
    messageId: string
    role: 'user' | 'assistant'
    seq: number
    createdAt: number
    snippet: string
    truncated: boolean
}

export type SessionMessageContentSearchResult = {
    matches: MessageContentSearchMatch[]
    total: number
    hasPotentiallyIncompleteResults: boolean
}

type IndexableMessage = {
    id: string
    sessionId: string
    content: unknown
    seq: number
    createdAt: number
    invokedAt: number | null
}

type DbMessageRow = {
    row_id: number
    id: string
    session_id: string
    content: string | Uint8Array
    created_at: number
    seq: number
    invoked_at: number | null
}

const SEARCH_REBUILD_BATCH_SIZE = 500
const SEARCH_LOOKUP_BACKFILL_BATCH_SIZE = 500
const MIN_INDEXED_QUERY_LENGTH = 2
export const MAX_INDEXED_MESSAGE_CHARACTERS = 32_768
export const MAX_SHORT_SEARCH_TEXT_CHARACTERS = 2_048
export const MAX_SHORT_SEARCH_GRAMS_PER_MESSAGE = MAX_SHORT_SEARCH_TEXT_CHARACTERS - 1
const INDEXED_TEXT_SEPARATOR = ' '
const INDEXED_TEXT_HEAD_CHARACTERS = Math.floor(
    (MAX_INDEXED_MESSAGE_CHARACTERS - INDEXED_TEXT_SEPARATOR.length) / 2
)
const INDEXED_TEXT_TAIL_CHARACTERS = MAX_INDEXED_MESSAGE_CHARACTERS
    - INDEXED_TEXT_SEPARATOR.length
    - INDEXED_TEXT_HEAD_CHARACTERS

type DbSearchRow = {
    search_rowid?: number
    message_id: string
    session_id: string
    role: 'user' | 'assistant'
    seq: number | string
    created_at: number | string
    snippet?: string | null
    searchable_text?: string
    is_truncated?: number | string | boolean
    short_index_truncated?: number | string | boolean
}

type DbSearchLookupRow = {
    search_rowid: number
}

const NO_RESPONSE_REQUESTED_TEXTS = new Set(['No response requested.', 'No response requested'])

function getInjectedTurnUuidCache(db: Database): Map<string, Set<string>> {
    let cache = injectedTurnUuidCaches.get(db)
    if (!cache) {
        cache = new Map()
        injectedTurnUuidCaches.set(db, cache)
    }
    return cache
}

function scanInjectedTurnUuidsForSessions(
    db: Database,
    sessionIds?: readonly string[]
): Map<string, Set<string>> {
    const bySession = new Map<string, Set<string>>()
    if (sessionIds?.length === 0) return bySession

    const scope = sessionIds === undefined
        ? ''
        : `AND session_id IN (${sessionIds.map(() => '?').join(', ')})`
    const select = db.prepare(`
        SELECT rowid AS row_id, session_id, content
        FROM messages
        WHERE rowid > ? ${scope}
        ORDER BY rowid ASC
        LIMIT ?
    `)
    let afterRowId = 0
    while (true) {
        const rows = (sessionIds === undefined
            ? select.all(afterRowId, SEARCH_REBUILD_BATCH_SIZE)
            : select.all(afterRowId, ...sessionIds, SEARCH_REBUILD_BATCH_SIZE)) as Array<{
                row_id: number
                session_id: string
                content: string | Uint8Array
            }>
        if (rows.length === 0) break
        for (const row of rows) {
            const uuid = extractInjectedTurnUuid(decodeMessageContent(row.content))
            if (!uuid) continue
            const sessionUuids = bySession.get(row.session_id) ?? new Set<string>()
            sessionUuids.add(uuid)
            bySession.set(row.session_id, sessionUuids)
        }
        afterRowId = rows[rows.length - 1]!.row_id
    }
    return bySession
}

function getInjectedTurnUuidsForSessions(db: Database, sessionIds?: readonly string[]): ReadonlySet<string> {
    const scanned = scanInjectedTurnUuidsForSessions(db, sessionIds)
    const cache = getInjectedTurnUuidCache(db)
    if (sessionIds === undefined) {
        cache.clear()
        for (const [sessionId, uuids] of scanned) cache.set(sessionId, uuids)
    } else {
        for (const sessionId of sessionIds) {
            cache.set(sessionId, scanned.get(sessionId) ?? new Set<string>())
        }
    }

    const injectedTurnUuids = new Set<string>()
    if (sessionIds === undefined) {
        for (const uuids of scanned.values()) {
            for (const uuid of uuids) injectedTurnUuids.add(uuid)
        }
    } else {
        for (const sessionId of sessionIds) {
            for (const uuid of scanned.get(sessionId) ?? []) injectedTurnUuids.add(uuid)
        }
    }
    return injectedTurnUuids
}

function getCachedInjectedTurnUuids(db: Database, sessionId: string): ReadonlySet<string> {
    const cache = getInjectedTurnUuidCache(db)
    const cached = cache.get(sessionId)
    if (cached) return cached

    const scanned = scanInjectedTurnUuidsForSessions(db, [sessionId])
    const uuids = scanned.get(sessionId) ?? new Set<string>()
    cache.set(sessionId, uuids)
    return uuids
}

function rememberInjectedTurnUuid(db: Database, sessionId: string, content: unknown): void {
    const uuid = extractInjectedTurnUuid(content)
    if (!uuid) return
    getInjectedTurnUuidCache(db).get(sessionId)?.add(uuid)
}

function invalidateInjectedTurnUuidCache(db: Database, sessionIds?: readonly string[]): void {
    const cache = injectedTurnUuidCaches.get(db)
    if (!cache) return
    if (sessionIds === undefined) {
        cache.clear()
        return
    }
    for (const sessionId of sessionIds) cache.delete(sessionId)
}

export function invalidateMessageContentSearchInjectedTurnCache(
    db: Database,
    sessionIds: readonly string[]
): void {
    invalidateInjectedTurnUuidCache(db, sessionIds)
}

export function serializeContentSearchSessionIds(sessionIds: readonly string[]): string | null {
    const serialized = JSON.stringify(sessionIds)
    return new TextEncoder().encode(serialized).byteLength <= MAX_CONTENT_SEARCH_SESSION_SCOPE_BYTES
        ? serialized
        : null
}

export function hasPotentiallyIncompleteMessageContent(
    db: Database,
    namespace: string,
    query: string,
    sessionIds?: readonly string[]
): boolean {
    ensureMessageContentSearchTable(db)
    const normalizedQuery = normalizeSearchQuery(query)
    const queryLength = [...normalizedQuery].length
    if (queryLength < MIN_INDEXED_QUERY_LENGTH) return false
    const scopedSessionIds = sessionIds === undefined
        ? undefined
        : [...new Set(sessionIds.map((sessionId) => sessionId.trim()).filter(Boolean))]
    if (scopedSessionIds?.length === 0) return false
    const serializedSessionIds = scopedSessionIds === undefined
        ? undefined
        : serializeContentSearchSessionIds(scopedSessionIds)
    if (serializedSessionIds === null) return false
    const sessionScope = scopedSessionIds === undefined
        ? ''
        : ' AND f.session_id IN (SELECT value FROM json_each(?))'
    const sessionScopeParams: string[] = serializedSessionIds === undefined ? [] : [serializedSessionIds]
    const row = db.prepare(`
        SELECT 1 AS found
        FROM ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE} AS lookup
        INNER JOIN ${MESSAGE_CONTENT_SEARCH_TABLE} AS f
            ON f.rowid = lookup.search_rowid
        INNER JOIN sessions AS s
            ON s.id = f.session_id AND s.namespace = ?
        WHERE (
            lookup.is_truncated = 1
            OR (? = 2 AND lookup.short_index_truncated = 1)
        )${sessionScope}
        LIMIT 1
    `).get(namespace, queryLength, ...sessionScopeParams) as { found?: number } | undefined
    return row?.found === 1
}

export function backfillMessageContentSearchLookup(db: Database): void {
    ensureMessageContentSearchTable(db)
    const select = db.prepare(`
        SELECT rowid AS search_rowid, message_id
        FROM ${MESSAGE_CONTENT_SEARCH_TABLE}
        WHERE rowid > ?
        ORDER BY rowid ASC
        LIMIT ?
    `)
    const insert = db.prepare(`
        INSERT OR IGNORE INTO ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE} (
            search_rowid, message_id, target_message_id
        ) VALUES (?, ?, ?)
    `)

    let afterRowId = 0
    while (true) {
        const rows = select.all(afterRowId, SEARCH_LOOKUP_BACKFILL_BATCH_SIZE) as Array<{
            search_rowid: number
            message_id: string
        }>
        if (rows.length === 0) break

        for (const row of rows) {
            insert.run(row.search_rowid, row.message_id, row.message_id)
        }
        afterRowId = rows[rows.length - 1]!.search_rowid
    }
}

function getShortSearchGrams(text: string): { grams: string[]; truncated: boolean } {
    const characters = Array.from(text.toLocaleLowerCase())
    const grams = new Set<string>()
    let truncated = false

    for (let index = 0; index + 1 < characters.length; index += 1) {
        if (grams.size >= MAX_SHORT_SEARCH_GRAMS_PER_MESSAGE) {
            truncated = true
            break
        }
        grams.add(`${characters[index]!}${characters[index + 1]!}`)
    }

    return { grams: [...grams], truncated }
}

function boundSearchableText(text: string, maxCharacters = MAX_INDEXED_MESSAGE_CHARACTERS): string {
    if (text.length <= maxCharacters) return text

    // Slice before converting to code points so a very large message cannot
    // allocate an Array for its entire contents just to index its head and
    // tail. The cap is intentionally expressed in UTF-16 code units to keep
    // this work bounded even for messages containing only astral characters.
    const headCharacters = Math.floor((maxCharacters - INDEXED_TEXT_SEPARATOR.length) / 2)
    const tailCharacters = maxCharacters - INDEXED_TEXT_SEPARATOR.length - headCharacters
    let head = text.slice(0, headCharacters)
    let tail = text.slice(text.length - tailCharacters)
    const headLastCodeUnit = head.charCodeAt(head.length - 1)
    if (headLastCodeUnit >= 0xd800 && headLastCodeUnit <= 0xdbff) {
        head = head.slice(0, -1)
    }
    const tailFirstCodeUnit = tail.charCodeAt(0)
    if (tailFirstCodeUnit >= 0xdc00 && tailFirstCodeUnit <= 0xdfff) {
        tail = tail.slice(1)
    }
    return `${head}${INDEXED_TEXT_SEPARATOR}${tail}`
}

function boundSearchableTextWithMetadata(
    text: string,
    maxCharacters = MAX_INDEXED_MESSAGE_CHARACTERS
): { text: string; truncated: boolean } {
    const bounded = boundSearchableText(text, maxCharacters)
    return { text: bounded, truncated: bounded !== text }
}

function getShortSearchIndexData(text: string): { grams: string[]; truncated: boolean } {
    const bounded = boundSearchableTextWithMetadata(text, MAX_SHORT_SEARCH_TEXT_CHARACTERS)
    const grams = getShortSearchGrams(bounded.text)
    return {
        grams: grams.grams,
        truncated: bounded.truncated || grams.truncated
    }
}

export function backfillMessageContentSearchShortIndex(db: Database): void {
    db.transaction(() => {
        ensureMessageContentSearchTable(db)
        // A failed pre-v28 startup may have left a partially populated short
        // index behind. Remove obsolete unigram rows, then rebuild each row's
        // grams so a retry cannot retain entries outside the current cap.
        db.exec(`DELETE FROM ${MESSAGE_CONTENT_SEARCH_SHORT_TABLE} WHERE length(gram) < 2`)
        const select = db.prepare(`
            SELECT rowid AS search_rowid,
                   CASE WHEN length(searchable_text) <= ?
                        THEN searchable_text
                        ELSE substr(searchable_text, 1, ?) || ? || substr(searchable_text, -?)
                   END AS searchable_text,
                   length(searchable_text) AS searchable_text_length
            FROM ${MESSAGE_CONTENT_SEARCH_TABLE}
            WHERE rowid > ?
            ORDER BY rowid ASC
            LIMIT ?
        `)
        const insertShortGrams = db.prepare(`
            INSERT OR IGNORE INTO ${MESSAGE_CONTENT_SEARCH_SHORT_TABLE} (gram, search_rowid)
            SELECT value, ? FROM json_each(?)
        `)
        const clearRow = db.prepare(`
            DELETE FROM ${MESSAGE_CONTENT_SEARCH_SHORT_TABLE}
            WHERE search_rowid = ?
        `)
        const updateSearchableText = db.prepare(`
            UPDATE ${MESSAGE_CONTENT_SEARCH_TABLE}
            SET searchable_text = ?
            WHERE rowid = ?
        `)
        const updateShortIndexMetadata = db.prepare(`
            UPDATE ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE}
            SET short_index_truncated = ?
            WHERE search_rowid = ?
        `)

        let afterRowId = 0
        while (true) {
            const rows = select.all(
                MAX_INDEXED_MESSAGE_CHARACTERS,
                INDEXED_TEXT_HEAD_CHARACTERS,
                INDEXED_TEXT_SEPARATOR,
                INDEXED_TEXT_TAIL_CHARACTERS,
                afterRowId,
                SEARCH_LOOKUP_BACKFILL_BATCH_SIZE
            ) as Array<{
                search_rowid: number
                searchable_text: string
                searchable_text_length: number
            }>
            if (rows.length === 0) break

            for (const row of rows) {
                clearRow.run(row.search_rowid)
                const searchableText = boundSearchableText(row.searchable_text)
                if (row.searchable_text_length > MAX_INDEXED_MESSAGE_CHARACTERS
                    || searchableText !== row.searchable_text) {
                    updateSearchableText.run(searchableText, row.search_rowid)
                }
                const shortIndex = getShortSearchIndexData(searchableText)
                updateShortIndexMetadata.run(shortIndex.truncated ? 1 : 0, row.search_rowid)
                insertShortGrams.run(
                    row.search_rowid,
                    JSON.stringify(shortIndex.grams)
                )
            }
            afterRowId = rows[rows.length - 1]!.search_rowid
        }
    })()
}

export function createMessageContentSearchTable(db: Database): void {
    if (initializedDatabases.has(db)) return

    db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS ${MESSAGE_CONTENT_SEARCH_TABLE} USING fts5(
            searchable_text,
            message_id UNINDEXED,
            session_id UNINDEXED,
            seq UNINDEXED,
            created_at UNINDEXED,
            role UNINDEXED,
            tokenize = 'trigram'
        )
    `)
    db.exec(`
        CREATE TABLE IF NOT EXISTS ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE} (
            search_rowid INTEGER PRIMARY KEY AUTOINCREMENT,
            message_id TEXT NOT NULL UNIQUE,
            target_message_id TEXT NOT NULL,
            is_truncated INTEGER NOT NULL DEFAULT 0,
            short_index_truncated INTEGER NOT NULL DEFAULT 0
        )
    `)
    db.exec(`
        CREATE TABLE IF NOT EXISTS ${MESSAGE_CONTENT_SEARCH_SHORT_TABLE} (
            gram TEXT NOT NULL,
            search_rowid INTEGER NOT NULL,
            PRIMARY KEY (gram, search_rowid)
        ) WITHOUT ROWID
    `)
    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_message_content_search_short_rowid
        ON ${MESSAGE_CONTENT_SEARCH_SHORT_TABLE} (search_rowid)
    `)
    const lookupColumns = db.prepare(`PRAGMA table_info(${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE})`).all() as Array<{ name: string }>
    if (!lookupColumns.some((column) => column.name === 'target_message_id')) {
        // V26/V27 databases created the lookup without a separate target ID.
        // Keep schema v28 compatible by upgrading the derived table in place.
        db.exec(`ALTER TABLE ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE} ADD COLUMN target_message_id TEXT`)
    }
    if (!lookupColumns.some((column) => column.name === 'is_truncated')) {
        db.exec(`ALTER TABLE ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE} ADD COLUMN is_truncated INTEGER NOT NULL DEFAULT 0`)
    }
    if (!lookupColumns.some((column) => column.name === 'short_index_truncated')) {
        db.exec(`ALTER TABLE ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE} ADD COLUMN short_index_truncated INTEGER NOT NULL DEFAULT 0`)
    }
    db.exec(`
        UPDATE ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE}
        SET target_message_id = message_id
        WHERE target_message_id IS NULL
    `)
    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_message_content_search_lookup_target
        ON ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE} (target_message_id)
    `)
    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_message_content_search_lookup_truncated
        ON ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE} (is_truncated, search_rowid)
        WHERE is_truncated = 1
    `)
    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_message_content_search_lookup_short_truncated
        ON ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE} (short_index_truncated, search_rowid)
        WHERE short_index_truncated = 1
    `)
    // FTS5 UNINDEXED columns are intentionally not searchable, but SQLite
    // still has to scan the virtual table when deleting by one of them. Keep
    // an ordinary indexed message-id lookup so the write path stays bounded.
    // Existing rows are backfilled explicitly by schema migrations. Do not
    // scan the FTS table on every database reopen or first search.
    initializedDatabases.add(db)
}

function ensureMessageContentSearchTable(db: Database): void {
    if (!initializedDatabases.has(db)) {
        createMessageContentSearchTable(db)
    }
}

export function removeMessageContentSearchIndex(db: Database, messageId: string): void {
    ensureMessageContentSearchTable(db)
    const lookups = prepareCached(db, `
        SELECT search_rowid
        FROM ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE}
        WHERE target_message_id = ? OR message_id = ?
    `).all(messageId, messageId) as DbSearchLookupRow[]
    for (const lookup of lookups) {
        removeMessageContentSearchRow(db, lookup.search_rowid)
    }
}

function removeMessageContentSearchRow(db: Database, searchRowId: number): void {
    prepareCached(db, `DELETE FROM ${MESSAGE_CONTENT_SEARCH_SHORT_TABLE} WHERE search_rowid = ?`).run(searchRowId)
    prepareCached(db, `DELETE FROM ${MESSAGE_CONTENT_SEARCH_TABLE} WHERE rowid = ?`).run(searchRowId)
    prepareCached(db, `DELETE FROM ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE} WHERE search_rowid = ?`).run(searchRowId)
}

function removeMessageContentSearchIndexByKey(db: Database, searchKey: string): void {
    const lookup = prepareCached(db, `
        SELECT search_rowid
        FROM ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE}
        WHERE message_id = ?
    `).get(searchKey) as DbSearchLookupRow | undefined
    if (lookup) removeMessageContentSearchRow(db, lookup.search_rowid)
}

function insertMessageContentSearchIndex(
    db: Database,
    message: {
        id: string
        targetMessageId: string
        sessionId: string
        text: string
        role: 'user' | 'assistant'
        seq: number
        createdAt: number
        truncated?: boolean
    }
): void {
    const bounded = boundSearchableTextWithMetadata(message.text)
    const shortIndex = getShortSearchIndexData(bounded.text)
    prepareCached(db, `
        INSERT INTO ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE} (
            message_id, target_message_id, is_truncated, short_index_truncated
        ) VALUES (?, ?, ?, ?)
    `).run(
        message.id,
        message.targetMessageId,
        message.truncated === true || bounded.truncated ? 1 : 0,
        shortIndex.truncated ? 1 : 0
    )
    const lookup = prepareCached(db, `
        SELECT search_rowid
        FROM ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE}
        WHERE message_id = ?
    `).get(message.id) as DbSearchLookupRow | undefined
    if (!lookup) throw new Error('Failed to create message content search lookup')
    prepareCached(db, `
        INSERT INTO ${MESSAGE_CONTENT_SEARCH_TABLE} (
            rowid, searchable_text, message_id, session_id, seq, created_at, role
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
        lookup.search_rowid,
        bounded.text,
        message.targetMessageId,
        message.sessionId,
        message.seq,
        message.createdAt,
        message.role
    )
    const insertShortGrams = prepareCached(db, `
        INSERT OR IGNORE INTO ${MESSAGE_CONTENT_SEARCH_SHORT_TABLE} (gram, search_rowid)
        SELECT value, ? FROM json_each(?)
    `)
    insertShortGrams.run(
        lookup.search_rowid,
        JSON.stringify(shortIndex.grams)
    )
}

export function indexMessageContent(db: Database, message: IndexableMessage): void {
    // Pi emits cumulative live snapshots and reasoning streams emit replaceable
    // live snapshots every few hundred ms. They are ephemeral and skipped from FTS;
    // the explicit terminal snapshot carries the settled text and is indexed once.
    if (isLiveStreamSnapshot(message.content) || getLiveReasoningStreamId(message.content) !== null) return
    rememberInjectedTurnUuid(db, message.sessionId, message.content)
    ensureMessageContentSearchTable(db)
    const renderKey = extractMessageRenderKey(message.content)
    const searchKey = renderKey ? `${message.sessionId}:${renderKey}` : message.id
    removeMessageContentSearchIndex(db, message.id)
    if (searchKey !== message.id) removeMessageContentSearchIndexByKey(db, searchKey)
    if (message.invokedAt === null) return

    const maxSourceCharacters = MAX_INDEXED_MESSAGE_CHARACTERS
    const initialSearchable = extractSearchableMessageText(message.content, { maxSourceCharacters })
    const record = unwrapRoleWrappedRecordEnvelope(message.content)
    const parentUuid = extractAssistantParentUuid(record?.content)
    const searchable = parentUuid
        && initialSearchable?.role === 'assistant'
        && NO_RESPONSE_REQUESTED_TEXTS.has(initialSearchable.text.trim())
        ? extractSearchableMessageText(message.content, {
            maxSourceCharacters,
            injectedTurnUuids: getCachedInjectedTurnUuids(db, message.sessionId)
        })
        : initialSearchable
    if (!searchable) return

    insertMessageContentSearchIndex(db, {
        id: searchKey,
        targetMessageId: message.id,
        sessionId: message.sessionId,
        text: searchable.text,
        role: searchable.role,
        seq: message.seq,
        createdAt: message.createdAt,
        truncated: searchable.truncated === true
    })
}

export function rebuildMessageContentSearch(db: Database): void {
    db.transaction(() => {
        rebuildMessageContentSearchInternal(db)
    })()
}

function removeMessageContentSearchRowsForSessions(db: Database, sessionIds: string[]): void {
    if (sessionIds.length === 0) return
    const placeholders = sessionIds.map(() => '?').join(', ')
    removeMessageContentSearchRows(db, `SELECT id FROM messages WHERE session_id IN (${placeholders})`, sessionIds)
}

/** `messageIds` is a subquery yielding message ids; `params` are its bindings. */
function removeMessageContentSearchRows(db: Database, messageIds: string, params: string[]): void {
    db.prepare(`
        DELETE FROM ${MESSAGE_CONTENT_SEARCH_SHORT_TABLE}
        WHERE search_rowid IN (
            SELECT search_rowid
            FROM ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE}
            WHERE target_message_id IN (${messageIds})
        )
    `).run(...params)
    db.prepare(`
        DELETE FROM ${MESSAGE_CONTENT_SEARCH_TABLE}
        WHERE rowid IN (
            SELECT search_rowid
            FROM ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE}
            WHERE target_message_id IN (${messageIds})
        )
    `).run(...params)
    db.prepare(`
        DELETE FROM ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE}
        WHERE target_message_id IN (${messageIds})
    `).run(...params)
}

function rebuildMessageContentSearchInternal(db: Database, sessionIds?: string[]): void {
    createMessageContentSearchTable(db)

    const insertLookup = db.prepare(`
        INSERT INTO ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE} (
            message_id, target_message_id, is_truncated, short_index_truncated
        ) VALUES (?, ?, ?, ?)
    `)
    const getLookup = db.prepare(`
        SELECT search_rowid
        FROM ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE}
        WHERE message_id = ?
    `)
    const insert = db.prepare(`
        INSERT INTO ${MESSAGE_CONTENT_SEARCH_TABLE} (
            rowid, searchable_text, message_id, session_id, seq, created_at, role
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    const insertShortGrams = db.prepare(`
        INSERT OR IGNORE INTO ${MESSAGE_CONTENT_SEARCH_SHORT_TABLE} (gram, search_rowid)
        SELECT value, ? FROM json_each(?)
    `)

    let selectBatch: ReturnType<Database['prepare']>
    if (sessionIds) {
        const placeholders = sessionIds.map(() => '?').join(', ')
        removeMessageContentSearchRowsForSessions(db, sessionIds)
        selectBatch = db.prepare(`
            SELECT rowid AS row_id, id, session_id, content, created_at, seq, invoked_at
            FROM messages
            WHERE session_id IN (${placeholders})
              AND invoked_at IS NOT NULL
              AND rowid > ?
            ORDER BY rowid ASC
            LIMIT ?
        `)
    } else {
        db.exec(`DELETE FROM ${MESSAGE_CONTENT_SEARCH_TABLE}`)
        db.exec(`DELETE FROM ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE}`)
        db.exec(`DELETE FROM ${MESSAGE_CONTENT_SEARCH_SHORT_TABLE}`)
        selectBatch = db.prepare(`
            SELECT rowid AS row_id, id, session_id, content, created_at, seq, invoked_at
            FROM messages
            WHERE invoked_at IS NOT NULL
              AND rowid > ?
            ORDER BY rowid ASC
            LIMIT ?
        `)
    }

    invalidateInjectedTurnUuidCache(db, sessionIds)

    // Build the renderer-equivalent system-injected UUID set once per rebuild;
    // doing this inside the batch loop would turn a full rebuild into O(N²).
    const injectedTurnUuids = getInjectedTurnUuidsForSessions(db, sessionIds)
    let afterRowId = 0
    while (true) {
        const rows = (sessionIds
            ? selectBatch.all(...sessionIds, afterRowId, SEARCH_REBUILD_BATCH_SIZE)
            : selectBatch.all(afterRowId, SEARCH_REBUILD_BATCH_SIZE)) as DbMessageRow[]
        if (rows.length === 0) break

        for (const row of rows) {
            const decodedContent = decodeMessageContent(row.content)
            if (isLiveStreamSnapshot(decodedContent)) continue
            const renderKey = extractMessageRenderKey(decodedContent)
            const searchKey = renderKey ? `${row.session_id}:${renderKey}` : row.id
            removeMessageContentSearchIndex(db, row.id)
            if (searchKey !== row.id) removeMessageContentSearchIndexByKey(db, searchKey)
            const searchable = extractSearchableMessageText(decodedContent, {
                injectedTurnUuids,
                maxSourceCharacters: MAX_INDEXED_MESSAGE_CHARACTERS
            })
            if (!searchable) continue
            const bounded = boundSearchableTextWithMetadata(searchable.text)
            const shortIndex = getShortSearchIndexData(bounded.text)
            insertLookup.run(
                searchKey,
                row.id,
                searchable.truncated === true || bounded.truncated ? 1 : 0,
                shortIndex.truncated ? 1 : 0
            )
            const lookup = getLookup.get(searchKey) as DbSearchLookupRow | undefined
            if (!lookup) throw new Error('Failed to create message content search lookup')
            insert.run(
                lookup.search_rowid,
                bounded.text,
                row.id,
                row.session_id,
                row.seq,
                row.created_at,
                searchable.role
            )
            insertShortGrams.run(
                lookup.search_rowid,
                JSON.stringify(shortIndex.grams)
            )
        }

        afterRowId = rows[rows.length - 1]!.row_id
    }
}

export function rebuildMessageContentSearchForSessions(
    db: Database,
    sessionIds: string[],
    alreadyInTransaction = false
): void {
    if (sessionIds.length === 0) return
    const rebuild = () => rebuildMessageContentSearchInternal(db, sessionIds)
    if (alreadyInTransaction) {
        rebuild()
    } else {
        db.transaction(rebuild)()
    }
}

export function removeMessageContentSearchForSessions(db: Database, sessionIds: string[]): void {
    ensureMessageContentSearchTable(db)
    invalidateInjectedTurnUuidCache(db, sessionIds)
    removeMessageContentSearchRowsForSessions(db, sessionIds)
}

export function removeMessageContentSearchForSession(db: Database, sessionId: string): void {
    removeMessageContentSearchForSessions(db, [sessionId])
}

export function removeMessageContentSearchForMessages(db: Database, messageIds: string[]): void {
    ensureMessageContentSearchTable(db)
    removeMessageContentSearchRows(db, 'SELECT value FROM json_each(?)', [JSON.stringify(messageIds)])
}

function normalizeSearchQuery(query: string): string {
    return query.trim().replace(/\s+/g, ' ')
}

function escapeFtsPhrase(query: string): string {
    return `"${query.replaceAll('"', '""')}"`
}

function makeLikeSnippet(text: string, query: string): string {
    const lowerText = text.toLocaleLowerCase()
    const lowerQuery = query.toLocaleLowerCase()
    const matchAt = lowerText.indexOf(lowerQuery)
    const radius = 90
    const start = matchAt < 0 ? 0 : Math.max(0, matchAt - radius)
    const end = Math.min(text.length, (matchAt < 0 ? 0 : matchAt) + query.length + radius)
    const prefix = start > 0 ? '…' : ''
    const suffix = end < text.length ? '…' : ''
    return `${prefix}${text.slice(start, end)}${suffix}`.replace(/\s+/g, ' ').trim()
}

function isSqlTrue(value: unknown): boolean {
    return value === true || value === 1 || value === '1'
}

export function searchMessageContent(
    db: Database,
    query: string,
    namespace: string,
    limit: number = 50,
    sessionIds?: readonly string[]
): MessageContentSearchMatch[] {
    ensureMessageContentSearchTable(db)
    const normalizedQuery = normalizeSearchQuery(query)
    if (!normalizedQuery) return []

    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.floor(limit))) : 50
    const queryLength = [...normalizedQuery].length
    if (queryLength < MIN_INDEXED_QUERY_LENGTH) return []
    const scopedSessionIds = sessionIds === undefined
        ? undefined
        : [...new Set(sessionIds.map((sessionId) => sessionId.trim()).filter(Boolean))]
    if (scopedSessionIds?.length === 0) return []
    const serializedSessionIds = scopedSessionIds === undefined
        ? undefined
        : serializeContentSearchSessionIds(scopedSessionIds)
    if (serializedSessionIds === null) return []
    const sessionScope = scopedSessionIds === undefined
        ? ''
        : ' AND f.session_id IN (SELECT value FROM json_each(?))'
    const sessionScopeParams: string[] = serializedSessionIds === undefined ? [] : [serializedSessionIds]
    const useShortIndex = queryLength === MIN_INDEXED_QUERY_LENGTH
    const rows = useShortIndex
        ? db.prepare(`
            WITH ranked_matches AS (
                SELECT
                    f.rowid AS search_rowid,
                    f.message_id,
                    f.session_id,
                    f.role,
                    f.seq,
                    f.created_at,
                    f.searchable_text,
                    s.updated_at,
                    ROW_NUMBER() OVER (
                        PARTITION BY f.session_id
                        ORDER BY CAST(f.seq AS INTEGER) DESC,
                                 CAST(f.created_at AS INTEGER) DESC,
                                 f.message_id DESC
                    ) AS session_rank
                FROM ${MESSAGE_CONTENT_SEARCH_TABLE} AS f
                INNER JOIN ${MESSAGE_CONTENT_SEARCH_SHORT_TABLE} AS short
                    ON short.search_rowid = f.rowid AND short.gram = ?
                INNER JOIN ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE} AS lookup
                    ON lookup.search_rowid = f.rowid
                INNER JOIN sessions AS s
                    ON s.id = f.session_id AND s.namespace = ?
                WHERE 1 = 1${sessionScope}
            )
            SELECT ranked.message_id, ranked.session_id, ranked.role, ranked.seq,
                   ranked.created_at, ranked.searchable_text, lookup.is_truncated,
                   lookup.short_index_truncated
            FROM ranked_matches AS ranked
            INNER JOIN ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE} AS lookup
                ON lookup.search_rowid = ranked.search_rowid
            WHERE session_rank = 1
            ORDER BY updated_at DESC, CAST(seq AS INTEGER) DESC
            LIMIT ?
        `).all(normalizedQuery.toLocaleLowerCase(), namespace, ...sessionScopeParams, safeLimit) as DbSearchRow[]
        : db.prepare(`
            WITH ranked_matches AS (
                SELECT
                    f.rowid AS search_rowid,
                    f.message_id,
                    f.session_id,
                    f.role,
                    f.seq,
                    f.created_at,
                    s.updated_at,
                    ROW_NUMBER() OVER (
                        PARTITION BY f.session_id
                        ORDER BY CAST(f.seq AS INTEGER) DESC,
                                 CAST(f.created_at AS INTEGER) DESC,
                                 f.message_id DESC
                    ) AS session_rank
                FROM ${MESSAGE_CONTENT_SEARCH_TABLE} AS f
                INNER JOIN sessions AS s
                    ON s.id = f.session_id AND s.namespace = ?
                WHERE ${MESSAGE_CONTENT_SEARCH_TABLE} MATCH ?${sessionScope}
            )
            SELECT ranked.message_id, ranked.session_id, ranked.role, ranked.seq, ranked.created_at,
                   snippet(${MESSAGE_CONTENT_SEARCH_TABLE}, 0, '', '', '…', 24) AS snippet,
                   lookup.is_truncated, lookup.short_index_truncated
            FROM ranked_matches AS ranked
            INNER JOIN ${MESSAGE_CONTENT_SEARCH_TABLE} AS f
                ON f.rowid = ranked.search_rowid
            INNER JOIN ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE} AS lookup
                ON lookup.search_rowid = ranked.search_rowid
            WHERE ranked.session_rank = 1
              AND ${MESSAGE_CONTENT_SEARCH_TABLE} MATCH ?
            ORDER BY ranked.updated_at DESC, CAST(ranked.seq AS INTEGER) DESC
            LIMIT ?
        `).all(namespace, escapeFtsPhrase(normalizedQuery), ...sessionScopeParams, escapeFtsPhrase(normalizedQuery), safeLimit) as DbSearchRow[]

    return rows.map((row) => ({
        sessionId: row.session_id,
        messageId: row.message_id,
        role: row.role,
        seq: Number(row.seq),
        createdAt: Number(row.created_at),
        truncated: isSqlTrue(row.is_truncated)
            || (useShortIndex && isSqlTrue(row.short_index_truncated)),
        snippet: useShortIndex
            ? makeLikeSnippet(row.searchable_text ?? '', normalizedQuery)
            : String(row.snippet ?? '').replace(/\s+/g, ' ').trim()
    }))
}

/**
 * Return every matching message in one session for in-chat navigation.
 *
 * The sidebar deliberately deduplicates to one result per session. Once a
 * result is opened, the chat needs the message-level result set so the user
 * can move between older and newer matches without loading the whole session.
 */
export function searchMessageContentInSession(
    db: Database,
    query: string,
    namespace: string,
    sessionId: string,
    limit: number = 500
): SessionMessageContentSearchResult {
    ensureMessageContentSearchTable(db)
    const normalizedQuery = normalizeSearchQuery(query)
    if (!normalizedQuery) return { matches: [], total: 0, hasPotentiallyIncompleteResults: false }

    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(1000, Math.floor(limit))) : 500
    const queryLength = [...normalizedQuery].length
    if (queryLength < MIN_INDEXED_QUERY_LENGTH) {
        return { matches: [], total: 0, hasPotentiallyIncompleteResults: false }
    }
    const useShortIndex = queryLength === MIN_INDEXED_QUERY_LENGTH
    const countRow = useShortIndex
        ? db.prepare(`
            SELECT COUNT(*) AS count
            FROM ${MESSAGE_CONTENT_SEARCH_TABLE} AS f
            INNER JOIN ${MESSAGE_CONTENT_SEARCH_SHORT_TABLE} AS short
                ON short.search_rowid = f.rowid AND short.gram = ?
            INNER JOIN sessions AS s
                ON s.id = f.session_id AND s.namespace = ?
            WHERE f.session_id = ?
        `).get(normalizedQuery.toLocaleLowerCase(), namespace, sessionId) as { count: number | string }
        : db.prepare(`
            SELECT COUNT(*) AS count
            FROM ${MESSAGE_CONTENT_SEARCH_TABLE} AS f
            INNER JOIN sessions AS s
                ON s.id = f.session_id AND s.namespace = ?
            WHERE f.session_id = ?
              AND ${MESSAGE_CONTENT_SEARCH_TABLE} MATCH ?
        `).get(namespace, sessionId, escapeFtsPhrase(normalizedQuery)) as { count: number | string }

    const rows = useShortIndex
        ? db.prepare(`
            SELECT f.message_id, f.session_id, f.role, f.seq, f.created_at, f.searchable_text,
                   lookup.is_truncated, lookup.short_index_truncated
            FROM ${MESSAGE_CONTENT_SEARCH_TABLE} AS f
            INNER JOIN ${MESSAGE_CONTENT_SEARCH_SHORT_TABLE} AS short
                ON short.search_rowid = f.rowid AND short.gram = ?
            INNER JOIN ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE} AS lookup
                ON lookup.search_rowid = f.rowid
            INNER JOIN sessions AS s
                ON s.id = f.session_id AND s.namespace = ?
            WHERE f.session_id = ?
            ORDER BY CAST(f.seq AS INTEGER) DESC
            LIMIT ?
        `).all(normalizedQuery.toLocaleLowerCase(), namespace, sessionId, safeLimit) as DbSearchRow[]
        : db.prepare(`
            SELECT f.message_id, f.session_id, f.role, f.seq, f.created_at,
                   snippet(${MESSAGE_CONTENT_SEARCH_TABLE}, 0, '', '', '…', 24) AS snippet,
                   lookup.is_truncated, lookup.short_index_truncated
            FROM ${MESSAGE_CONTENT_SEARCH_TABLE} AS f
            INNER JOIN ${MESSAGE_CONTENT_SEARCH_LOOKUP_TABLE} AS lookup
                ON lookup.search_rowid = f.rowid
            INNER JOIN sessions AS s
                ON s.id = f.session_id AND s.namespace = ?
            WHERE f.session_id = ?
              AND ${MESSAGE_CONTENT_SEARCH_TABLE} MATCH ?
            ORDER BY CAST(f.seq AS INTEGER) DESC
            LIMIT ?
        `).all(namespace, sessionId, escapeFtsPhrase(normalizedQuery), safeLimit) as DbSearchRow[]

    return {
        matches: rows.map((row) => ({
            sessionId: row.session_id,
            messageId: row.message_id,
            role: row.role,
            seq: Number(row.seq),
            createdAt: Number(row.created_at),
            truncated: isSqlTrue(row.is_truncated)
                || (useShortIndex && isSqlTrue(row.short_index_truncated)),
            snippet: useShortIndex
                ? makeLikeSnippet(row.searchable_text ?? '', normalizedQuery)
                : String(row.snippet ?? '').replace(/\s+/g, ' ').trim()
        })),
        total: Number(countRow?.count ?? 0),
        hasPotentiallyIncompleteResults: hasPotentiallyIncompleteMessageContent(
            db,
            namespace,
            normalizedQuery,
            [sessionId]
        )
    }
}
