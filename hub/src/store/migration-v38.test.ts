import { expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '.'

it('upgrades a v37 message table and preserves existing rows and cursors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hapi-v38-'))
    const path = join(dir, 'hub.db')
    try {
        const seed = new Store(path)
        const session = seed.sessions.getOrCreateSession('v37-messages', {}, null, 'default')
        const original = seed.messages.addMessage(session.id, { role: 'user', content: 'keep' }, 'queued')
        seed.close()

        const v37 = new Database(path)
        v37.exec(`
            DROP INDEX idx_messages_agy_steer_placement_expiry;
            ALTER TABLE sessions DROP COLUMN agy_steer_floor;
            ALTER TABLE messages DROP COLUMN agy_steer_owner;
            ALTER TABLE messages DROP COLUMN agy_steer_seq;
            ALTER TABLE messages DROP COLUMN agy_steer_placed_at;
            ALTER TABLE messages DROP COLUMN agy_steer_expires_at;
            PRAGMA user_version = 37
        `)
        v37.close()

        const migrated = new Store(path)
        try {
            expect(migrated.messages.getMessagesByPosition(session.id, 10)).toEqual([original])
            expect(migrated.messages.getAgySteerAttempt(session.id, 'queued')).toBeNull()
            const attempt = { owner: 'v38-owner', seq: 1 }
            expect(migrated.messages.beginAgySteerAttempt(session.id, 'queued', attempt)).toBe('started')
            expect(migrated.messages.placeAgySteerAttempt(session.id, 'queued', attempt, 1_000, 2_000)).toBe(true)
            expect(migrated.sessions.getSession(session.id)?.agySteerFloor).toBe(1_000)
            expect(migrated.messages.getAgySteerAttempt(session.id, 'queued')).toEqual({
                ...attempt, pending: true, placedAt: 1_000, expiresAt: 2_000
            })
        } finally {
            migrated.close()
        }
    } finally {
        Bun.gc(true)
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
})
