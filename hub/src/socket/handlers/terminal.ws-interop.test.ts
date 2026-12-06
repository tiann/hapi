import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SignJWT } from 'jose'
import { createConfiguration, resetConfigurationForTests } from '../../configuration'
import { Store } from '../../store'
import { createSocketServer } from '../server'
import { clearAgentTerminalBuffer } from '../agentTerminalBuffer'
import { clearUserTerminalBuffer } from '../userTerminalBuffer'

/**
 * Raw WebSocket wrapper matching the exact Engine.IO v4 + Socket.IO v4 text
 * framing implemented by iOS `TerminalSocketCodec` (direct WebSocket upgrade
 * without HTTP long-polling).
 */
class RawSocketIOClient {
    readonly ws: WebSocket
    private readonly queue: string[] = []
    private readonly waiters: Array<{
        predicate: (frame: string) => boolean
        resolve: (frame: string) => void
        reject: (err: Error) => void
        timer: ReturnType<typeof setTimeout>
    }> = []

    constructor(url: string) {
        this.ws = new WebSocket(url)
        this.ws.addEventListener('message', (event) => {
            const text = typeof event.data === 'string' ? event.data : String(event.data)
            // Automatically answer Engine.IO ping ('2') with pong ('3') just like TerminalSocketClient.
            if (text === '2') {
                this.ws.send('3')
                return
            }
            const idx = this.waiters.findIndex((w) => w.predicate(text))
            if (idx >= 0) {
                const [waiter] = this.waiters.splice(idx, 1)
                clearTimeout(waiter.timer)
                waiter.resolve(text)
            } else {
                this.queue.push(text)
            }
        })
    }

    async waitForOpen(): Promise<void> {
        if (this.ws.readyState === WebSocket.OPEN) return
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('WebSocket open timeout')), 5_000)
            this.ws.addEventListener('open', () => {
                clearTimeout(timer)
                resolve()
            }, { once: true })
            this.ws.addEventListener('error', () => {
                clearTimeout(timer)
                reject(new Error('WebSocket open error'))
            }, { once: true })
        })
    }

    waitForFrame(predicate: (frame: string) => boolean, timeoutMs = 5_000): Promise<string> {
        const queuedIdx = this.queue.findIndex(predicate)
        if (queuedIdx >= 0) {
            const [frame] = this.queue.splice(queuedIdx, 1)
            return Promise.resolve(frame)
        }
        return new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => {
                const idx = this.waiters.findIndex((w) => w.resolve === resolve)
                if (idx >= 0) this.waiters.splice(idx, 1)
                reject(new Error(`Timed out waiting for matching frame (queued: ${JSON.stringify(this.queue)})`))
            }, timeoutMs)
            this.waiters.push({ predicate, resolve, reject, timer })
        })
    }

    send(frame: string): void {
        this.ws.send(frame)
    }

    close(): void {
        try {
            this.ws.close()
        } catch {
            // ignore
        }
    }
}

function parseEventFrame(frame: string, namespace: string): { event: string; payload: Record<string, unknown> } | null {
    const prefix = `42${namespace},`
    if (!frame.startsWith(prefix)) return null
    const parsed = JSON.parse(frame.slice(prefix.length)) as [string, Record<string, unknown>]
    return { event: parsed[0], payload: parsed[1] }
}

describe('Socket.IO /terminal direct-WebSocket interop (native iOS framing)', () => {
    const jwtSecret = new TextEncoder().encode('test-jwt-secret-for-ws-interop-32b!')
    let homeDir = ''
    let previousHapiHome: string | undefined
    let store: Store
    let server: ReturnType<typeof Bun.serve>
    let baseWsUrl = ''
    let sessionId = ''
    let validJwt = ''

    beforeAll(async () => {
        previousHapiHome = process.env.HAPI_HOME
        homeDir = mkdtempSync(join(tmpdir(), 'hapi-terminal-ws-interop-'))
        process.env.HAPI_HOME = homeDir
        resetConfigurationForTests()
        const config = await createConfiguration()
        config._setCliApiToken('cli-interop-token', 'env', false)

        store = new Store(':memory:')
        const created = store.sessions.getOrCreateSession(
            'interop-tag',
            { path: '/tmp/interop', host: 'dev-host', startingMode: 'pty' },
            null,
            'default'
        )
        sessionId = created.id

        const { engine } = createSocketServer({
            store,
            jwtSecret,
            corsOrigins: ['*'],
            getSession: (id) => (id === sessionId ? { active: true, namespace: 'default' } : null)
        })
        const handler = engine.handler()
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        server = (Bun.serve as any)({
            hostname: '127.0.0.1',
            port: 0,
            fetch(req: Request, srv: unknown) {
                return handler.fetch(req, srv as never)
            },
            websocket: handler.websocket
        })
        baseWsUrl = `ws://127.0.0.1:${server.port}/socket.io/?EIO=4&transport=websocket`

        validJwt = await new SignJWT({ uid: 1, ns: 'default' })
            .setProtectedHeader({ alg: 'HS256' })
            .setIssuedAt()
            .setExpirationTime('1h')
            .sign(jwtSecret)
    })

    afterAll(() => {
        clearUserTerminalBuffer(sessionId, 'term-interop-1')
        clearAgentTerminalBuffer(sessionId)
        server?.stop(true)
        store?.close()
        if (previousHapiHome === undefined) delete process.env.HAPI_HOME
        else process.env.HAPI_HOME = previousHapiHome
        if (homeDir) {
            resetConfigurationForTests(homeDir)
            rmSync(homeDir, { recursive: true, force: true })
        }
    })

    it('rejects an invalid JWT on /terminal with Socket.IO connect_error (44/terminal,...)', async () => {
        const client = new RawSocketIOClient(baseWsUrl)
        try {
            await client.waitForOpen()
            const openFrame = await client.waitForFrame((f) => f.startsWith('0{'))
            const openJson = JSON.parse(openFrame.slice(1)) as { sid: string; pingInterval: number; pingTimeout: number }
            expect(typeof openJson.sid).toBe('string')
            expect(openJson.pingInterval).toBeGreaterThan(0)
            expect(openJson.pingTimeout).toBeGreaterThan(0)

            client.send('40/terminal,{"token":"not-a-valid-jwt"}')
            const errFrame = await client.waitForFrame((f) => f.startsWith('44/terminal,'))
            const errJson = JSON.parse(errFrame.slice('44/terminal,'.length)) as { message: string }
            expect(errJson.message).toBe('Invalid token')
        } finally {
            client.close()
        }
    })

    it('bridges shell create/ready/output/write/resize, retained-id replay, and agent PTY streams over direct WS frames', async () => {
        const cli = new RawSocketIOClient(baseWsUrl)
        const term1 = new RawSocketIOClient(baseWsUrl)
        let term2: RawSocketIOClient | null = null

        try {
            // 1. Connect mock CLI to /cli for this session
            await cli.waitForOpen()
            await cli.waitForFrame((f) => f.startsWith('0{'))
            cli.send(`40/cli,${JSON.stringify({ token: 'cli-interop-token', sessionId })}`)
            await cli.waitForFrame((f) => f.startsWith('40/cli,'))

            // 2. Connect native-style client to /terminal with valid JWT
            await term1.waitForOpen()
            await term1.waitForFrame((f) => f.startsWith('0{'))
            term1.send(`40/terminal,${JSON.stringify({ token: validJwt })}`)
            const connectFrame = await term1.waitForFrame((f) => f.startsWith('40/terminal,'))
            expect(connectFrame.startsWith('40/terminal,{')).toBe(true)

            // 3. Interactive Shell flow: terminal:create -> CLI terminal:open -> ready/output -> write/resize
            const terminalId = 'term-interop-1'
            term1.send(`42/terminal,${JSON.stringify(['terminal:create', { sessionId, terminalId, cols: 80, rows: 24 }])}`)

            const openOnCli = await cli.waitForFrame((f) => parseEventFrame(f, '/cli')?.event === 'terminal:open')
            expect(parseEventFrame(openOnCli, '/cli')?.payload).toEqual({ sessionId, terminalId, cols: 80, rows: 24 })

            cli.send(`42/cli,${JSON.stringify(['terminal:ready', { sessionId, terminalId }])}`)
            const readyFrame = await term1.waitForFrame((f) => parseEventFrame(f, '/terminal')?.event === 'terminal:ready')
            expect(parseEventFrame(readyFrame, '/terminal')?.payload).toMatchObject({ terminalId })

            cli.send(`42/cli,${JSON.stringify(['terminal:output', { sessionId, terminalId, data: 'hello \x1b[32mcoretext\x1b[0m\r\n' }])}`)
            const outFrame = await term1.waitForFrame((f) => parseEventFrame(f, '/terminal')?.event === 'terminal:output')
            expect(parseEventFrame(outFrame, '/terminal')?.payload).toMatchObject({
                terminalId,
                data: 'hello \x1b[32mcoretext\x1b[0m\r\n'
            })

            term1.send(`42/terminal,${JSON.stringify(['terminal:write', { terminalId, data: 'ls -la\r' }])}`)
            const writeOnCli = await cli.waitForFrame((f) => parseEventFrame(f, '/cli')?.event === 'terminal:write')
            expect(parseEventFrame(writeOnCli, '/cli')?.payload).toEqual({ sessionId, terminalId, data: 'ls -la\r' })

            term1.send(`42/terminal,${JSON.stringify(['terminal:resize', { terminalId, cols: 100, rows: 32 }])}`)
            const resizeOnCli = await cli.waitForFrame((f) => parseEventFrame(f, '/cli')?.event === 'terminal:resize')
            expect(parseEventFrame(resizeOnCli, '/cli')?.payload).toEqual({ sessionId, terminalId, cols: 100, rows: 32 })

            // 4. Agent PTY flow: subscribe -> CLI refresh -> output -> input -> resize -> unsubscribe
            term1.send(`42/terminal,${JSON.stringify(['agent-terminal:subscribe', { sessionId }])}`)
            const refreshOnCli = await cli.waitForFrame((f) => parseEventFrame(f, '/cli')?.event === 'agent-terminal:refresh')
            expect(parseEventFrame(refreshOnCli, '/cli')?.payload).toMatchObject({
                sessionId,
                targetSocketId: expect.any(String)
            })

            cli.send(`42/cli,${JSON.stringify(['agent-terminal:output', { sessionId, terminalId: 'agent', data: '\x1b[?1049h\x1b[HAgent TUI' }])}`)
            const agentOut = await term1.waitForFrame((f) => parseEventFrame(f, '/terminal')?.event === 'agent-terminal:output')
            expect(parseEventFrame(agentOut, '/terminal')?.payload).toEqual({
                sessionId,
                terminalId: 'agent',
                data: '\x1b[?1049h\x1b[HAgent TUI'
            })

            term1.send(`42/terminal,${JSON.stringify(['agent-terminal:input', { sessionId, data: '\x1b[A' }])}`)
            const agentInOnCli = await cli.waitForFrame((f) => parseEventFrame(f, '/cli')?.event === 'agent-terminal:input')
            expect(parseEventFrame(agentInOnCli, '/cli')?.payload).toEqual({ sessionId, data: '\x1b[A' })

            term1.send(`42/terminal,${JSON.stringify(['agent-terminal:resize', { sessionId, cols: 110, rows: 36 }])}`)
            const agentResizeOnCli = await cli.waitForFrame((f) => parseEventFrame(f, '/cli')?.event === 'agent-terminal:resize')
            expect(parseEventFrame(agentResizeOnCli, '/cli')?.payload).toEqual({ sessionId, cols: 110, rows: 36 })

            term1.send(`42/terminal,${JSON.stringify(['agent-terminal:unsubscribe', { sessionId }])}`)
            const idleOnCli = await cli.waitForFrame((f) => parseEventFrame(f, '/cli')?.event === 'agent-terminal:idle')
            expect(parseEventFrame(idleOnCli, '/cli')?.payload).toEqual({ sessionId })

            // 5. Disconnect first terminal client cleanly and reattach with same terminalId -> scrollback replay
            term1.send('41/terminal,')
            term1.close()

            term2 = new RawSocketIOClient(baseWsUrl)
            await term2.waitForOpen()
            await term2.waitForFrame((f) => f.startsWith('0{'))
            term2.send(`40/terminal,${JSON.stringify({ token: validJwt })}`)
            await term2.waitForFrame((f) => f.startsWith('40/terminal,'))

            term2.send(`42/terminal,${JSON.stringify(['terminal:create', { sessionId, terminalId, cols: 100, rows: 32 }])}`)
            const replayed = await term2.waitForFrame((f) => parseEventFrame(f, '/terminal')?.event === 'terminal:output')
            expect(parseEventFrame(replayed, '/terminal')?.payload).toEqual({
                terminalId,
                data: 'hello \x1b[32mcoretext\x1b[0m\r\n'
            })
        } finally {
            term1.close()
            term2?.close()
            cli.close()
        }
    })
})
