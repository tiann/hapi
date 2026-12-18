import { expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION, Store } from './index'

/**
 * v42→v43: session_turns.confirmed_at — confirmation time separate from queue
 * started_at (#2967 / #2966).
 */
it('adds confirmed_at and backfills agent/patch turns when upgrading a v42 database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hapi-confirmed-at-v43-migration-'))
    try {
        const path = join(dir, 'hub.db')
        const seed = new Store(path)
        const session = seed.sessions.getOrCreateSession(
            'confirm-upgrade',
            { path: '/tmp' },
            null,
            'default'
        )
        seed.turns.open(session.id, 'default', 1_000, 'agent')
        seed.turns.close(session.id, 2_000, 'idle')
        seed.turns.open(session.id, 'default', 3_000, 'hub_prompt')
        seed.close()

        const legacy = new Database(path)
        legacy.exec(`
            ALTER TABLE session_turns DROP COLUMN confirmed_at;
            PRAGMA user_version = 42;
        `)
        // After DROP, agent row has no confirmed_at; hub_prompt likewise.
        legacy.close()

        const migrated = new Store(path)
        try {
            const db = (migrated as unknown as { db: Database }).db
            expect(
                (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
            ).toBe(SCHEMA_VERSION)
            const columns = new Set(
                (db.prepare('PRAGMA table_info(session_turns)').all() as Array<{ name: string }>)
                    .map((row) => row.name)
            )
            expect(columns.has('confirmed_at')).toBe(true)

            const rows = db.prepare(`
                SELECT started_by, started_at, confirmed_at
                FROM session_turns
                WHERE session_id = ?
                ORDER BY started_at
            `).all(session.id) as Array<{
                started_by: string
                started_at: number
                confirmed_at: number | null
            }>
            expect(rows).toHaveLength(2)
            expect(rows[0]).toMatchObject({
                started_by: 'agent',
                started_at: 1_000,
                confirmed_at: 1_000
            })
            expect(rows[1]).toMatchObject({
                started_by: 'hub_prompt',
                started_at: 3_000,
                confirmed_at: null
            })
        } finally {
            migrated.close()
        }
    } finally {
        Bun.gc(true)
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
})
