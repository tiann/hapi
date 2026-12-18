import assert from 'node:assert/strict'
import { Hono } from 'hono'
import { Store } from '../../store'
import type { WebAppEnv } from '../middleware/auth'
import { createUsageRoutes } from './usage'

const store = new Store(':memory:')
const app = new Hono<WebAppEnv>()
app.use('*', async (c, next) => {
    c.set('namespace', 'default')
    await next()
})
app.route('/api', createUsageRoutes(store))
const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 1,
    fetch: (request, server) => app.fetch(request, {
        disableRequestIdleTimeout: request => server.timeout(request, 0)
    })
})
try {
    const session = store.sessions.getOrCreateSession('slow-usage', { path: '/tmp' }, null, 'default')
    for (let index = 0; index < 640; index += 1) {
        store.messages.addMessage(session.id, { role: 'user', content: 'historical message' })
    }
    const readPage = store.messages.getMessagesPage.bind(store.messages)
    store.messages.getMessagesPage = (...args) => {
        Bun.sleepSync(550)
        return readPage(...args)
    }
    const started = performance.now()
    const response = await fetch(new URL('/api/usage/summary', server.url))
    assert.equal(response.status, 200)
    assert.ok((await response.json() as { totals?: unknown }).totals)
    assert.ok(performance.now() - started > 5_000)
    console.log("Cold usage HTTP scan survived the Bun idle timeout")
} finally {
    await server.stop(true)
    store.close()
}
