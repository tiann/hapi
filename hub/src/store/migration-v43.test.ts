import { expect, it, spyOn } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '.'

it('adds joined_turn to messages when upgrading a v42 database, unknown for what is there', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hapi-joined-turn-v43-migration-'))
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
        const path = join(dir, 'hub.db')
        const prompt = { role: 'user', content: { type: 'text', text: 'hi' } }
        const seed = new Store(path)
        const { id } = seed.sessions.getOrCreateSession('s', { path: '/p', host: 'h' }, null, 'default')
        seed.messages.addMessage(id, prompt, 'before')
        seed.messages.markMessagesInvoked(id, ['before'], 1)
        seed.close()
        const legacy = new Database(path)
        legacy.exec('ALTER TABLE messages DROP COLUMN joined_turn; PRAGMA user_version = 42;')
        legacy.close()

        const migrated = new Store(path)
        try {
            for (const [localId, joinedTurn] of [['steered', true], ['queued', false]] as const) {
                migrated.messages.addMessage(id, prompt, localId)
                migrated.messages.markMessagesInvoked(id, [localId], 2, { joinedTurn })
            }
            const rows = migrated.messages.getAllMessages(id)
            expect(rows.map((row) => [row.localId, row.joinedTurn])).toEqual([['before', null], ['steered', 1], ['queued', 0]])

            // A copied transcript keeps what is known about its prompts.
            const copy = migrated.sessions.getOrCreateSession('copy', { path: '/p', host: 'h' }, null, 'default').id
            migrated.messages.copyMessagesToSession(copy, rows)
            expect(migrated.messages.getAllMessages(copy).map((row) => row.joinedTurn)).toEqual([null, 1, 0])
        } finally {
            migrated.close()
        }
    } finally {
        log.mockRestore()
        rmSync(dir, { recursive: true, force: true })
    }
})
