import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'

const spawnMock = vi.fn()
const killProcessMock = vi.fn(async (child: any) => {
    child.killed = true
    child.stdout.end()
    child.emit('close', 0)
})

vi.mock('node:child_process', () => ({
    ...require('node:child_process'),
    spawn: spawnMock
}))

vi.mock('@/utils/process', () => ({
    isProcessAlive: () => false,
    isWindows: () => false,
    killProcess: async () => true,
    killProcessByChildProcess: killProcessMock
}))

vi.mock('@/utils/bunRuntime', () => ({
    withBunRuntimeEnv: (env: NodeJS.ProcessEnv) => env
}))

vi.mock('../utils/mcpConfig', () => ({
    appendMcpConfigArg: () => null
}))

function createFakeChild() {
    const child = new EventEmitter() as EventEmitter & {
        stdin: PassThrough
        stdout: PassThrough
        stderr: PassThrough
        killed: boolean
    }

    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.killed = false
    return child
}

afterEach(() => {
    vi.clearAllMocks()
    delete process.env.HAPI_CLAUDE_PATH
})

describe('Query', () => {
    it('routes context usage and permission mode responses independently', async () => {
        const { Query } = await import('./query')
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        const query = new Query(stdin, stdout, Promise.resolve())

        const contextUsage = query.getContextUsage()
        const contextRequest = JSON.parse(stdin.read().toString())
        const permissionMode = query.setPermissionMode('auto')
        const permissionRequest = JSON.parse(stdin.read().toString())

        expect(contextRequest.request).toEqual({ subtype: 'get_context_usage' })
        expect(permissionRequest.request).toEqual({ subtype: 'set_permission_mode', mode: 'auto' })

        const usage = { model: 'claude-fable-5-1', maxTokens: 200_000 }
        for (const response of [
            { subtype: 'success', request_id: permissionRequest.request_id },
            { subtype: 'success', request_id: contextRequest.request_id, response: usage }
        ]) {
            stdout.write(JSON.stringify({ type: 'control_response', response }) + '\n')
        }

        await expect(permissionMode).resolves.toBeUndefined()
        await expect(contextUsage).resolves.toEqual(usage)
        stdout.end()
    })

    it('changes effort through apply_flag_settings, with null restoring the default', async () => {
        const { Query } = await import('./query')
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        const query = new Query(stdin, stdout, Promise.resolve())

        for (const effort of ['low', null]) {
            const applied = query.setEffort(effort)
            const request = JSON.parse(stdin.read().toString())
            expect(request.request).toEqual({ subtype: 'apply_flag_settings', settings: { effortLevel: effort } })
            stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id } }) + '\n')
            await expect(applied).resolves.toBeUndefined()
        }
        stdout.end()
    })

    it('rejects unsupported context usage requests without ending the message stream', async () => {
        const { Query } = await import('./query')
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        const query = new Query(stdin, stdout, Promise.resolve())

        const contextUsage = query.getContextUsage()
        const request = JSON.parse(stdin.read().toString())
        const rejected = expect(contextUsage).rejects.toThrow('Unsupported request')
        stdout.write(JSON.stringify({
            type: 'control_response',
            response: { subtype: 'error', request_id: request.request_id, error: 'Unsupported request' }
        }) + '\n')
        await rejected

        const message = { type: 'system', subtype: 'init', model: 'claude-fable-5-1', session_id: 'test-session' }
        stdout.end(JSON.stringify(message) + '\n')
        await expect(query.next()).resolves.toEqual({ value: message, done: false })
        await expect(query.next()).resolves.toEqual({ value: undefined, done: true })
    })

    it('preserves externally set errors even if the process exits cleanly', async () => {
        const { Query } = await import('./query')
        const stdout = new PassThrough()
        const query = new Query(null, stdout, Promise.resolve())

        query.setError(new Error('prompt failed'))
        stdout.end()

        await expect(query.next()).rejects.toThrow('prompt failed')
    })

    it('propagates prompt stream failures through query()', async () => {
        const child = createFakeChild()
        spawnMock.mockReturnValueOnce(child)
        process.env.HAPI_CLAUDE_PATH = 'claude'

        const { query } = await import('./query')
        const prompt = {
            async *[Symbol.asyncIterator]() {
                yield { type: 'user', message: { role: 'user', content: 'hello' } }
                throw new Error('prompt failed')
            }
        }

        const result = query({ prompt })

        await expect(result.next()).rejects.toThrow('prompt failed')
    })

    it('fails fast after cleanup timeout when prompt cleanup hangs', async () => {
        const child = createFakeChild()
        spawnMock.mockReturnValueOnce(child)
        killProcessMock.mockReturnValueOnce(new Promise<void>(() => {}))
        process.env.HAPI_CLAUDE_PATH = 'claude'

        const { query } = await import('./query')
        const prompt = {
            async *[Symbol.asyncIterator]() {
                yield { type: 'user', message: { role: 'user', content: 'hello' } }
                throw new Error('prompt failed')
            }
        }

        const result = query({ prompt, options: { promptFailureCleanupTimeoutMs: 10 } })

        await expect(result.next()).rejects.toThrow('prompt failed')
    })

    it('places additional launch arguments before HAPI settings', async () => {
        const child = createFakeChild()
        spawnMock.mockReturnValueOnce(child)
        process.env.HAPI_CLAUDE_PATH = 'claude'

        const { query } = await import('./query')
        query({
            prompt: 'hello',
            options: {
                additionalArgs: ['--plugin-dir', '/tmp/plugin'],
                settingsPath: '/tmp/hapi-settings.json'
            }
        })

        const args = spawnMock.mock.calls[0][1] as string[]
        expect(args.indexOf('--plugin-dir')).toBeLessThan(args.indexOf('--settings'))
        child.stdout.end()
        child.emit('close', 0)
    })

    it('always drains child.stderr without DEBUG and retains an 8 KiB rolling tail on non-zero exit', async () => {
        const originalDebug = process.env.DEBUG
        delete process.env.DEBUG
        const child = createFakeChild()
        spawnMock.mockReturnValueOnce(child)
        process.env.HAPI_CLAUDE_PATH = 'claude'

        try {
            const { query, STDERR_TAIL_BUFFER_BYTES } = await import('./query')
            const q = query({ prompt: 'hello' })

            // Write > 64 KiB to stderr (would deadlock a real POSIX pipe if no data listener is attached)
            expect(child.stderr.listenerCount('data')).toBeGreaterThan(0)
            const bigNoise = 'A'.repeat(70 * 1024)
            const marker = 'FATAL_TAIL_DIAGNOSTIC_MARKER'
            child.stderr.write(bigNoise)
            child.stderr.write(marker)
            child.stdout.end()
            child.emit('close', 1)

            await expect(q.next()).rejects.toSatisfy((error: unknown) => {
                expect(error).toBeInstanceOf(Error)
                const msg = (error as Error).message
                expect(msg).toContain('Claude Code process exited with code 1')
                expect(msg).toContain(marker)
                // Tail attached is strictly bounded to 8 KiB (+ header prefix)
                expect(Buffer.byteLength(msg, 'utf8')).toBeLessThanOrEqual(STDERR_TAIL_BUFFER_BYTES + 128)
                return true
            })
        } finally {
            if (originalDebug !== undefined) process.env.DEBUG = originalDebug
        }
    })

    it('enforces 15s default control request timeout and 8s interrupt timeout', async () => {
        vi.useFakeTimers()
        try {
            const { Query, DEFAULT_CONTROL_REQUEST_TIMEOUT_MS, INTERRUPT_CONTROL_REQUEST_TIMEOUT_MS } = await import('./query')
            expect(DEFAULT_CONTROL_REQUEST_TIMEOUT_MS).toBe(15_000)
            expect(INTERRUPT_CONTROL_REQUEST_TIMEOUT_MS).toBe(8_000)

            const stdin = new PassThrough()
            const stdout = new PassThrough()
            const q = new Query(stdin, stdout, new Promise(() => {}))

            const interruptPromise = q.interrupt()
            const usagePromise = q.getContextUsage()
            const interruptAssertion = expect(interruptPromise).rejects.toThrow("Control request 'interrupt' timed out after 8000ms")
            const usageAssertion = expect(usagePromise).rejects.toThrow("Control request 'get_context_usage' timed out after 15000ms")

            await vi.advanceTimersByTimeAsync(8_000)
            await interruptAssertion

            await vi.advanceTimersByTimeAsync(7_000)
            await usageAssertion

            stdout.end()
        } finally {
            vi.useRealTimers()
        }
    })

    it('rejects all pending control requests on setError and on stdout close / readMessages finally', async () => {
        const { Query } = await import('./query')

        // 1) setError rejects pending control responses immediately
        const stdin1 = new PassThrough()
        const stdout1 = new PassThrough()
        const q1 = new Query(stdin1, stdout1, new Promise(() => {}))
        const pending1 = q1.setPermissionMode('plan')
        const pending1Assertion = expect(pending1).rejects.toThrow('transport died')
        q1.setError(new Error('transport died'))
        await pending1Assertion
        stdout1.end()

        // 2) Clean stdout close (readMessages finally / cleanupControllers) rejects pending control responses
        const stdin2 = new PassThrough()
        const stdout2 = new PassThrough()
        const q2 = new Query(stdin2, stdout2, Promise.resolve())
        const pending2 = q2.getContextUsage()
        const pending2Assertion = expect(pending2).rejects.toThrow('Claude Code query closed before control response arrived')
        stdout2.end()
        await pending2Assertion
    })

    it('applies backpressure to child.stdout at 512 messages and resumes at 128', async () => {
        const { Query } = await import('./query')
        const stdout = new PassThrough()
        const pauseSpy = vi.spyOn(stdout, 'pause')
        const resumeSpy = vi.spyOn(stdout, 'resume')
        const q = new Query(null, stdout, Promise.resolve())

        // Write 550 messages without consuming them
        let payload = ''
        for (let i = 0; i < 550; i += 1) {
            payload += JSON.stringify({ type: 'stream_event', seq: i }) + '\n'
        }
        stdout.write(payload)

        await vi.waitFor(() => {
            expect(pauseSpy).toHaveBeenCalled()
        })

        // Consume enough messages to drop below the 128 low watermark
        const resumeCallsBefore = resumeSpy.mock.calls.length
        for (let i = 0; i < 400; i += 1) {
            const item = await q.next()
            expect(item.done).toBe(false)
            expect((item.value as { seq: number }).seq).toBe(i)
        }
        expect(resumeSpy.mock.calls.length).toBeGreaterThan(resumeCallsBefore)

        stdout.end()
        // Drain remaining 150 messages
        let remaining = 0
        for (;;) {
            const item = await q.next()
            if (item.done) break
            remaining += 1
        }
        expect(remaining).toBe(150)
    })
})
