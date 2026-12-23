import { expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION, Store } from './index'

/**
 * v43→v44: persist the transcript message that produced lastNotify (#2998).
 */
it('adds last_notify_message_id when upgrading a v43 database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hapi-last-notify-message-id-v44-migration-'))
    try {
        const path = join(dir, 'hub.db')
        const seed = new Store(path)
        seed.close()

        const legacy = new Database(path)
        legacy.exec(`
            ALTER TABLE sessions DROP COLUMN last_notify_message_id;
            PRAGMA user_version = 43;
        `)
        legacy.close()

        const migrated = new Store(path)
        try {
            const db = (migrated as unknown as { db: Database }).db
            expect(
                (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
            ).toBe(SCHEMA_VERSION)
            expect(SCHEMA_VERSION).toBe(44)
            const columns = (
                db.prepare(`PRAGMA table_info(sessions)`).all() as Array<{ name: string }>
            ).map((row) => row.name)
            expect(columns).toContain('last_notify_message_id')
        } finally {
            migrated.close()
        }
    } finally {
        Bun.gc(true)
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
})

it('creates last_notify_message_id on a fresh database', () => {
    const store = new Store(':memory:')
    try {
        const db = (store as unknown as { db: Database }).db
        const columns = (
            db.prepare(`PRAGMA table_info(sessions)`).all() as Array<{ name: string }>
        ).map((row) => row.name)
        expect(columns).toContain('last_notify_message_id')
        expect(
            (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
        ).toBe(SCHEMA_VERSION)
    } finally {
        store.close()
    }
})
