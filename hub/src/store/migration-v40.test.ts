import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION, Store } from './index'
import { BOTS_TABLE_SQL } from './bots'
import { SESSION_RECEIPTS_TABLE_SQL } from './sessionReceipts'

/**
 * v39→v40: bots, their item ledger with its event log, and session receipts.
 * Every path that builds the schema — a fresh database, the step ladder, the
 * shortcut that takes a v26 database forward — has to end up with all four.
 */

const tempDirs: string[] = []

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        Bun.gc(true)
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
})

function tempDatabasePath(tag: string): string {
    const dir = mkdtempSync(join(tmpdir(), `hapi-migration-v40-${tag}-`))
    tempDirs.push(dir)
    return join(dir, 'hapi.db')
}

const BOT_TABLES = ['bot_item_events', 'bot_items', 'bots', 'session_receipts']

function tables(db: Database, names: readonly string[]): string[] {
    return (db.prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${names.map(() => '?').join(', ')}) ORDER BY name`
    ).all(...names) as Array<{ name: string }>).map((row) => row.name)
}

function userVersion(db: Database): number {
    return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
}

/** Take a current database back to the shape before this step (v39: session tasks already there): no bots, no ledger, no receipts. */
function dropBotTables(db: Database, version: number): void {
    db.exec(`
        DROP TABLE session_receipts;
        DROP TABLE bot_item_events;
        DROP TABLE bot_items;
        DROP TABLE bots;
        PRAGMA user_version = ${version};
    `)
}

function insertBot(store: Store): { botId: string; itemId: string } {
    const bot = store.bots.insert({
        namespace: 'default', name: 'Ops', purpose: '', machineId: 'm', homeDir: '/h', agent: 'claude',
        model: null, permissionMode: null, state: 'active', now: 1
    })
    const item = store.bots.createItem({
        botId: bot.id, sessionId: 'home', title: 'a', detail: '', status: 'planned', workerSessionId: null, actor: 'bot', now: 1
    })
    return { botId: bot.id, itemId: item.id }
}

function internalDbOf(store: Store): Database {
    return (store as unknown as { db: Database }).db
}

describe('schema migration v39 to v40', () => {
    it('adds the four tables to a v39 database, and they work', () => {
        const dbPath = tempDatabasePath('from-v39')
        new Store(dbPath).close()
        const old = new Database(dbPath)
        dropBotTables(old, 39)
        expect(tables(old, BOT_TABLES)).toEqual([])
        expect(userVersion(old)).toBe(39)
        old.close()

        const migrated = new Store(dbPath)
        const internalDb = internalDbOf(migrated)
        expect(userVersion(internalDb)).toBe(SCHEMA_VERSION)
        expect(tables(internalDb, BOT_TABLES)).toEqual(BOT_TABLES)
        const { botId, itemId } = insertBot(migrated)
        expect(migrated.bots.listEvents(itemId)).toHaveLength(1)
        migrated.sessionReceipts.insert({ childSessionId: 'worker', parentSessionId: 'home', taskLocalId: 't', kind: 'turn_end', now: 1 })
        expect(migrated.sessionReceipts.listUnsettled()).toHaveLength(1)
        // Rows cascade with their bot.
        internalDb.prepare('DELETE FROM bots WHERE id = ?').run(botId)
        expect(migrated.bots.listItems(botId)).toEqual([])
        expect(internalDb.prepare('SELECT COUNT(*) AS n FROM bot_item_events').get()).toEqual({ n: 0 })
        migrated.close()
    })

    it('adds them to a v26 database as well: the shortcut runs every step up to here', () => {
        const dbPath = tempDatabasePath('from-v26')
        new Store(dbPath).close()
        const old = new Database(dbPath)
        dropBotTables(old, 26)
        old.close()

        const migrated = new Store(dbPath)
        const internalDb = internalDbOf(migrated)
        expect(userVersion(internalDb)).toBe(SCHEMA_VERSION)
        expect(tables(internalDb, BOT_TABLES)).toEqual(BOT_TABLES)
        insertBot(migrated)
        migrated.close()
    })

    it('is idempotent: a database that stopped mid-upgrade runs the step again and keeps its rows', () => {
        const store = new Store(':memory:')
        const { itemId } = insertBot(store)
        const step = (store as unknown as { migrateFromV39ToV40: () => void }).migrateFromV39ToV40.bind(store)
        step()
        step()
        expect(store.bots.listEvents(itemId)).toHaveLength(1)
        const internalDb = internalDbOf(store)
        internalDb.exec(BOTS_TABLE_SQL)
        internalDb.exec(SESSION_RECEIPTS_TABLE_SQL)
        expect(tables(internalDb, BOT_TABLES)).toEqual(BOT_TABLES)
        store.close()
    })

    it('gives a fresh database the final shape, including the name rule that lets a failed bot be created again', () => {
        const store = new Store(':memory:')
        const internalDb = internalDbOf(store)
        expect(userVersion(internalDb)).toBe(SCHEMA_VERSION)
        expect(tables(internalDb, BOT_TABLES)).toEqual(BOT_TABLES)
        const index = internalDb.prepare(
            "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_bots_live_name'"
        ).get() as { sql: string }
        expect(index.sql).toContain("state NOT IN ('archived', 'failed')")
        store.close()
    })

    it('is not stamped on a database that lacks one of the tables', () => {
        const dbPath = tempDatabasePath('not-stamped')
        new Store(dbPath).close()
        const old = new Database(dbPath)
        old.exec(`
            DROP TABLE session_receipts;
            PRAGMA user_version = ${SCHEMA_VERSION};
        `)
        old.close()

        expect(() => new Store(dbPath)).toThrow(/missing required tables \(session_receipts\)/)
    })
})
