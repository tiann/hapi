import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'

// bun:sqlite only loads under Bun; run the real module in a bun subprocess
// (same pattern as opencodeSessions.test.ts).
const RUNNER = /* ts */ `
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { prepareCursorImportOnDisk } from './cursorImportSessions'

const uuid = '11111111-2222-3333-4444-555555555555'
const home = mkdtempSync(join(tmpdir(), 'cursor-import-floor-'))
try {
    const dir = join(home, '.cursor', 'chats', 'abc123', uuid)
    mkdirSync(dir, { recursive: true })
    const db = new Database(join(dir, 'store.db'))
    db.run('CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB)')
    for (let i = 0; i < 19; i++) db.run('INSERT INTO blobs VALUES (?, ?)', ['b' + i, 'x'])
    db.close()
    const out = await prepareCursorImportOnDisk({ uuid, workspacePath: '/tmp/proj', home, minBlobCount: 100 })
    console.log(JSON.stringify({ out, copied: existsSync(join(home, '.cursor', 'acp-sessions', uuid)) }))
} finally {
    rmSync(home, { recursive: true, force: true })
}
`

describe('prepareCursorImportOnDisk history floor', () => {
    it('refuses a legacy store below the hub floor without copying it', () => {
        const result = spawnSync('bun', ['-e', RUNNER], { cwd: import.meta.dirname, encoding: 'utf-8' })
        if (result.status !== 0) throw new Error(result.stderr)
        const output = JSON.parse(result.stdout.trim().split('\n').filter(Boolean).pop() ?? '{}')
        expect(output.out).toMatchObject({ success: false, reason: 'size_mismatch' })
        expect(output.copied).toBe(false)
    })

    it('refuses a resume-time upgrade at once when an ACP copy exists', () => {
        const runner = RUNNER.replace("'.cursor', 'chats', 'abc123', uuid", "'.cursor', 'acp-sessions', uuid").replace('minBlobCount: 100', 'minBlobCount: 0')
        const result = spawnSync('bun', ['-e', runner], { cwd: import.meta.dirname, encoding: 'utf-8' })
        if (result.status !== 0) throw new Error(result.stderr)
        const output = JSON.parse(result.stdout.trim().split('\n').filter(Boolean).pop() ?? '{}')
        expect(output.out).toMatchObject({ success: false, reason: 'target_already_exists' })
    })

    it('refuses a legacy store whose blobs cannot be counted', () => {
        const runner = RUNNER.replace('CREATE TABLE blobs', 'CREATE TABLE other').replace(/^.*INSERT INTO blobs.*$/m, '')
        const result = spawnSync('bun', ['-e', runner], { cwd: import.meta.dirname, encoding: 'utf-8' })
        if (result.status !== 0) throw new Error(result.stderr)
        const output = JSON.parse(result.stdout.trim().split('\n').filter(Boolean).pop() ?? '{}')
        expect(output.out).toMatchObject({ success: false, reason: 'size_mismatch', message: expect.stringContaining('uncountable') })
        expect(output.copied).toBe(false)
    })
})
