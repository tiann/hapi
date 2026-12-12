import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// CLI unit tests run under Node; bun:sqlite needs Bun, so exercise the store in a child.
describe('Cursor native history store', () => {
    it('forks at the current tip and at an older root, and rejects a foreign workspace', () => {
        const config = mkdtempSync(join(tmpdir(), 'hapi-cursor-store-'))
        try {
            const result = spawnSync('bun', ['-e', `
                import assert from 'node:assert/strict'
                import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
                import { join } from 'node:path'
                import { createHash, randomUUID } from 'node:crypto'
                import { Database } from 'bun:sqlite'
                import { readCursorHistoryRoot, forkCursorHistoryStore } from './cursorHistoryStore'
                const id = randomUUID(), cwd = '/work'
                const dir = join(process.env.CURSOR_CONFIG_DIR, 'acp-sessions', id)
                mkdirSync(dir, { recursive: true })
                writeFileSync(join(dir, 'meta.json'), JSON.stringify({ schemaVersion: 1, cwd }))
                const db = new Database(join(dir, 'store.db'), { create: true })
                db.exec('PRAGMA journal_mode = WAL; PRAGMA user_version = 1; CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)')
                const blob = (s) => { const d = Buffer.from(s); const h = createHash('sha256').update(d).digest('hex'); db.prepare('INSERT INTO blobs VALUES (?, ?)').run(h, d); return h }
                const first = blob('turn1'), second = blob('turn2')
                const meta = (root) => Buffer.from(JSON.stringify({ agentId: id, name: 'Chat', mode: 'default', latestRootBlobId: root })).toString('hex')
                db.prepare("INSERT INTO meta VALUES ('0', ?)").run(meta(second))
                assert.equal(readCursorHistoryRoot(cwd, id), second)
                assert.equal(readCursorHistoryRoot('/other', id), null)
                const readMeta = (sid) => {
                    const copy = new Database(join(process.env.CURSOR_CONFIG_DIR, 'acp-sessions', sid, 'store.db'), { readonly: true })
                    try { return JSON.parse(Buffer.from(copy.query("SELECT value FROM meta WHERE key = '0'").get().value, 'hex').toString()) } finally { copy.close() }
                }
                const tip = forkCursorHistoryStore(cwd, id)
                assert.notEqual(tip, id)
                assert.equal(readCursorHistoryRoot(cwd, tip), second)
                assert.equal(readMeta(tip).mode, 'default')
                const old = forkCursorHistoryStore(cwd, id, first)
                assert.equal(readCursorHistoryRoot(cwd, old), first)
                assert.throws(() => forkCursorHistoryStore(cwd, id, 'f'.repeat(64)))
                assert.throws(() => forkCursorHistoryStore('/other', id))
                assert.equal(readCursorHistoryRoot(cwd, id), second, 'source untouched')
            `], { cwd: __dirname, env: { ...process.env, CURSOR_CONFIG_DIR: config }, encoding: 'utf8' })
            expect(result.stderr).toBe('')
            expect(result.status).toBe(0)
        } finally {
            rmSync(config, { recursive: true, force: true })
        }
    })
})
