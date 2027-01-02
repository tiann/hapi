import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@hapi/protocol'
import type { Database } from 'bun:sqlite'
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import type { StorageCleanupStatus, StorageUsageResponse } from '@hapi/protocol/apiTypes'
import { RpcRegistry } from '../../socket/rpcRegistry'
import { Store } from '../../store'
import { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createStorageRoutes } from './storage'

const directories: string[] = []

afterEach(async () => {
    await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

const memoryStore = new Store(':memory:')

function createApp(dbPath: string, namespace = 'default', store = memoryStore, engine: SyncEngine | null = null) {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', namespace)
        await next()
    })
    app.route('/api', createStorageRoutes(dbPath, store, () => engine))
    return app
}

describe('GET /api/storage/sqlite', () => {
    it('returns the database and existing sidecar sizes', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'hapi-storage-'))
        directories.push(directory)
        const dbPath = join(directory, 'hapi.db')
        await Promise.all([
            writeFile(dbPath, Buffer.alloc(10)),
            writeFile(`${dbPath}-wal`, Buffer.alloc(20)),
        ])
        const app = createApp(dbPath)

        const response = await app.request('/api/storage/sqlite')

        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(await response.json()).toEqual({
            path: dbPath,
            databaseBytes: 10,
            walBytes: 20,
            shmBytes: 0,
            totalBytes: 30,
        })
    })

    it('rejects non-default namespaces', async () => {
        const response = await createApp('/unused/hapi.db', 'tenant').request('/api/storage/sqlite')

        expect(response.status).toBe(403)
        expect(await response.json()).toEqual({ error: 'Storage usage is only available to the hub owner' })
    })
})

describe('storage usage and clean-up', () => {
    const DAY = 24 * 60 * 60 * 1000

    async function setUp() {
        const directory = await mkdtemp(join(tmpdir(), 'hapi-storage-'))
        directories.push(directory)
        const dbPath = join(directory, 'hapi.db')
        const store = new Store(dbPath)
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const app = createApp(dbPath, 'default', store, engine)

        const db = (store as unknown as { db: Database }).db

        const addSession = (name: string, daysAgo: number, options: { flavor?: string; archived?: boolean } = {}): string => {
            const { flavor = 'codex', archived = true } = options
            const { id } = engine.getOrCreateSession(name, {
                path: '/tmp/project', host: 'localhost', name, flavor,
                ...(archived ? { lifecycleState: 'archived' } : {})
            }, null, 'default')
            store.messages.addMessage(id, { role: 'user', content: { type: 'text', text: name } })
            // Sessions can only be created now, so move them into the past.
            const usedAt = Date.now() - daysAgo * DAY
            db.prepare('UPDATE sessions SET updated_at = ?, last_user_message_at = ? WHERE id = ?').run(usedAt, usedAt, id)
            db.prepare('UPDATE messages SET created_at = ?, invoked_at = ?, received_at = ? WHERE session_id = ?').run(usedAt, usedAt, usedAt, id)
            engine.getSession(id)!.updatedAt = usedAt
            engine.getSession(id)!.lastUserMessageAt = usedAt
            engine.getSession(id)!.activeAt = usedAt
            return id
        }
        const poll = async (done: (usage: StorageUsageResponse) => boolean): Promise<StorageUsageResponse> => {
            for (;;) {
                const usage = await (await app.request('/api/storage/usage')).json() as StorageUsageResponse
                if (done(usage)) return usage
            }
        }
        const cleanUp = (body: unknown) => app.request('/api/storage/cleanup', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
        })
        return { store, db, engine, addSession, poll, cleanUp, [Symbol.dispose]: () => { engine.stop(); store.close() } }
    }

    it('lists the message bytes, last use and agent of every session', async () => {
        using hub = await setUp()
        const big = hub.addSession('big', 100)
        // More than one page of the size query; addMessage() is slow in bulk.
        hub.db.prepare(`
            WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM n WHERE i < 2501)
            INSERT INTO messages (id, session_id, content, created_at, seq)
            SELECT 'big-' || i, ?, '"一二三四五六七八九十"', 0, i FROM n
        `).run(big)
        hub.addSession('kept', 100, { archived: false })
        hub.addSession('recent', 1, { flavor: 'claude' })

        const first = await hub.poll(() => true)
        expect(first).toMatchObject({ scan: 'running', sessions: null, cleanup: null })
        expect(first.totalBytes).toBeGreaterThan(0)

        const { sessions } = await hub.poll((response) => response.scan === 'done')
        const byTitle = new Map(sessions!.map((session) => [session.title, session]))
        expect(byTitle.size).toBe(3)
        expect(byTitle.get('big')).toMatchObject({ id: big, agent: 'codex', deletable: true })
        expect(byTitle.get('big')!.bytes).toBeGreaterThan(2_500 * 30)
        expect(byTitle.get('kept')).toMatchObject({ deletable: false })
        expect(byTitle.get('recent')).toMatchObject({ agent: 'claude', deletable: true })
    })

    it('protects queued schedules in the preview and rechecks before deleting', async () => {
        using hub = await setUp()
        const old = Date.now() - 100 * DAY
        const overdue = hub.addSession('overdue', 100)
        const future = hub.addSession('future', 100)
        const unresolved = hub.addSession('unresolved cancellation', 100)
        const changed = hub.addSession('changed after preview', 100)
        const delivered = hub.addSession('delivered', 100)
        const schedule = (id: string, at: number) => {
            hub.db.prepare(`
                UPDATE messages SET local_id = 'prompt', scheduled_at = ?, invoked_at = NULL
                WHERE session_id = ?
            `).run(at, id)
        }
        schedule(overdue, old + DAY)
        schedule(future, Date.now() + DAY)
        schedule(unresolved, old + DAY)
        hub.db.prepare("UPDATE messages SET delivery_state = 'indeterminate' WHERE session_id = ?").run(unresolved)
        schedule(delivered, old + DAY)
        hub.db.prepare('UPDATE messages SET invoked_at = ? WHERE session_id = ?').run(old + DAY, delivered)

        // OpenCode's worker exit keeps an undelivered immediate prompt for Retry.
        const retry = hub.addSession('undelivered immediate prompt', 100)
        hub.db.prepare(`
            UPDATE messages SET local_id = 'prompt', invoked_at = NULL, delivery_state = 'indeterminate'
            WHERE session_id = ?
        `).run(retry)
        // An agent event can have a localId that nothing ever acknowledges.
        const agentEvent = hub.addSession('agent event', 100)
        hub.db.prepare("UPDATE messages SET local_id = 'event', invoked_at = NULL, content = ? WHERE session_id = ?")
            .run('{"role":"agent","content":{"type":"event"}}', agentEvent)

        const { sessions } = await hub.poll((usage) => usage.scan === 'done')
        const eligible = sessions!.filter(s => s.deletable).map(s => s.id)
        expect(new Set(eligible)).toEqual(new Set([changed, delivered, agentEvent]))

        schedule(changed, old + DAY)
        await hub.cleanUp({ sessionIds: [overdue, future, unresolved, retry, ...eligible], olderThanDays: 90 })
        const { cleanup } = await hub.poll((usage) => !usage.cleanup!.running && usage.scan === 'done')
        expect(cleanup).toMatchObject({ deleted: 2, failed: [] })
        expect(hub.store.sessions.getSession(delivered)).toBeNull()
        for (const id of [overdue, future, unresolved, retry, changed]) expect(hub.store.sessions.getSession(id)).not.toBeNull()
    })

    it('keeps a session when a merge moves recent receipts behind the scan cursor', async () => {
        using hub = await setUp()
        const target = hub.addSession('target', 100)
        const incoming = hub.addSession('late', 110)
        hub.db.prepare('UPDATE messages SET received_at = ? WHERE session_id = ?').run(Date.now(), incoming)
        const messages = hub.store.messages
        const read = messages.getReceivedAtPage.bind(messages)
        messages.getReceivedAtPage = (...args) => {
            const page = read(...args)
            if (page) {
                messages.getReceivedAtPage = read
                messages.mergeSessionMessages(incoming, target)
            }
            return page
        }

        await hub.cleanUp({ sessionIds: [target], olderThanDays: 90 })
        const { cleanup } = await hub.poll((usage) => !usage.cleanup!.running && usage.scan === 'done')
        expect(cleanup).toMatchObject({ deleted: 0, failed: [] })
        expect(messages.getAllMessages(target)).toHaveLength(2)
    })

    it('keeps old sessions with newly merged tool output even when the session cache is stale', async () => {
        using hub = await setUp()
        const id = hub.addSession('late tool output', 100)
        const tick = (status: string) => hub.store.messages.upsertToolCallMessage(id, {
            role: 'agent',
            content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'tool-call', callId: 'c', name: 'Read', status } }
        }, 'c')
        tick('in_progress')
        const old = Date.now() - 100 * DAY
        hub.db.prepare('UPDATE messages SET created_at = ?, invoked_at = ?, received_at = ? WHERE session_id = ?').run(old, old, old, id)
        hub.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(old, id)
        expect(tick('completed').updated).toBe(true)

        await hub.cleanUp({ sessionIds: [id], olderThanDays: 90 })
        const { cleanup } = await hub.poll((usage) => !usage.cleanup!.running && usage.scan === 'done')
        expect(cleanup).toMatchObject({ deleted: 0, failed: [] })
        expect(hub.store.sessions.getSession(id)).not.toBeNull()
    })

    it('deletes only old, archived, idle sessions and reports the ones that fail', async () => {
        using hub = await setUp()
        const old = hub.addSession('old', 100)
        const stuck = hub.addSession('stuck', 100)
        const kept = [
            hub.addSession('month', 40),
            hub.addSession('not confirmed', 100),
            hub.addSession('unarchived', 100, { archived: false }),
            hub.addSession('pinned', 100),
            hub.addSession('active', 100),
            hub.addSession('job', 100),
            hub.addSession('ran today', 100),
            hub.addSession('agent wrote today', 100),
            hub.addSession('old output arrived today', 100)
        ]
        hub.engine.getSession(kept[6])!.activeAt = Date.now()
        hub.engine.getSession(kept[3])!.globalPinned = true
        hub.engine.getSession(kept[4])!.active = true
        hub.store.sessionJobs.upsert(kept[5], 'import', { label: 'Import', status: 'running' })
        hub.store.messages.addMessage(kept[7], { role: 'agent', content: 'still working' })
        hub.db.prepare('UPDATE messages SET received_at = ? WHERE session_id = ?').run(Date.now(), kept[8])
        const tenant = hub.engine.getOrCreateSession('tenant', {
            path: '/tmp/project', host: 'localhost', lifecycleState: 'archived'
        }, null, 'tenant')
        Object.assign(hub.engine.getSession(tenant.id)!, { updatedAt: 0, activeAt: 0 })
        const deleteSession = hub.engine.deleteSession.bind(hub.engine)
        hub.engine.deleteSession = async (id) => {
            if (id === stuck) throw new Error('Fork is pending')
            await deleteSession(id)
        }

        const request = {
            sessionIds: [old, stuck, tenant.id, ...kept.filter((id) => id !== kept[1])],
            olderThanDays: 90
        }
        expect((await hub.cleanUp({ ...request, sessionIds: [] })).status).toBe(400)
        const response = await hub.cleanUp(request)
        expect(response.status).toBe(202)
        expect(await response.json() as StorageCleanupStatus).toMatchObject({ running: true })
        expect((await hub.cleanUp(request)).status).toBe(409)

        const { cleanup } = await hub.poll((usage) => !usage.cleanup!.running && usage.scan === 'done')
        expect(cleanup).toEqual({
            running: false, total: 10, deleted: 1, failed: [{ id: stuck, title: 'stuck', error: 'Fork is pending' }]
        })
        expect(hub.store.sessions.getSession(old)).toBeNull()
        for (const id of [stuck, tenant.id, ...kept]) expect(hub.store.sessions.getSession(id)).not.toBeNull()
    })
})
