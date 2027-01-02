import { expect, test, type Page } from '@playwright/test'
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
let workerChecks = 0
let tokenLifetime = 14_400
let refreshFails = false
let providerStalls = false
// A page of the gateway itself, which the browser may read, instead of one at the provider
let ownSignInPageStatus: number | null = null
let terminalAttempts = 0
// The page's clock runs ahead of this process.
let clockOffset = 0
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
const otherSession = { ...session, id: 'other-chat', metadata: { ...session.metadata, name: 'Other fixture' } }

async function advance(page: Page, seconds: number) {
    for (let passed = 0; passed < seconds; passed += 5) {
        clockOffset += 5_000
        await page.clock.runFor(5_000)
    }
}

const banner = (page: Page) => page.getByRole('button', { name: `Open ${new URL(origin).host}` })

function hub(req: IncomingMessage, res: ServerResponse, path: string) {
    const json = (body: unknown, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(body))
    }
    if (path === '/health') return json({ status: 'ok' })
    if (path.startsWith('/socket.io/')) { terminalAttempts += 1; return json({ error: 'unavailable' }, 503) }
    if (path === '/api/auth') {
        if (refreshFails) return json({ error: 'unavailable' }, 503)
        const payload = Buffer.from(JSON.stringify({ exp: Math.floor((Date.now() + clockOffset) / 1000) + tokenLifetime })).toString('base64url')
        return json({ token: `fixture.${payload}.signature`, user: { id: 'fixture' } })
    }
    const token = req.headers.authorization ?? new URL(req.url ?? '/', 'http://fixture').searchParams.get('token')
    const payload = token?.split('.')[1]
    if (!payload || JSON.parse(Buffer.from(payload, 'base64url').toString()).exp * 1000 <= Date.now() + clockOffset) {
        return json({ error: token ? 'Invalid token' : 'Missing authorization token' }, 401)
    }
    if (path === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        // Like the hub: only a stream that names its last event has missed nothing.
        const resume = req.url?.includes('lastEventId=') ? 'ok' : 'gap'
        res.write(`id: fixture:1:ns\ndata: ${JSON.stringify({ type: 'connection-changed', data: { subscriptionId: 'fixture', resume } })}\n\n`)
        streams.add(res)
        const timer = setInterval(() => res.write('data: {"type":"heartbeat"}\n\n'), 200)
        res.on('close', () => { clearInterval(timer); streams.delete(res) })
        return
    }
    if (path === '/api/sessions') return json({ sessions: [session, otherSession] })
    if (path === '/api/features') return json({ githubPrAwareness: { enabled: false, source: 'default' } })
    if (path === '/api/machines') return json({ machines: [] })
    if (path === `/api/sessions/${session.id}`) return json({ session })
    if (path === `/api/sessions/${otherSession.id}`) return json({ session: otherSession })
    if (path.endsWith('/messages')) {
        return json({ messages: [{ id: 'message', seq: 1, createdAt: now, invokedAt: now,
            content: { role: 'user', content: { type: 'text', text: path.includes(otherSession.id) ? 'Message in the other chat' : 'Message behind the gateway' } } }], page: {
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
        if (providerStalls) return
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
        if (path === '/sign-in') {
            res.writeHead(ownSignInPageStatus ?? 404, { 'Content-Type': 'text/html' })
            res.end(`<a href="${origin}/oauth2/callback">Sign in at the gateway</a>`); return
        }
        const isHub = path === '/health' || path.startsWith('/api/') || path.startsWith('/socket.io/')
        const isWorkerScript = path.endsWith('sw.js')
        if (isWorkerScript) workerChecks += 1
        // The rest of the app shell comes from the service worker's cache in production.
        const isShell = !isHub && !isWorkerScript && !(path === '/' && req.url?.includes('hapi_reauth'))
        if (!signedIn && !isShell) {
            redirects.push(`${req.method} ${path}`)
            res.writeHead(302, { Location: ownSignInPageStatus ? '/sign-in' : `${providerOrigin}/authorize` }); res.end(); return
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
    providerStalls = false
    redirects = []
    workerChecks = 0
    tokenLifetime = 14_400
    refreshFails = false
    ownSignInPageStatus = null
    terminalAttempts = 0
    clockOffset = 0
    await page.context().addInitScript(server => {
        localStorage.setItem('hapi_access_token::' + server, 'fixture-credential')
    }, origin)
    await page.clock.install()
})

async function openChat(page: Page) {
    await page.goto(`${origin}/sessions/${session.id}`)
    // The first load compiles the whole app.
    await expect(page.getByText('Message behind the gateway').last()).toBeVisible({ timeout: 20_000 })
}

for (const scenario of ['with the stream open', 'with the stream lost', 'while the user keeps switching windows']) {
    test(`an expired gateway sign-in stays recoverable ${scenario}`, async ({ page }) => {
        await openChat(page)
        // The app asks for updates of its service worker, which the gateway redirects as well.
        await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined))
        await advance(page, 60)
        expect(workerChecks).toBeGreaterThan(0)
        signedIn = false
        if (scenario === 'with the stream lost') for (const open of streams) open.end()

        // The cookies of one login are valid for ten minutes.
        for (let passed = 0; passed < 600; passed += 10) {
            await advance(page, 10)
            if (scenario !== 'while the user keeps switching windows') continue
            await page.evaluate(() => {
                document.dispatchEvent(new Event('visibilitychange'))
                window.dispatchEvent(new Event('focus'))
            })
        }
        // One probe every 30 seconds, and what was under way before the redirect was noticed
        expect(redirects.length).toBeLessThan(35)
        await expect(page.getByText('Message behind the gateway').last()).toBeVisible()

        await banner(page).click()
        await page.getByRole('link', { name: 'Sign in at the provider' }).click()
        await expect(page.getByText('Gateway fixture').first()).toBeVisible()
    })
}

test('a chat notices it when the provider does not answer', async ({ page }) => {
    await openChat(page)
    providerStalls = true
    signedIn = false
    await advance(page, 60)
    await expect(banner(page)).toBeVisible()

    redirects = []
    for (let passed = 0; passed < 300; passed += 10) {
        await advance(page, 10)
        await page.evaluate(() => {
            document.dispatchEvent(new Event('visibilitychange'))
            window.dispatchEvent(new Event('focus'))
        })
    }
    expect(redirects.length).toBeLessThanOrEqual(12)
})

test('a chat opened while requests are redirected opens no stream and loads afterwards', async ({ page }) => {
    await openChat(page)
    signedIn = false
    await advance(page, 60)
    await expect(banner(page)).toBeVisible()

    redirects = []
    for (const name of ['Other fixture', 'Gateway fixture', 'Other fixture']) {
        await page.getByText(name).first().click()
        await page.waitForURL(`**/sessions/${name === 'Other fixture' ? otherSession.id : session.id}`)
    }
    await advance(page, 10)
    expect(redirects.filter(request => request.endsWith('/api/events'))).toEqual([])

    signedIn = true
    await advance(page, 35)
    await expect(banner(page)).toBeHidden()
    await expect(page.getByText('Message in the other chat').last()).toBeVisible()

    // Reopening the same chat resumes its stream without a gap.
    signedIn = false
    await advance(page, 60)
    await page.getByText('Gateway fixture').first().click()
    await page.waitForURL(`**/sessions/${session.id}`)
    await page.getByText('Other fixture').first().click()
    await expect(page.getByText('Request was redirected')).toBeVisible()
    signedIn = true
    await advance(page, 35)
    await expect(page.getByText('Request was redirected')).toBeHidden()
})

test('the chat resumes after signing in from another tab once its expired token is renewed', async ({ page }) => {
    tokenLifetime = 300
    await openChat(page)
    signedIn = false
    for (const open of streams) open.end()
    await advance(page, 600)
    await expect(banner(page)).toBeVisible()

    signedIn = true
    refreshFails = true
    await advance(page, 35)
    await expect(banner(page)).toBeVisible()
    expect(streams.size).toBe(0)

    refreshFails = false
    await advance(page, 35)
    await expect(banner(page)).toBeHidden()
    await expect.poll(() => streams.size).toBeGreaterThan(0)
    await expect(page).toHaveURL(`${origin}/sessions/${session.id}`)
    await expect(page.getByText('Message behind the gateway').last()).toBeVisible()
})

for (const stalls of [false, true]) {
    test(`a page without requests of its own notices the redirects and their end ${stalls ? 'when the provider does not answer' : 'by itself'}`, async ({ page }) => {
        await openChat(page)
        await page.goto(`${origin}/settings/chat`)
        await expect(page.getByRole('heading').first()).toBeVisible()
        providerStalls = stalls
        signedIn = false
        for (const open of streams) open.end()
        await advance(page, 60)
        await expect(banner(page)).toBeVisible()

        redirects = []
        await advance(page, 300)
        expect(redirects.length).toBeLessThanOrEqual(12)

        signedIn = true
        await advance(page, 35)
        await expect(banner(page)).toBeHidden({ timeout: 20_000 })
    })
}

for (const status of [200, 401]) {
    test(`a readable sign-in page that answers ${status} pauses requests and does not resume them`, async ({ page }) => {
        await openChat(page)
        ownSignInPageStatus = status
        signedIn = false
        await advance(page, 60)
        await expect(banner(page)).toBeVisible()

        redirects = []
        await advance(page, 120)
        await expect(banner(page)).toBeVisible()
        expect(new Set(redirects)).toEqual(new Set(['GET /api/features']))
        expect(redirects.length).toBeLessThanOrEqual(4)
    })
}

test('a terminal stops reconnecting while requests are redirected', async ({ page }) => {
    await openChat(page)
    await page.goto(`${origin}/sessions/${session.id}/terminal`)
    await expect.poll(async () => { await advance(page, 5); return terminalAttempts }).toBeGreaterThan(1)
    signedIn = false
    await advance(page, 60)
    await expect(banner(page)).toBeVisible()

    redirects = []
    await advance(page, 120)
    expect(redirects.filter(request => request.includes('/socket.io/'))).toEqual([])

    terminalAttempts = 0
    signedIn = true
    await advance(page, 35)
    await expect.poll(() => terminalAttempts).toBeGreaterThan(0)
})

async function openHiddenTerminal(page: Page) {
    await openChat(page)
    await page.goto(`${origin}/sessions/${session.id}/terminal`)
    await expect.poll(async () => { await advance(page, 5); return terminalAttempts }).toBeGreaterThan(1)
    await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
    })
}

test('a terminal in a hidden tab notices by itself that it is redirected', async ({ page }) => {
    await openHiddenTerminal(page)
    signedIn = false
    await advance(page, 300)
    expect(redirects.length).toBeLessThan(10)
})

test('a terminal in a hidden tab also notices it when the provider does not answer', async ({ page }) => {
    test.setTimeout(60_000)
    await openHiddenTerminal(page)
    providerStalls = true
    signedIn = false
    // The socket gives up after 20 seconds, and the check that follows after 15 seconds of real time.
    await advance(page, 30)
    await expect(banner(page)).toBeVisible({ timeout: 25_000 })

    redirects = []
    await advance(page, 300)
    expect(redirects).toEqual([])
})

test('two windows share the probes and both resume', async ({ page }) => {
    await openChat(page)
    // Not more than two: each holds two streams, and a browser opens six HTTP/1.1 connections to a host.
    const pages = [page, await page.context().newPage()]
    await openChat(pages[1]!)
    signedIn = false
    await advance(page, 60)
    for (const each of pages) await expect(banner(each)).toBeVisible()

    // All pages of a context share one clock.
    redirects = []
    await advance(page, 300)
    expect(redirects.length).toBeLessThanOrEqual(12)

    signedIn = true
    await advance(page, 65)
    for (const each of pages) await expect(banner(each)).toBeHidden()
})
