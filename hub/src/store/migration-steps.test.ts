import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION, Store } from './index'

/**
 * Tables the steps after v26 add, one per kind of step: a table of its own,
 * a table with a foreign key, and one that a later step widens.
 */
const TABLES_ADDED_AFTER_V26 = ['session_jobs', 'session_redirects', 'passkey_credentials']
const DROP_THEM = TABLES_ADDED_AFTER_V26.map((table) => `DROP TABLE IF EXISTS ${table};`).join('\n')

const tempDirs: string[] = []

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        Bun.gc(true)
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
})

/** A database at the current schema, put back to `version` without the tables later steps add. */
function databaseAt(version: number): string {
    const dir = mkdtempSync(join(tmpdir(), `hapi-migration-steps-v${version}-`))
    tempDirs.push(dir)
    const dbPath = join(dir, 'hapi.db')
    new Store(dbPath).close()
    const old = new Database(dbPath)
    old.exec(`
        ${DROP_THEM}
        PRAGMA user_version = ${version};
    `)
    old.close()
    return dbPath
}

function tablesOf(store: Store): Set<string> {
    const db = (store as unknown as { db: Database }).db
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
    return new Set(rows.map((row) => row.name))
}

function versionOf(dbPath: string): number {
    const db = new Database(dbPath)
    try {
        return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
    } finally {
        db.close()
    }
}

describe('the step migrations', () => {
    it(`take a v26 database through every step up to v${SCHEMA_VERSION}`, () => {
        const dbPath = databaseAt(26)
        const store = new Store(dbPath)
        try {
            const tables = tablesOf(store)
            for (const table of TABLES_ADDED_AFTER_V26) {
                expect(tables.has(table), table).toBe(true)
            }
        } finally {
            store.close()
        }
        expect(versionOf(dbPath)).toBe(SCHEMA_VERSION)
    })

    it('refuse to stamp a database one step behind that a step of its own did not complete', () => {
        const dbPath = databaseAt(SCHEMA_VERSION - 1)
        expect(() => new Store(dbPath)).toThrow(/missing required tables/)
        // Left where it was, so the next start runs that step again instead of trusting the stamp.
        expect(versionOf(dbPath)).toBe(SCHEMA_VERSION - 1)
    })
})
