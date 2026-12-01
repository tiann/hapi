import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareCursorImportOnDisk } from './cursorImportSessions'

describe('prepareCursorImportOnDisk history floor', () => {
    const uuid = '11111111-2222-3333-4444-555555555555'
    let home = ''
    afterEach(() => { if (home) rmSync(home, { recursive: true, force: true }) })

    function legacyStore(blobs: number): void {
        home = mkdtempSync(join(tmpdir(), 'cursor-import-floor-'))
        const dir = join(home, '.cursor', 'chats', 'abc123', uuid)
        mkdirSync(dir, { recursive: true })
        const db = new Database(join(dir, 'store.db'))
        db.run('CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB)')
        for (let i = 0; i < blobs; i++) db.run('INSERT INTO blobs VALUES (?, ?)', [`b${i}`, 'x'])
        db.close()
    }

    it('refuses a legacy store below the hub floor without copying it', async () => {
        legacyStore(19)
        const out = await prepareCursorImportOnDisk({ uuid, workspacePath: '/tmp/proj', home, minBlobCount: 100 })
        expect(out).toMatchObject({ success: false, reason: 'size_mismatch' })
        expect(existsSync(join(home, '.cursor', 'acp-sessions', uuid))).toBe(false)
    })
})
