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

describe('query', () => {
    it('adds the given variables to the environment of Claude', async () => {
        vi.stubEnv('HAPI_TEST_INHERITED', 'inherited')
        const child = createFakeChild()
        spawnMock.mockReturnValueOnce(child)
        const { query } = await import('./query')

        query({ prompt: 'hello', options: { pathToClaudeCodeExecutable: 'claude', env: { HAPI_TEST_ADDED: 'added' } } })

        expect(spawnMock.mock.calls[0][2].env).toMatchObject({ HAPI_TEST_INHERITED: 'inherited', HAPI_TEST_ADDED: 'added' })
        child.emit('close', 0)
        vi.unstubAllEnvs()
    })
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

    it('passes the tool call id of a permission request to the callback', async () => {
        const { Query } = await import('./query')
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        const canCallTool = vi.fn(async () => ({ behavior: 'deny' as const, message: 'no' }))
        new Query(stdin, stdout, Promise.resolve(), canCallTool)

        stdout.end(JSON.stringify({
            type: 'control_request',
            request_id: 'request-1',
            request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'toolu_1' }
        }) + '\n')

        await vi.waitFor(() => expect(canCallTool).toHaveBeenCalledWith(
            'Bash', { command: 'ls' }, expect.objectContaining({ toolUseId: 'toolu_1' })
        ))
    })

    it('keeps reading while a permission request waits for an answer', async () => {
        const { Query } = await import('./query')
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        const signals = new Map<string, AbortSignal>()
        const query = new Query(stdin, stdout, Promise.resolve(), (toolName, _input, { signal }) => {
            signals.set(toolName, signal)
            return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))
        })
        const send = (message: unknown) => stdout.write(JSON.stringify(message) + '\n')
        const ask = (requestId: string, toolName: string) => send({
            type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: toolName, input: {} }
        })

        ask('request-1', 'Bash')
        ask('request-2', 'WebFetch')
        await vi.waitFor(() => expect([...signals.keys()]).toEqual(['Bash', 'WebFetch']))

        const interrupted = query.interrupt()
        const { request_id } = JSON.parse(stdin.read().toString())
        send({ type: 'control_response', response: { subtype: 'success', request_id } })
        await expect(interrupted).resolves.toBeUndefined()

        send({ type: 'control_cancel_request', request_id: 'request-1' })
        await vi.waitFor(() => expect(signals.get('Bash')?.aborted).toBe(true))
        expect(signals.get('WebFetch')?.aborted).toBe(false)

        // Claude exiting withdraws whatever is still waiting.
        stdout.end()
        await vi.waitFor(() => expect(signals.get('WebFetch')?.aborted).toBe(true))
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
})
