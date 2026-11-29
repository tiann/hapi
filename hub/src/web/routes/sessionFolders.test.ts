import { expect, it } from 'bun:test'
import { Hono } from 'hono'
import { Store } from '../../store'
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
