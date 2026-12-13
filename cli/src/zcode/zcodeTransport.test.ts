import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'

const mockSpawn = vi.fn()
vi.mock('node:child_process', () => ({
    get spawn() { return mockSpawn },
}))
vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() },
}))

function createMockProcess(): ChildProcessWithoutNullStreams & EventEmitter {
    const emitter = new EventEmitter() as ChildProcessWithoutNullStreams & EventEmitter
    const stdin = new EventEmitter() as unknown as {
        write: ReturnType<typeof vi.fn>
        end: ReturnType<typeof vi.fn>
        destroyed: boolean
        writableEnded: boolean
    }
    stdin.write = vi.fn().mockReturnValue(true)
    stdin.end = vi.fn()
    stdin.destroyed = false
    stdin.writableEnded = false
    const stdout = new EventEmitter() as unknown as { setEncoding: ReturnType<typeof vi.fn> }
    stdout.setEncoding = vi.fn()
    const stderr = new EventEmitter() as unknown as { setEncoding: ReturnType<typeof vi.fn> }
    stderr.setEncoding = vi.fn()

    emitter.stdin = stdin as never
    emitter.stdout = stdout as never
    emitter.stderr = stderr as never
    emitter.kill = vi.fn().mockReturnValue(true)
    ;(emitter as unknown as { pid: number }).pid = 12345
    return emitter
}

const { ZCodeTransport } = await import('./zcodeTransport')

function firstWrite(mockProcess: ReturnType<typeof createMockProcess>): Record<string, unknown> {
    const calls = (mockProcess.stdin as unknown as { write: ReturnType<typeof vi.fn> }).write.mock.calls
    return JSON.parse(calls[0][0] as string) as Record<string, unknown>
}

describe('ZCodeTransport', () => {
    let mockProcess: ReturnType<typeof createMockProcess>

    beforeEach(() => {
        vi.clearAllMocks()
        mockProcess = createMockProcess()
        mockSpawn.mockReturnValue(mockProcess)
    })

    describe('start()', () => {
        it('spawns the app-server with the right args and stdio', () => {
            const transport = new ZCodeTransport({ command: 'node', args: ['zcode.cjs', 'app-server'], cwd: '/work' })
            transport.start()
            expect(mockSpawn).toHaveBeenCalledWith('node', ['zcode.cjs', 'app-server'], expect.objectContaining({
                cwd: '/work',
                stdio: ['pipe', 'pipe', 'pipe'],
            }))
        })

        it('ignores a second start()', () => {
            const transport = new ZCodeTransport({ command: 'zcode', args: [], cwd: '/work' })
            transport.start()
            transport.start()
            expect(mockSpawn).toHaveBeenCalledTimes(1)
        })
    })

    describe('request() / response correlation', () => {
        it('writes {id, method, params} and resolves on the matching response', async () => {
            const transport = new ZCodeTransport({ command: 'zcode', args: [], cwd: '/work' })
            transport.start()
            const promise = transport.request<{ sessions: unknown[] }>('session/list', {})
            const written = firstWrite(mockProcess)
            expect(written.method).toBe('session/list')
            expect(written.id).toBe(1)
            mockProcess.stdout.emit('data', JSON.stringify({ id: 1, result: { sessions: [{ sessionId: 's' }] } }) + '\n')
            await expect(promise).resolves.toEqual({ sessions: [{ sessionId: 's' }] })
        })

        it('rejects on an error response', async () => {
            const transport = new ZCodeTransport({ command: 'zcode', args: [], cwd: '/work' })
            transport.start()
            const promise = transport.request('session/send', { sessionId: 'x' })
            const written = firstWrite(mockProcess)
            mockProcess.stdout.emit('data', JSON.stringify({ id: written.id, error: { code: -32602, message: 'Invalid params' } }) + '\n')
            await expect(promise).rejects.toThrow('Invalid params')
        })

        it('correlates concurrent requests by id', async () => {
            const transport = new ZCodeTransport({ command: 'zcode', args: [], cwd: '/work' })
            transport.start()
            const p1 = transport.request('session/list', {})
            const p2 = transport.request('session/usage', { sessionId: 'x' })
            mockProcess.stdout.emit('data', JSON.stringify({ id: 2, result: 'second' }) + '\n')
            mockProcess.stdout.emit('data', JSON.stringify({ id: 1, result: 'first' }) + '\n')
            await expect(p1).resolves.toBe('first')
            await expect(p2).resolves.toBe('second')
        })

        it('times out a pending request', async () => {
            vi.useFakeTimers()
            try {
                const transport = new ZCodeTransport({ command: 'zcode', args: [], cwd: '/work' })
                transport.start()
                const promise = transport.request('session/list', {}, 5_000)
                vi.advanceTimersByTime(5_000)
                await expect(promise).rejects.toThrow(/timed out after 5000ms/)
            } finally {
                vi.useRealTimers()
            }
        })
    })

    describe('server → client requests', () => {
        it('dispatches a server request to onServerRequest', () => {
            const transport = new ZCodeTransport({ command: 'zcode', args: [], cwd: '/work' })
            transport.start()
            const seen: Array<{ method: string; params: Record<string, unknown>; id: string }> = []
            transport.onServerRequest((method, params, id) => seen.push({ method, params, id }))
            mockProcess.stdout.emit('data', JSON.stringify({
                id: 'server-1', method: 'session/requestRuntimePreferences',
                params: { sessionId: 'x', scope: 'runtime-materialization' },
            }) + '\n')
            expect(seen).toEqual([{
                method: 'session/requestRuntimePreferences',
                params: { sessionId: 'x', scope: 'runtime-materialization' },
                id: 'server-1',
            }])
        })

        it('respond() writes {id, result}', () => {
            const transport = new ZCodeTransport({ command: 'zcode', args: [], cwd: '/work' })
            transport.start()
            transport.respond('server-1', { nativeSearchEnhancementsEnabled: true })
            expect(firstWrite(mockProcess)).toEqual({ id: 'server-1', result: { nativeSearchEnhancementsEnabled: true } })
        })

        it('a server request is not mistaken for a pending client response', async () => {
            const transport = new ZCodeTransport({ command: 'zcode', args: [], cwd: '/work' })
            transport.start()
            const promise = transport.request('session/list', {})
            const srvSeen: string[] = []
            transport.onServerRequest((method) => srvSeen.push(method))
            // server request with a string id while a numeric-id request is pending
            mockProcess.stdout.emit('data', JSON.stringify({ id: 'server-9', method: 'session/readReplyLanguage', params: {} }) + '\n')
            expect(srvSeen).toEqual(['session/readReplyLanguage'])
            mockProcess.stdout.emit('data', JSON.stringify({ id: 1, result: 'ok' }) + '\n')
            await expect(promise).resolves.toBe('ok')
        })
    })

    describe('notifications / events', () => {
        it('dispatches a notification to onEvent', () => {
            const transport = new ZCodeTransport({ command: 'zcode', args: [], cwd: '/work' })
            transport.start()
            const events: Array<{ method?: string }> = []
            transport.onEvent((e) => events.push(e as { method?: string }))
            mockProcess.stdout.emit('data', JSON.stringify({ method: 'session/event', params: { payload: { kind: 'text_delta', delta: 'hi' } } }) + '\n')
            expect(events).toHaveLength(1)
            expect(events[0].method).toBe('session/event')
        })

        it('splits multiple lines arriving in one chunk', () => {
            const transport = new ZCodeTransport({ command: 'zcode', args: [], cwd: '/work' })
            transport.start()
            const events: unknown[] = []
            transport.onEvent((e) => events.push(e))
            mockProcess.stdout.emit('data',
                JSON.stringify({ method: 'session/event', params: { payload: { kind: 'text_delta', delta: 'a' } } }) + '\n'
                + JSON.stringify({ method: 'session/event', params: { payload: { kind: 'text_delta', delta: 'b' } } }) + '\n')
            expect(events).toHaveLength(2)
        })

        it('buffers a line split across chunks', () => {
            const transport = new ZCodeTransport({ command: 'zcode', args: [], cwd: '/work' })
            transport.start()
            const events: unknown[] = []
            transport.onEvent((e) => events.push(e))
            const line = JSON.stringify({ method: 'session/event', params: { payload: { kind: 'text_delta', delta: 'x' } } })
            mockProcess.stdout.emit('data', line.slice(0, 10))
            expect(events).toHaveLength(0)
            mockProcess.stdout.emit('data', line.slice(10) + '\n')
            expect(events).toHaveLength(1)
        })

        it('skips malformed JSON without throwing', () => {
            const transport = new ZCodeTransport({ command: 'zcode', args: [], cwd: '/work' })
            transport.start()
            const events: unknown[] = []
            transport.onEvent((e) => events.push(e))
            mockProcess.stdout.emit('data', 'not json\n' + JSON.stringify({ method: 'session/event', params: {} }) + '\n')
            expect(events).toHaveLength(1)
        })
    })

    describe('lifecycle', () => {
        it('rejects pending requests and reports close', async () => {
            const transport = new ZCodeTransport({ command: 'zcode', args: [], cwd: '/work' })
            transport.start()
            const closed: Array<[number | null, string | null]> = []
            transport.onClose((code, signal) => closed.push([code, signal]))
            const promise = transport.request('session/list', {})
            mockProcess.emit('close', 0, null)
            await expect(promise).rejects.toThrow(/exited/)
            expect(closed).toEqual([[0, null]])
        })

        it('kill() sends SIGTERM and drops further writes', () => {
            const transport = new ZCodeTransport({ command: 'zcode', args: [], cwd: '/work' })
            transport.start()
            transport.kill()
            expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM')
            transport.respond('server-1', {})
            expect(mockProcess.stdin.write).not.toHaveBeenCalled()
        })

        it('reports ENOENT as a friendly error', () => {
            const transport = new ZCodeTransport({ command: 'zcode', args: [], cwd: '/work' })
            transport.start()
            let err: Error | undefined
            transport.onError((e) => { err = e })
            mockProcess.emit('error', Object.assign(new Error('spawn zcode ENOENT'), { code: 'ENOENT' }))
            expect(err?.message).toMatch(/ZCode was not found/)
        })
    })
})