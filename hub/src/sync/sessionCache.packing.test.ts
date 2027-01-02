import { expect, it } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { Store } from '../store'
import { packIdleSessions } from '../store/messagePacker'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'

it('finds the todo list of an imported message before it is packed, and sees a connected agent as active', async () => {
    const store = new Store(':memory:')
    const newCache = () => new SessionCache(store, { emit() {} } as unknown as EventPublisher)
    const pack = (cache: SessionCache) => packIdleSessions((store as unknown as { db: Database }).db, {
        now: Date.now() + 30 * 24 * 60 * 60 * 1000,
        isActive: (id) => cache.getSession(id)?.active === true,
        beforePackingNewest: (id) => cache.backfillTodosBeforePacking(id)
    })
    const cache = newCache()
    const { id } = cache.getOrCreateSession('s', { path: '/p', host: 'h' }, null, 'default')
    const todos = [{ id: '1', content: 'imported', status: 'pending', priority: 'medium' }]
    const todoWrite = { type: 'tool_use', name: 'TodoWrite', input: { todos } }
    const output = (block: unknown) => ({ role: 'agent', content: { type: 'output', data: { type: 'assistant', message: { content: [block] } } } })
    for (let i = 0; i < 20; i++) store.messages.addImportedMessage(id, output({ type: 'text', text: `line ${i} `.repeat(50) }), `i${i}`, 1000 + i)
    store.messages.addImportedMessage(id, output(todoWrite), 'todo', 2000)

    cache.handleSessionAlive({ sid: id, time: Date.now() })
    expect((await pack(cache)).messages).toBe(0)

    cache.expireInactive(Date.now() + 24 * 60 * 60 * 1000)
    expect((await pack(cache)).messages).toBe(20)
    expect(store.messages.endsInPack(id)).toBe(true)
    const restarted = newCache()
    restarted.reloadAll()
    expect(restarted.getSession(id)?.todos).toMatchObject(todos)

    // Merging an import that was never searched into the packed session.
    const target = cache.getOrCreateSession('target', { path: '/p', host: 'h' }, null, 'default').id
    for (let i = 0; i < 20; i++) store.messages.addImportedMessage(target, output({ type: 'text', text: `line ${i} `.repeat(50) }), `t${i}`, 1000 + i)
    expect((await pack(cache)).messages).toBe(19)
    const source = cache.getOrCreateSession('source', { path: '/p', host: 'h' }, null, 'default').id
    store.messages.addImportedMessage(source, output(todoWrite), 'other', 900)
    await cache.mergeSessions(source, target, 'default')
    expect(store.messages.endsInPack(target)).toBe(true)
    expect(store.sessions.getSession(target)?.todos).toMatchObject(todos)
    store.close()
})
