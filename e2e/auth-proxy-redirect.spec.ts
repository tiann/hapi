import { expect, test } from '@playwright/test'
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

// A sign-in gateway in front of the hub, as Envoy Gateway's OIDC filter does it: every request
// without a session is redirected to the identity provider and leaves two cookies for the callback,
// which is refused once it carries more than 100 headers.
const MAX_HEADERS = 100
const COOKIES_PER_LOGIN = 2
const WEB_PORT = Number(process.env.PLAYWRIGHT_WEB_PORT ?? 5179)

let gateway: Server
let provider: Server
let origin: string
let providerOrigin: string
let signedIn = true
let redirects: string[] = []
const streams = new Set<ServerResponse>()
const now = Date.now()
const session = {
    id: 'gateway-chat', namespace: 'fixture', seq: 1, createdAt: now, updatedAt: now,
    active: true, activeAt: now, thinking: false, thinkingAt: 0,
    hasConversationContent: true, contentRevision: 1,
    metadata: { name: 'Gateway fixture', path: '/fixture', host: 'fixture', flavor: 'claude' },
    metadataVersion: 1, agentState: null, agentStateVersion: 1,
    pendingRequests: [], pendingRequestKinds: [], pendingRequestsCount: 0, todoProgress: null,
}

function hub(req: IncomingMessage, res: ServerResponse, path: string) {
    const json = (body: unknown, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(body))
    }
    if (path === '/health') return json({ status: 'ok' })
    if (path === '/api/auth') {
        const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 14_400 })).toString('base64url')
        return json({ token: `fixture.${payload}.signature`, user: { id: 'fixture' } })
    }
    if (path === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        res.write(`data: ${JSON.stringify({ type: 'connection-changed', data: { subscriptionId: 'fixture', resume: 'ok' } })}\n\n`)
        streams.add(res)
        const timer = setInterval(() => res.write('data: {"type":"heartbeat"}\n\n'), 200)
        res.on('close', () => { clearInterval(timer); streams.delete(res) })
        return
    }
    if (path === '/api/sessions') return json({ sessions: [session] })
    if (path === '/api/features') return json({ githubPrAwareness: { enabled: false, source: 'default' } })
    if (path === '/api/machines') return json({ machines: [] })
    if (path === `/api/sessions/${session.id}`) return json({ session })
    if (path.endsWith('/messages')) {
        return json({ messages: [{ id: 'message', seq: 1, createdAt: now, invokedAt: now,
            content: { role: 'user', content: { type: 'text', text: 'Message behind the gateway' } } }], page: {
            direction: 'latest', limit: 20, epoch: 1, reset: false, hasMore: false,
            nextBeforeSeq: null, nextBeforeAt: null, nextAfterSeq: null, nextAfterAt: null,
            snapshotHeadSeq: 1, snapshotHeadAt: now, readThroughRevision: 1,
        } })
    }
    return json({ success: true, sessionIds: [], providers: [], models: [], entries: [], messages: [],
        settings: {}, peerSpawnDefaults: { agent: 'claude', models: {}, permissionModes: {}, yolo: false } })
}

test.beforeAll(async () => {
    provider = createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' })
        res.end(`<a href="${origin}/oauth2/callback">Sign in at the provider</a>`)
    })
    await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve))
    providerOrigin = `http://127.0.0.1:${(provider.address() as { port: number }).port}`

    gateway = createServer({ maxHeaderSize: 256 * 1024 }, (req, res) => {
        const path = new URL(req.url ?? '/', 'http://fixture').pathname
        if (path === '/oauth2/callback') {
            if (redirects.length * COOKIES_PER_LOGIN > MAX_HEADERS) { res.destroy(); return }
            signedIn = true
            res.writeHead(302, { Location: '/' }); res.end(); return
        }
        const isHub = path === '/health' || path.startsWith('/api/')
        // The app shell comes from the service worker's cache in production.
        const isShell = !isHub && !(path === '/' && req.url?.includes('hapi_reauth'))
        if (!signedIn && !isShell) {
            redirects.push(`${req.method} ${path}`)
            res.writeHead(302, { Location: `${providerOrigin}/authorize` }); res.end(); return
        }
        if (isHub) { hub(req, res, path); return }
        const upstream = request({ host: 'localhost', port: WEB_PORT, path: req.url, method: req.method,
            headers: { ...req.headers, host: `localhost:${WEB_PORT}` } }, response => {
            res.writeHead(response.statusCode ?? 502, response.headers)
            response.pipe(res)
        })
        upstream.on('error', () => res.destroy())
        req.pipe(upstream)
    })
    await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`
})

test.afterAll(async () => {
    for (const server of [gateway, provider]) {
        server.closeAllConnections()
        await new Promise<void>(resolve => server.close(() => resolve()))
    }
})

test.beforeEach(async ({ page }) => {
    signedIn = true
    redirects = []
    await page.addInitScript(server => {
        localStorage.setItem('hapi_access_token::' + server, 'fixture-credential')
    }, origin)
    await page.clock.install()
    await page.goto(`${origin}/sessions/${session.id}`)
    // The first load compiles the whole app.
    await expect(page.getByText('Message behind the gateway').last()).toBeVisible({ timeout: 20_000 })
})

for (const stream of ['open', 'lost']) {
    test(`an expired gateway sign-in stays recoverable with the stream ${stream}`, async ({ page }) => {
        await page.clock.runFor(60_000)
        signedIn = false
        if (stream === 'lost') for (const open of streams) open.end()

        // The cookies of one login are valid for ten minutes.
        for (let second = 0; second < 600; second += 5) await page.clock.runFor(5_000)
        // One probe a minute, sent twice, and what was under way before the redirect was noticed
        expect(redirects.length).toBeLessThan(35)
        await expect(page.getByText('Message behind the gateway').last()).toBeVisible()

        await page.getByRole('button', { name: `Open ${new URL(origin).host}` }).click()
        await page.getByRole('link', { name: 'Sign in at the provider' }).click()
        await expect(page.getByText('Gateway fixture').first()).toBeVisible()
    })
}

test('requests and the stream resume after signing in from another tab', async ({ page }) => {
    signedIn = false
    for (const open of streams) open.end()
    await page.clock.runFor(30_000)
    const banner = page.getByRole('button', { name: `Open ${new URL(origin).host}` })
    await expect(banner).toBeVisible()

    signedIn = true
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await expect(banner).toBeHidden()
    await expect.poll(() => streams.size).toBeGreaterThan(0)
})
