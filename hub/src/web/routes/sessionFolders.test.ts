import { expect, it } from 'bun:test'
import { Hono } from 'hono'
import { Store } from '../../store'
import type { EventPublisher } from '../../sync/eventPublisher'
import { SessionCache } from '../../sync/sessionCache'
import type { WebAppEnv } from '../middleware/auth'
import { createSessionFoldersRoutes } from './sessionFolders'

function createApp(store: Store, namespace: string): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', namespace)
        await next()
    })
    app.route('/api', createSessionFoldersRoutes(store))
    return app
}

it('stores the folder tree per namespace and rejects invalid trees', async () => {
    const store = new Store(':memory:')
    const doc = {
        folders: [{ id: 'a', name: 'Work', parentId: null }, { id: 'b', name: 'Client', parentId: 'a' }],
        assignments: { 'session-1': 'b' }
    }
    const put = (app: Hono<WebAppEnv>, body: unknown) => app.request('/api/session-folders', { method: 'PUT', body: JSON.stringify(body) })

    expect((await put(createApp(store, 'alice'), doc)).status).toBe(200)
    expect(await (await createApp(store, 'alice').request('/api/session-folders')).json()).toEqual(doc)
    expect(await (await createApp(store, 'bob').request('/api/session-folders')).json()).toEqual({ folders: [], assignments: {} })
    expect((await put(createApp(store, 'alice'), { folders: [{ id: 'x', name: ' ', parentId: null }], assignments: {} })).status).toBe(400)
    store.close()
})

it('keeps a chat filed when a resume merges it into a new session id', async () => {
    const store = new Store(':memory:')
    const cache = new SessionCache(store, { emit: () => {} } as unknown as EventPublisher)
    const make = (tag: string) => cache.getOrCreateSession(tag, { path: '/tmp/p', host: 'h', flavor: 'codex' }, null, 'default').id
    const [old, resumed, other] = [make('a'), make('b'), make('c')]
    const folders = [{ id: 'f1', name: 'One', parentId: null }, { id: 'f2', name: 'Two', parentId: null }]
    store.setSessionFolders('default', JSON.stringify({ folders, assignments: { [old]: 'f1', [other]: 'f2' } }))

    await cache.mergeSessions(old, resumed, 'default')
    expect(JSON.parse(store.getSessionFolders('default')!).assignments).toEqual({ [resumed]: 'f1', [other]: 'f2' })
    // An already-filed destination keeps its own folder.
    await cache.mergeSessions(other, resumed, 'default')
    expect(JSON.parse(store.getSessionFolders('default')!).assignments).toEqual({ [resumed]: 'f1' })
    store.close()
})
