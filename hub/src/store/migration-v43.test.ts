import { expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION, Store } from './index'

/**
 * SCHEMA_VERSION stays at 44 (monotonic). v42→v43 is a no-op (confirmed_at
 * never added after #2992 strip); v43→v44 creates the footer-recovery index.
 */
it('adds idx_messages_session_created_at when upgrading a v42 database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hapi-messages-created-at-v44-migration-'))
    try {
        const path = join(dir, 'hub.db')
        const seed = new Store(path)
        seed.close()

        const legacy = new Database(path)
        legacy.exec(`
            DROP INDEX IF EXISTS idx_messages_session_created_at;
            PRAGMA user_version = 42;
        `)
        legacy.close()

        const migrated = new Store(path)
        try {
            const db = (migrated as unknown as { db: Database }).db
            expect(
                (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
            ).toBe(SCHEMA_VERSION)
            expect(SCHEMA_VERSION).toBe(44)
            const indexes = (
                db.prepare(`PRAGMA index_list('messages')`).all() as Array<{ name: string }>
            ).map((row) => row.name)
            expect(indexes).toContain('idx_messages_session_created_at')
            const turnCols = (
                db.prepare('PRAGMA table_info(session_turns)').all() as Array<{ name: string }>
            ).map((row) => row.name)
            expect(turnCols).not.toContain('confirmed_at')
        } finally {
            migrated.close()
        }
    } finally {
        Bun.gc(true)
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
})

it('opens a database already stamped at 44 without refusing (#2967 strip)', () => {
    // Intermediate tip stamped 44; renumbering SCHEMA_VERSION down to 43
    // would throw currentVersion > SCHEMA_VERSION. Keep 44 monotonic.
    const dir = mkdtempSync(join(tmpdir(), 'hapi-schema-44-open-'))
    try {
        const path = join(dir, 'hub.db')
        const seed = new Store(path)
        seed.close()

        const stamped = new Database(path)
        stamped.exec('PRAGMA user_version = 44;')
        stamped.close()

        const opened = new Store(path)
        try {
            const db = (opened as unknown as { db: Database }).db
            expect(
                (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
            ).toBe(44)
            const indexes = (
                db.prepare(`PRAGMA index_list('messages')`).all() as Array<{ name: string }>
            ).map((row) => row.name)
            expect(indexes).toContain('idx_messages_session_created_at')
        } finally {
            opened.close()
        }
    } finally {
        Bun.gc(true)
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
})

it('creates idx_messages_session_created_at on a fresh database', () => {
    const store = new Store(':memory:')
    try {
        const db = (store as unknown as { db: Database }).db
        const indexes = (
            db.prepare(`PRAGMA index_list('messages')`).all() as Array<{ name: string }>
        ).map((row) => row.name)
        expect(indexes).toContain('idx_messages_session_created_at')
        expect(
            (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
        ).toBe(SCHEMA_VERSION)
        const turnCols = (
            db.prepare('PRAGMA table_info(session_turns)').all() as Array<{ name: string }>
        ).map((row) => row.name)
        expect(turnCols).not.toContain('confirmed_at')
    } finally {
        store.close()
    }
})
