import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION, Store } from './index'
import { SESSION_RECEIPTS_TABLE_SQL } from './sessionReceipts'

/**
 * v38→v39: session receipts. Every path that builds the schema — a fresh
 * database, the step ladder, the shortcut that takes a v26 database forward —
 * has to end up with the table. Upstream's own real slot — unchanged from
 * main, kept first so a database already at v38 via plain upstream main runs
 * it the same way here (#1717's own schema is appended after, at v39+).
 */

const tempDirs: string[] = []

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        Bun.gc(true)
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
})

function tempDatabasePath(tag: string): string {
    const dir = mkdtempSync(join(tmpdir(), `hapi-migration-v39-${tag}-`))
    tempDirs.push(dir)
    return join(dir, 'hapi.db')
}

const RECEIPT_OBJECTS = ['idx_session_receipts_child', 'idx_session_receipts_parent', 'session_receipts']

/** Names of the given tables and indexes that exist. */
function objects(db: Database, names: readonly string[]): string[] {
    return (db.prepare(
        `SELECT name FROM sqlite_master WHERE name IN (${names.map(() => '?').join(', ')}) ORDER BY name`
    ).all(...names) as Array<{ name: string }>).map((row) => row.name)
}

function userVersion(db: Database): number {
    return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
}

/** Take a current database back to the shape before this step: no receipts. */
function dropReceiptTable(db: Database, version: number): void {
    db.exec(`
        DROP TABLE session_receipts;
        PRAGMA user_version = ${version};
    `)
}

function insertReceipt(store: Store): string {
    return store.sessionReceipts.insert({ childSessionId: 'worker', parentSessionId: 'home', taskLocalId: 't', kind: 'turn_end', now: 1 }).id
}

function internalDbOf(store: Store): Database {
    return (store as unknown as { db: Database }).db
}

describe('schema migration v38 to v39', () => {
    it('adds the table and its indexes to a v38 database, and it works', () => {
        const dbPath = tempDatabasePath('from-v38')
        new Store(dbPath).close()
        const old = new Database(dbPath)
        dropReceiptTable(old, 38)
        expect(objects(old, RECEIPT_OBJECTS)).toEqual([])
        expect(userVersion(old)).toBe(38)
        old.close()

        const migrated = new Store(dbPath)
        const internalDb = internalDbOf(migrated)
        expect(userVersion(internalDb)).toBe(SCHEMA_VERSION)
        expect(objects(internalDb, RECEIPT_OBJECTS)).toEqual(RECEIPT_OBJECTS)
        const receiptId = insertReceipt(migrated)
        expect(migrated.sessionReceipts.get(receiptId)).toMatchObject({ childSessionId: 'worker', state: 'pending' })
        expect(migrated.sessionReceipts.listUnsettled()).toHaveLength(1)
        migrated.close()
    })

    it('adds them to a v26 database as well: the shortcut runs every step up to here', () => {
        const dbPath = tempDatabasePath('from-v26')
        new Store(dbPath).close()
        const old = new Database(dbPath)
        dropReceiptTable(old, 26)
        old.close()

        const migrated = new Store(dbPath)
        const internalDb = internalDbOf(migrated)
        expect(userVersion(internalDb)).toBe(SCHEMA_VERSION)
        expect(objects(internalDb, RECEIPT_OBJECTS)).toEqual(RECEIPT_OBJECTS)
        insertReceipt(migrated)
        migrated.close()
    })

    it('is idempotent: a database that stopped mid-upgrade runs the step again and keeps its rows', () => {
        const store = new Store(':memory:')
        const receiptId = insertReceipt(store)
        const step = (store as unknown as { migrateFromV38ToV39: () => void }).migrateFromV38ToV39.bind(store)
        step()
        step()
        const internalDb = internalDbOf(store)
        internalDb.exec(SESSION_RECEIPTS_TABLE_SQL)
        expect(objects(internalDb, RECEIPT_OBJECTS)).toEqual(RECEIPT_OBJECTS)
        expect(store.sessionReceipts.listUnsettled().map((receipt) => receipt.id)).toEqual([receiptId])
        store.close()
    })

    it('gives a fresh database the final shape', () => {
        const store = new Store(':memory:')
        const internalDb = internalDbOf(store)
        expect(userVersion(internalDb)).toBe(SCHEMA_VERSION)
        expect(objects(internalDb, RECEIPT_OBJECTS)).toEqual(RECEIPT_OBJECTS)
        insertReceipt(store)
        store.close()
    })

    it('is not stamped on a fresh database either, when the schema it just built lacks the table', () => {
        const dbPath = tempDatabasePath('fresh-without-receipts')
        // A schema that stops one table short: the same position an upgrade that was interrupted is in.
        const prototype = Store.prototype as unknown as { createSchema: () => void }
        const createSchema = prototype.createSchema
        prototype.createSchema = function (this: Store) {
            createSchema.call(this)
            internalDbOf(this).exec('DROP TABLE session_receipts')
        }
        try {
            expect(() => new Store(dbPath)).toThrow(/missing required tables \(session_receipts\)/)
        } finally {
            prototype.createSchema = createSchema
        }
        const raw = new Database(dbPath)
        expect(userVersion(raw)).toBe(0)
        raw.close()
        // Opened again with the whole schema, it is built and stamped as any other fresh database.
        const repaired = new Store(dbPath)
        expect(userVersion(internalDbOf(repaired))).toBe(SCHEMA_VERSION)
        expect(objects(internalDbOf(repaired), RECEIPT_OBJECTS)).toEqual(RECEIPT_OBJECTS)
        repaired.close()
    })

    it('is not stamped on a database that lacks the table', () => {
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
