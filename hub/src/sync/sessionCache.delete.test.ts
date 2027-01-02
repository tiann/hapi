import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SyncEvent } from '@hapi/protocol/types'
import { RpcRegistry } from '../socket/rpcRegistry'
import { Store } from '../store'
import { SessionIdentityConflictError } from '../store/sessions'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'
import { SyncEngine } from './syncEngine'

function setup(path = ':memory:') {
    const store = new Store(path)
    const events: SyncEvent[] = []
    const publisher = { emit: (event: SyncEvent) => events.push(event) } as unknown as EventPublisher
    const cache = new SessionCache(store, publisher)
    const addSession = (tag: string, messages: number) => {
        const { id } = cache.getOrCreateSession(tag, { path: '/tmp', host: 'h' }, null, 'default')
        store.runInTransaction(() => {
            for (let i = 0; i < messages; i++) {
                store.messages.addMessage(id, { role: 'user', content: { type: 'text', text: `needle ${i}` } })
            }
        })
        return id
    }
    const db = (store as unknown as { db: Database }).db
    const rows = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
    return { store, events, cache, addSession, rows }
}

describe('SessionCache.deleteSession', () => {
    // Every look at the clock takes 1 ms, so that no batch can finish a large session.
    let clock: ReturnType<typeof spyOn>
    beforeEach(() => {
        let now = 0
        clock = spyOn(performance, 'now').mockImplementation(() => ++now)
    })
    afterEach(() => clock.mockRestore())

    it('removes a large session at once and empties it in batches', async () => {
        const { store, events, cache, addSession, rows } = setup()
        const kept = addSession('kept', 3)
        const large = addSession('large', 300)
        const small = addSession('small', 1)
        store.scratchlist.create(large, 'note', { entryId: 'entry' })

        await cache.deleteSession(large)
        await cache.deleteSession(small)

        // Gone for every reader and writer while most rows are still there.
        expect(rows('messages')).toBeGreaterThan(100)
        expect(rows('sessions')).toBe(2)
        expect(events).toContainEqual({ type: 'session-removed', sessionId: large, namespace: 'default' })
        expect(cache.refreshSession(large)).toBeNull()
        expect(store.sessions.getSessions().map((session) => session.id)).toEqual([kept])
        expect(store.messages.searchContent('needle', 'default').every((match) => match.sessionId === kept)).toBe(true)
        expect(() => store.addMessageForCurrentSession(large, { role: 'user' })).toThrow('not found')
        expect(store.scratchlist.update(large, 'entry', { text: 'late' })).toBeNull()
        expect(store.scratchlist.create(large, 'late').outcome).toBe('session-not-found')
        expect(() => store.sessions.getOrCreateSession('new', {}, null, 'default', undefined, undefined, undefined, large))
            .toThrow(SessionIdentityConflictError)
        await expect(cache.deleteSession(large)).rejects.toThrow('Session not found')

        while (store.sessions.getDeletedSessionId()) await Bun.sleep(1)
        expect(rows('sessions')).toBe(1)
        expect(rows('messages')).toBe(3)
        expect(rows('message_content_search')).toBe(3)
    })

    it('does not send scheduled prompts, and a later small delete picks up a failed purge', async () => {
        const { store, cache, addSession, rows } = setup()
        const large = addSession('large', 1)
        const small = addSession('small', 1)
        store.messages.addMessage(large, { role: 'user' }, 'scheduled', Date.now() + 1_000)
        const scheduled = () => store.messages.getMatureScheduledMessages(Date.now() + 10_000)
        expect(scheduled()).toHaveLength(1)

        store.sessions.markSessionDeleted(large, 'default')
        expect(rows('messages')).toBe(3)
        expect(scheduled()).toEqual([])

        await cache.deleteSession(small)
        while (store.sessions.getDeletedSessionId()) await Bun.sleep(1)
        expect(rows('messages')).toBe(0)
    })

    it('finishes an interrupted delete when the hub starts again', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-delete-'))
        const path = join(dir, 'hapi.db')
        const before = setup(path)
        const large = before.addSession('large', 300)
        before.store.sessions.markSessionDeleted(large, 'default')
        before.store.sessions.purgeDeletedSessionBatch(large)
        before.store.close()

        const { store, rows } = setup(path)
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        expect(engine.getSessions()).toEqual([])
        while (store.sessions.getDeletedSessionId()) await Bun.sleep(1)
        engine.stop()

        expect(rows('sessions')).toBe(0)
        expect(rows('messages')).toBe(0)
        expect(rows('message_content_search_lookup')).toBe(0)
        store.close()
        rmSync(dir, { recursive: true, force: true })
    })
})
