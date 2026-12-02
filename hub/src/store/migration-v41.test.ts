import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION, Store } from './index'

/**
 * v40→v41: `paused_tasks` on bots, with the schedules of the home chat that
 * pausing the bot stopped. Every path that builds the schema — a fresh
 * database and the step ladder — ends up with the column.
 */

const tempDirs: string[] = []

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        Bun.gc(true)
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
})

function tempDatabasePath(tag: string): string {
    const dir = mkdtempSync(join(tmpdir(), `hapi-migration-v41-${tag}-`))
    tempDirs.push(dir)
    return join(dir, 'hapi.db')
}

function userVersion(db: Database): number {
    return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
}

function columnNames(db: Database, table: string): string[] {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name)
}

function internalDbOf(store: Store): Database {
    return (store as unknown as { db: Database }).db
}

function insertBot(store: Store): string {
    return store.bots.insert({
        namespace: 'default', name: 'Ops', purpose: '', machineId: 'm', homeDir: '/h', agent: 'claude',
        model: null, permissionMode: null, state: 'active', now: 1
    }).id
}

describe('schema migration v40 to v41', () => {
    it('adds the column to a v40 database; a bot that predates it has no paused schedules, and what is kept later stays', () => {
        const dbPath = tempDatabasePath('from-v40')
        const first = new Store(dbPath)
        const botId = insertBot(first)
        first.close()
        const old = new Database(dbPath)
        old.exec(`
            ALTER TABLE bots DROP COLUMN paused_tasks;
            PRAGMA user_version = 40;
        `)
        expect(columnNames(old, 'bots')).not.toContain('paused_tasks')
        expect(userVersion(old)).toBe(40)
        old.close()

        const migrated = new Store(dbPath)
        const internalDb = internalDbOf(migrated)
        expect(userVersion(internalDb)).toBe(SCHEMA_VERSION)
        expect(columnNames(internalDb, 'bots')).toContain('paused_tasks')
        expect(migrated.bots.get(botId)?.pausedTasks).toEqual([])
        const kept = [
            { id: 'task-a', fingerprint: 'as-paused-a', nextRunAt: 1_700_000_000_000 },
            { id: 'task-b', fingerprint: 'as-paused-b', nextRunAt: null }
        ]
        migrated.bots.update(botId, { pausedTasks: kept }, 2)
        migrated.close()

        const again = new Store(dbPath)
        expect(again.bots.get(botId)?.pausedTasks).toEqual(kept)
        again.close()
    })

    it('gives a fresh database the column, and reads anything but a well-formed list as none', () => {
        const store = new Store(':memory:')
        const internalDb = internalDbOf(store)
        expect(userVersion(internalDb)).toBe(SCHEMA_VERSION)
        expect(columnNames(internalDb, 'bots')).toContain('paused_tasks')
        const botId = insertBot(store)
        expect(store.bots.get(botId)?.pausedTasks).toEqual([])
        for (const raw of ['not json', '{"id":"task-a"}', '[{"id":"task-a"}]', '[{"id":"task-a","fingerprint":"f","nextRunAt":"soon"}]', 'null']) {
            internalDb.prepare('UPDATE bots SET paused_tasks = ? WHERE id = ?').run(raw, botId)
            expect(store.bots.get(botId)?.pausedTasks, raw).toEqual([])
        }
        store.close()
    })

    it('is idempotent: a database that stopped mid-upgrade runs the step again and keeps its rows', () => {
        const store = new Store(':memory:')
        const botId = insertBot(store)
        const step = (store as unknown as { migrateFromV40ToV41: () => void }).migrateFromV40ToV41.bind(store)
        step()
        step()
        expect(columnNames(internalDbOf(store), 'bots').filter((name) => name === 'paused_tasks')).toEqual(['paused_tasks'])
        expect(store.bots.get(botId)?.id).toBe(botId)
        store.close()
    })
})
