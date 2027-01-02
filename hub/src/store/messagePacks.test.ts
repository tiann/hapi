import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

import { Store } from '.'
import { decodeMessageContents } from './contentCodec'
import { packIdleSessions, type PackOptions } from './messagePacker'

const NEXT_MONTH = Date.now() + 30 * 24 * 60 * 60 * 1000
const tool = (value: string) => ({ role: 'agent', content: { type: 'codex', data: { type: 'tool-call-result', callId: 'c', output: value } } })
const text = (value: string) => ({ role: 'agent', content: { type: 'codex', data: { type: 'message', message: value } } })
// Tool output, because the search index would spend seconds parsing long text.
const long = (i: number) => tool(`message ${i} é🙂\n${`line of tool output ${i % 7}\n`.repeat(40)}`)

let store: Store
let db: Database
const internalDb = (value: Store) => (value as unknown as { db: Database }).db
const newSession = (tag: string) => store.sessions.getOrCreateSession(tag, { path: '/p', host: 'h' }, null, 'default').id
const pack = (options: PackOptions = {}) => packIdleSessions(db, { now: NEXT_MONTH, ...options })
const rows = (id: string) => store.messages.getAllMessages(id)

function fill(id: string, count: number): void {
    store.runInTransaction(() => {
        for (let i = 0; i < count; i++) store.messages.addMessage(id, long(i))
    })
}

/** Every pack's count equals the rows that refer to it, and no pack is missing or left over. */
function expectConsistent(packs?: number): void {
    const counted = db.prepare(`
        SELECT CAST(substr(content, 6) AS INTEGER) AS id, COUNT(*) AS refs FROM messages
        WHERE substr(content, 1, 5) = 'pack:' GROUP BY 1 ORDER BY 1
    `).all()
    expect(db.prepare('SELECT pack_id AS id, refs FROM message_pack_refs ORDER BY 1').all()).toEqual(counted)
    expect(db.prepare('SELECT id FROM message_packs ORDER BY 1').all()).toEqual(counted.map((row) => ({ id: (row as { id: number }).id })))
    if (packs !== undefined) expect(counted).toHaveLength(packs)
}

beforeEach(() => {
    store = new Store(':memory:')
    db = internalDb(store)
})
afterEach(() => store.close())

describe('message packs', () => {
    it('returns the same messages from compressed, plain and legacy rows, and leaves readable JSON lines', async () => {
        const id = newSession('a')
        fill(id, 120)
        store.messages.addMessage(id, { role: 'user', content: 'short' })
        // As written before compression was added.
        db.prepare('UPDATE messages SET content = ? WHERE seq = 6').run(JSON.stringify(long(5)))
        const before = rows(id)

        const totals = await pack()

        expect(totals).toMatchObject({ packs: 1, messages: 120 })
        expect(totals.bytesAfter).toBeLessThan(totals.bytesBefore / 2)
        expect(rows(id)).toEqual(before)
        expectConsistent(1)
        const { data } = db.prepare('SELECT data FROM message_packs').get() as { data: Uint8Array }
        expect((data[4]! >> 2) & 1).toBe(1)
        const lines = zstdDecompressSync(data).toString('utf8').trimEnd().split('\n').map((line) => JSON.parse(line) as unknown)
        expect(lines).toEqual(before.slice(1).map((message) => message.content))
        // Nothing is left to do, and new messages are written as before.
        expect(await pack()).toMatchObject({ packs: 0 })
        store.messages.addMessage(id, long(1))
        expect(rows(id).at(-1)?.content).toEqual(long(1))
    })

    it('splits at 4 MB and leaves out larger messages, active sessions and recent sessions', async () => {
        const id = newSession('a')
        const user = (length: number) => ({ role: 'user', content: 'x'.repeat(length) })
        for (const length of [1, 3e6, 3e6, 5e6]) store.messages.addMessage(id, user(length))
        db.prepare("UPDATE messages SET content = json_object('role', 'user', 'content', printf('%.*c', 3000000, 'x')) WHERE seq IN (2, 3)").run()
        const before = rows(id)
        const active = newSession('active')
        fill(active, 5)
        expect(await packIdleSessions(db)).toMatchObject({ packs: 0 })
        // Agent output alone does not update the session row.
        db.exec('UPDATE sessions SET updated_at = 0, active_at = 0')
        expect(await packIdleSessions(db)).toMatchObject({ packs: 0 })
        expect(await pack({ isActive: (sessionId) => sessionId === active })).toMatchObject({ packs: 2, messages: 2 })
        expect(rows(id)).toEqual(before)
        expectConsistent(2)
    })

    it('leaves out queued and scheduled messages and live snapshots', async () => {
        const id = newSession('a')
        fill(id, 5)
        store.messages.addMessage(id, long(6), 'queued')
        store.messages.addMessage(id, long(7), 'scheduled', NEXT_MONTH * 2)
        const live = { role: 'agent', content: { type: 'codex', data: { type: 'message', id: 's', live: true, message: 'x'.repeat(300) } } }
        store.messages.addMessage(id, live)
        expect(await pack()).toMatchObject({ messages: 4 })
        expect(store.messages.getUninvokedLocalMessages(id).map((row) => row.content)).toEqual([long(6), long(7)])
        expect(rows(id).at(-1)?.content).toEqual(live)
        expect(store.messages.getMatureScheduledMessages(NEXT_MONTH * 3).map((row) => row.content)).toEqual([long(7)])
    })

    it('survives merging, moving some rows, editing, rewinding and deleting', async () => {
        const a = newSession('a')
        const b = newSession('b')
        fill(a, 39)
        store.messages.addMessage(a, text('packed needle'))
        fill(b, 39)
        await pack()
        expectConsistent(2)
        store.messages.addMessage(b, text('unpacked needle'))
        const contents = [...rows(a), ...rows(b)].map((message) => message.content)

        // Merging rebuilds the search index from the stored messages.
        store.messages.mergeSessionMessages(a, b)
        expect(store.messages.searchContentInSession('needle', 'default', b).total).toBe(2)
        expect(rows(b).map((message) => message.content)).toEqual(contents)
        expectConsistent(2)

        // Rows of one pack in two sessions.
        const c = newSession('c')
        db.prepare('UPDATE messages SET session_id = ? WHERE session_id = ? AND seq BETWEEN 31 AND 50').run(c, b)
        expect(rows(c).map((message) => message.content)).toEqual(contents.slice(30, 50))
        expectConsistent(2)

        // The first pack stays for the rows that moved to c.
        db.prepare('UPDATE messages SET content = ? WHERE session_id = ? AND seq = 1').run(JSON.stringify(text('edited')), b)
        expect(rows(b)[0]?.content).toEqual(text('edited'))
        expectConsistent(2)
        const cut = rows(b)[10]!
        store.messages.truncateOpenCodeRewind(b, cut.seq, cut.id)
        expect(rows(b).map((message) => message.content)).toEqual([text('edited'), ...contents.slice(1, 10)])
        expectConsistent(2)

        store.sessions.deleteSession(b, 'default')
        expect(rows(c).map((message) => message.content)).toEqual(contents.slice(30, 50))
        expectConsistent(2)
        store.sessions.deleteSession(c, 'default')
        expectConsistent(0)
    })

    it('leaves rows alone that change or disappear while they are being packed', async () => {
        const id = newSession('a')
        fill(id, 120)
        const contents = rows(id).map((message) => message.content)
        const packing = pack()
        while (!db.prepare('SELECT 1 FROM message_packs').get()) {
            // Rewritten before its batch, whichever slice we are in.
            db.prepare("UPDATE messages SET content = ? WHERE seq = 120").run(JSON.stringify(text('new')))
            await Bun.sleep(0)
        }
        db.prepare("DELETE FROM messages WHERE seq = 119").run()
        await packing
        expect(rows(id).map((message) => message.content)).toEqual([...contents.slice(0, 118), text('new')])
        expectConsistent(1)
    })

    it('stops when the session resumes, and packs the rest and later additions in the next passes', async () => {
        const id = newSession('a')
        fill(id, 120)
        const before = rows(id)
        const done = new Map<string, string>()
        let active = false
        const packing = pack({ done, isActive: () => active })
        while (!db.prepare('SELECT 1 FROM message_packs').get()) await Bun.sleep(0)
        active = true
        expect((await packing).messages).toBeLessThan(120)
        expect(rows(id)).toEqual(before)
        expectConsistent(1)

        await pack({ done })
        expectConsistent(1)
        expect(rows(id)).toEqual(before)
        expect(db.prepare("SELECT 1 FROM messages WHERE substr(content, 1, 5) <> 'pack:' AND seq > 1").get()).toBeNull()
        expect(await pack({ done })).toMatchObject({ messages: 0 })
        // A merge or import adds rows without touching the activity time.
        const other = newSession('b')
        fill(other, 20)
        db.prepare('UPDATE messages SET session_id = ?, seq = seq + 120 WHERE session_id = ?').run(id, other)
        expect(await pack({ done })).toMatchObject({ messages: 20 })
        expectConsistent()
    })

    it('unpacks each pack once for a page that alternates between more packs than are cached', async () => {
        const error = spyOn(console, 'error').mockImplementation(() => {})
        try {
            const sessions = Array.from({ length: 6 }, (_, i) => newSession(`s${i}`))
            for (const id of sessions) fill(id, 20)
            await pack()
            expectConsistent(6)
            sessions.forEach((id, i) => db.prepare('UPDATE messages SET session_id = ?, seq = seq * 6 + ?, invoked_at = seq * 6 + ? WHERE session_id = ?')
                .run(sessions[0]!, i, i, id))
            expect(new Set(store.messages.getMessagesByPosition(sessions[0]!, 200).map((message) => message.seq)).size).toBe(120)
            // Every attempt to unpack a damaged pack is logged, so the log counts them.
            db.exec("UPDATE message_packs SET data = x'00'")
            const reopened = Database.deserialize(db.serialize())
            const contents = decodeMessageContents(reopened, reopened.prepare('SELECT content FROM messages ORDER BY seq').all() as Array<{ content: string }>)
            // The first message of each session was never packed.
            expect(contents.filter((content) => content === null)).toHaveLength(114)
            expect(error).toHaveBeenCalledTimes(6)
            reopened.close()
        } finally {
            error.mockRestore()
        }
    })

    it('finds open tool calls below a packed newest message without unpacking on every sweep', async () => {
        const id = newSession('a')
        fill(id, 10)
        const call = (status: string) => ({ role: 'agent', content: { type: 'codex', data: { type: 'tool-call', callId: 'resumed', name: 'x', status, input: long(1) } } })
        store.messages.addMessage(id, call('pending'))
        store.messages.addMessage(id, text('waiting '.repeat(50)))
        await pack()
        expect(store.messages.endsInPack(id)).toBe(true)
        expect(store.messages.getLiveToolWork(id)).toBe(true)
        // A resumed agent that repeats the same snapshot leaves the packed row as it is.
        store.messages.upsertToolCallMessage(id, call('pending'), 'resumed')
        expect(rows(id)).toHaveLength(12)
        expect(store.messages.getLiveToolWork(id)).toBe(true)
        const parse = spyOn(JSON, 'parse')
        try {
            expect(store.messages.getLiveToolWork(id)).toBe(true)
            expect(parse).not.toHaveBeenCalled()
        } finally {
            parse.mockRestore()
        }
        db.prepare('UPDATE messages SET content = ? WHERE session_id = ? AND seq = 11').run(JSON.stringify(call('completed')), id)
        expect(store.messages.getLiveToolWork(id)).toBe(false)
        expectConsistent(1)
    })

    it('loses only the messages of a damaged pack', async () => {
        const error = spyOn(console, 'error').mockImplementation(() => {})
        try {
            const damaged = newSession('a')
            const intact = newSession('b')
            fill(damaged, 20)
            fill(intact, 20)
            const before = rows(intact)
            await pack()
            const row = db.prepare("SELECT CAST(substr(content, 6) AS INTEGER) AS id FROM messages WHERE session_id = ? AND seq = 2").get(damaged) as { id: number }
            const { data } = db.prepare('SELECT data FROM message_packs WHERE id = ?').get(row.id) as { data: Uint8Array }
            data[data.length >> 1]! ^= 1
            db.prepare('UPDATE message_packs SET data = ? WHERE id = ?').run(data, row.id)

            // What every hub start asks must not unpack anything.
            expect(store.messages.hasConversationContent(damaged)).toBe(true)
            expect(store.messages.endsInPack(damaged)).toBe(true)
            expect(error).not.toHaveBeenCalled()

            expect(rows(damaged).map((message) => message.content)).toEqual([long(0), ...Array(19).fill(null)])
            expect(error).toHaveBeenCalledTimes(1)
            expect(rows(intact)).toEqual(before)
            store.sessions.deleteSession(damaged, 'default')
            expectConsistent(1)
        } finally {
            error.mockRestore()
        }
    })
})

describe('message packs on disk', () => {
    it('upgrades a v43 database, and stays readable when the hub is killed at any point of packing', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-packs-'))
        const log = spyOn(console, 'log').mockImplementation(() => {})
        try {
            const path = join(dir, 'hub.db')
            store.close()
            store = new Store(path)
            const id = newSession('a')
            fill(id, 400)
            const before = rows(id)
            store.close()
            const old = new Database(path)
            old.exec(`
                DROP TRIGGER message_pack_row_deleted; DROP TRIGGER message_pack_row_rewritten;
                DROP TABLE message_packs; DROP TABLE message_pack_refs; PRAGMA user_version = 43;
            `)
            old.close()

            const partlyPacked: number[] = []
            let packs = 0
            // A child packs and is killed later each time; the last one finishes.
            for (const killAfterCommits of [1, 3, Infinity]) {
                // close() leaves the connection to the garbage collector, and its
                // late close can lock the file while the child opens it.
                Bun.gc(true)
                const child = Bun.spawn([process.execPath, join(import.meta.dir, 'messagePacks.kill.fixture.ts'), path, String(NEXT_MONTH), String(killAfterCommits)], { stdout: 'ignore', stderr: 'inherit' })
                await child.exited
                expect(child.signalCode).toBe(killAfterCommits === Infinity ? null : 'SIGKILL')
                store = new Store(path)
                db = internalDb(store)
                expect((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok')
                expect(rows(id)).toEqual(before)
                expectConsistent()
                partlyPacked.push((db.prepare("SELECT COUNT(*) AS n FROM messages WHERE substr(content, 1, 5) = 'pack:'").get() as { n: number }).n)
                // An interrupted pack is finished, not stored a second time.
                packs = (db.prepare('SELECT COUNT(*) AS n FROM message_packs').get() as { n: number }).n
                store.close()
            }
            expect(partlyPacked[0]).toBeGreaterThan(0)
            expect(partlyPacked[0]).toBeLessThan(400)
            expect(partlyPacked.at(-1)).toBe(399)
            expect(packs).toBe(1)
        } finally {
            log.mockRestore()
            rmSync(dir, { recursive: true, force: true })
            store = new Store(':memory:')
        }
    }, 30_000)
})
