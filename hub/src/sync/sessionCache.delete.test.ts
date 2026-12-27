import { describe, expect, it } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { setImmediate as nextTick } from 'node:timers/promises'
import type { SyncEvent } from '@hapi/protocol/types'
import { Store } from '../store'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'

function setup() {
    const store = new Store(':memory:')
    const events: SyncEvent[] = []
    const publisher = { emit: (event: SyncEvent) => events.push(event) } as unknown as EventPublisher
    const newCache = () => new SessionCache(store, publisher)
    const cache = newCache()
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
    return { store, events, cache, newCache, addSession, rows }
}

describe('SessionCache.deleteSession', () => {
    it('removes a large session at once and empties it in batches', async () => {
        const { store, events, cache, addSession, rows } = setup()
        const kept = addSession('kept', 3)
        const large = addSession('large', 1_200)

        await cache.deleteSession(large)

        // Gone for every reader and writer while most rows are still there.
        expect(rows('messages')).toBe(703)
        expect(events.at(-1)).toEqual({ type: 'session-removed', sessionId: large, namespace: 'default' })
        expect(cache.refreshSession(large)).toBeNull()
        expect(store.sessions.getSessions().map((session) => session.id)).toEqual([kept])
        expect(store.messages.searchContent('needle', 'default').every((match) => match.sessionId === kept)).toBe(true)
        expect(() => store.addMessageForCurrentSession(large, { role: 'user' })).toThrow('not found')
        await expect(cache.deleteSession(large)).rejects.toThrow('Session not found')

        while (store.sessions.getDeletedSessionId()) await nextTick()
        expect(rows('sessions')).toBe(1)
        expect(rows('messages')).toBe(3)
        expect(rows('message_content_search')).toBe(3)
    })

    it('finishes an interrupted delete after a restart', async () => {
        const { store, newCache, addSession, rows } = setup()
        const large = addSession('large', 1_200)
        store.sessions.markSessionDeleted(large, 'default')
        store.sessions.purgeDeletedSessionBatch(large)

        const restarted = newCache()
        restarted.reloadAll()
        expect(restarted.getSessions()).toEqual([])
        await restarted.purgeDeletedSessions()

        expect(rows('sessions')).toBe(0)
        expect(rows('messages')).toBe(0)
        expect(rows('message_content_search_lookup')).toBe(0)
    })
})
