import { expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION, Store } from './index'

/**
 * v39→v40: #1717 blocker-footer columns, the first of three steps appended
 * after upstream's real v37→v38 (push-prefs) / v38→v39 (session receipts).
 *
 * Regression for a real Blocker (tiann/hapi#2520 review, 2026-12-08): an
 * earlier resolution of the v37/v38 numbering collision with upstream kept
 * THIS branch's own v37→v38/v38→v39/v39→v40 slots and pushed upstream's
 * push-prefs/receipts migrations to v40→v41/v41→v42 instead. A database that
 * had already reached v39 via plain upstream `main` (no #1717 at all) then
 * skipped straight past all three #1717 steps when upgraded to a build
 * containing this PR — it already had the receipts table and preferences_json
 * column (from its own real v37/v38), so every #1717 step's idempotent
 * "already exists" check saw nothing to do, and the row got stamped at
 * SCHEMA_VERSION anyway. Blocked footer writes then failed with "no such
 * column", and Mark Unblocked returned HTTP 500. The fix puts #1717's own
 * steps at v39→v40/v40→v41/v41→v42, after upstream's real slots.
 */
it('adds the #1717 blocked columns to a real upstream-origin v39 database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hapi-blocked-columns-v39-upgrade-'))
    try {
        const path = join(dir, 'hub.db')
        // A fresh store already has every column this build knows about,
        // including #1717's. Strip just the ones a plain-upstream v39
        // database would never have had, then stamp it back to v39 — the
        // same position upstream's own migration chain reaches on its own.
        const seed = new Store(path)
        seed.close()
        const legacy = new Database(path)
        legacy.exec(`
            ALTER TABLE sessions DROP COLUMN last_notify_status;
            ALTER TABLE sessions DROP COLUMN last_notify_at;
            ALTER TABLE sessions DROP COLUMN last_notify_note;
            ALTER TABLE sessions DROP COLUMN blocked_ack_at;
            ALTER TABLE sessions DROP COLUMN blocked_ack_reason;
            ALTER TABLE sessions DROP COLUMN last_notify_cleared_at;
            ALTER TABLE sessions DROP COLUMN last_notify_updated_at;
            ALTER TABLE sessions DROP COLUMN last_notify_received_at;
            ALTER TABLE sessions DROP COLUMN last_notify_cleared_author_at;
            ALTER TABLE sessions DROP COLUMN blocked_ack_key;
            PRAGMA user_version = 39;
        `)
        legacy.close()

        const migrated = new Store(path)
        try {
            const internalDb = (migrated as unknown as { db: Database }).db
            expect((internalDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
                .toBe(SCHEMA_VERSION)
            const columns = new Set(
                (internalDb.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>)
                    .map((row) => row.name)
            )
            for (const column of [
                'last_notify_status', 'last_notify_at', 'last_notify_note',
                'blocked_ack_at', 'blocked_ack_reason',
                'last_notify_cleared_at', 'last_notify_updated_at',
                'last_notify_received_at', 'last_notify_cleared_author_at', 'blocked_ack_key'
            ]) {
                expect(columns.has(column), column).toBe(true)
            }

            // The actual regression: a footer write must not throw.
            const session = migrated.sessions.getOrCreateSession('upgraded', { path: '/tmp' }, null, 'default')
            expect(() => migrated.sessions.setSessionBlockedAck(
                session.id, { at: Date.now(), reason: 'handled', keys: [] }, 'default'
            )).not.toThrow()
        } finally {
            migrated.close()
        }
    } finally {
        Bun.gc(true)
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
})
