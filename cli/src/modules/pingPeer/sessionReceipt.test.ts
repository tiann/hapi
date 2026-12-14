import { Agent, createServer, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import axios from 'axios'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isReceiptRejection, registerSessionReceipt, SessionReceiptError } from './sessionReceipt'

type MockResponse = { status: number; data: unknown }

function createHttpMock(handler: (url: string, body?: unknown) => MockResponse) {
    return {
        post: vi.fn(async (url: string, body?: unknown) => handler(url, body)),
        get: vi.fn(async (url: string) => {
            throw new Error(`unexpected GET ${url}`)
        })
    }
}

const base = { apiUrl: 'http://hub.test', accessToken: 'tok' }
const options = { ...base, parentSessionId: 'home-1', taskLocalId: 'ping-peer-abc' }

describe('registerSessionReceipt', () => {
    afterEach(() => {
        vi.unstubAllEnvs()
    })

    it('refuses while peer tools are disabled, before any request (same gate as pingPeer / spawnPeer)', async () => {
        vi.stubEnv('HAPI_DISABLE_PEER_TOOLS', '1')
        const http = createHttpMock(() => ({ status: 200, data: { token: 'jwt' } }))
        await expect(registerSessionReceipt('child-1', { ...options, http: http as never }))
            .rejects.toMatchObject({ code: 'disabled' })
        expect(http.post).not.toHaveBeenCalled()
    })

    it('skips the receipt POST when stopped during authentication', async () => {
        const controller = new AbortController()
        const http = createHttpMock(() => {
            controller.abort()
            return { status: 200, data: { token: 'jwt' } }
        })
        const result = registerSessionReceipt('child-1', { ...options, http: http as never, signal: controller.signal })
        await expect(result).rejects.toBe(controller.signal.reason)
        expect(http.post.mock.calls.map(([url]) => url)).toEqual(['http://hub.test/api/auth'])
    })

    it('cancels a receipt waiting for a connection before it reaches the hub', async () => {
        const controller = new AbortController()
        const agent = new Agent({ maxSockets: 1, keepAlive: true })
        const paths: string[] = []
        let held!: ServerResponse
        const server = createServer((request, response) => {
            paths.push(request.url!)
            if (request.url === '/hold') held = response
            else response.end('{}')
        })
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        try {
            const address = server.address()
            if (!address || typeof address === 'string') throw new Error('Missing test server port')
            const apiUrl = `http://127.0.0.1:${address.port}`
            const http = axios.create({ httpAgent: agent, proxy: false })
            http.interceptors.request.use((config) => {
                if (config.url?.endsWith('/api/auth')) {
                    config.adapter = async () => ({ config, status: 200, statusText: 'OK', headers: {}, data: { token: 'jwt' } })
                }
                return config
            })
            const blocker = http.get(`${apiUrl}/hold`)
            await vi.waitFor(() => expect(held).toBeDefined())
            const outcome = registerSessionReceipt('child-1', { ...options, apiUrl, http, signal: controller.signal })
                .catch((error: unknown) => error)
            await vi.waitFor(() => expect(Object.keys(agent.requests)).toHaveLength(1))
            controller.abort()
            held.end()
            await blocker
            await outcome
            await http.get(`${apiUrl}/done`)
            expect(paths).toEqual(['/hold', '/done'])
        } finally {
            agent.destroy()
            server.close()
        }
    })

    it('posts a turn_end receipt for the delivered message into the session the reply goes to', async () => {
        const http = createHttpMock((url, body) => {
            if (url.endsWith('/api/auth')) return { status: 200, data: { token: 'jwt' } }
            expect(url).toBe('http://hub.test/api/sessions/child-1/receipts')
            expect(body).toEqual({ parentSessionId: 'home-1', taskLocalId: 'ping-peer-abc', kind: 'turn_end' })
            return {
                status: 201,
                data: { receipt: { id: 'r1', childSessionId: 'child-1', parentSessionId: 'home-1', taskLocalId: 'ping-peer-abc', kind: 'turn_end', state: 'pending', createdAt: 1, deliveredAt: null } }
            }
        })
        const receipt = await registerSessionReceipt('child-1', { ...options, http: http as never })
        expect(receipt.id).toBe('r1')
        expect(receipt.state).toBe('pending')
    })

    it('refuses a missing child or message before any request', async () => {
        const http = createHttpMock(() => ({ status: 200, data: { token: 'jwt' } }))
        await expect(registerSessionReceipt('  ', { ...options, http: http as never })).rejects.toMatchObject({ code: 'bad_args' })
        await expect(registerSessionReceipt('child-1', { ...options, taskLocalId: '', http: http as never })).rejects.toMatchObject({ code: 'bad_args' })
        await expect(registerSessionReceipt('child-1', { ...options, parentSessionId: '', http: http as never })).rejects.toMatchObject({ code: 'bad_args' })
        expect(http.post).not.toHaveBeenCalled()
    })

    describe('what a failure says about the receipt', () => {
        const cases: Array<{ name: string; answer: MockResponse | 'throws'; code: SessionReceiptError['code']; httpStatus?: number; rejected: boolean }> = [
            // An older hub without the route, a caller not allowed there, a message the hub does not have.
            { name: 'a 404', answer: { status: 404, data: { error: 'No such message in that session' } }, code: 'rejected', httpStatus: 404, rejected: true },
            { name: 'a 403', answer: { status: 403, data: { error: 'Forbidden' } }, code: 'rejected', httpStatus: 403, rejected: true },
            { name: 'too many waiting already', answer: { status: 429, data: { error: 'At most 50 receipts may wait on one session at a time' } }, code: 'rejected', httpStatus: 429, rejected: true },
            { name: 'a 401', answer: { status: 401, data: { error: 'Unauthorized' } }, code: 'rejected', httpStatus: 401, rejected: true },
            // Unknown outcomes: the hub may have registered it.
            { name: 'a 503', answer: { status: 503, data: { error: 'offline' } }, code: 'failed', httpStatus: 503, rejected: false },
            { name: 'a 200 that is not a receipt', answer: { status: 200, data: { ok: true } }, code: 'failed', rejected: false },
            { name: 'a connection that dropped', answer: 'throws', code: 'failed', rejected: false }
        ]
        for (const testCase of cases) {
            it(`treats ${testCase.name} as ${testCase.rejected ? 'a refusal' : 'unknown'}`, async () => {
                const http = createHttpMock((url) => {
                    if (url.endsWith('/api/auth')) return { status: 200, data: { token: 'jwt' } }
                    if (testCase.answer === 'throws') throw new Error('socket hang up')
                    return testCase.answer
                })
                const failure = await registerSessionReceipt('child-1', { ...options, http: http as never }).catch((error: unknown) => error)
                expect(failure).toBeInstanceOf(SessionReceiptError)
                expect(failure).toMatchObject({ code: testCase.code, ...(testCase.httpStatus === undefined ? {} : { httpStatus: testCase.httpStatus }) })
                expect(isReceiptRejection(failure)).toBe(testCase.rejected)
            })
        }
    })

    it('says the token could not be exchanged, and does not ask for the receipt', async () => {
        const http = createHttpMock(() => ({ status: 401, data: { error: 'bad token' } }))
        await expect(registerSessionReceipt('child-1', { ...options, http: http as never })).rejects.toMatchObject({ code: 'auth_failed' })
        expect(http.post).toHaveBeenCalledTimes(1)
    })
})
