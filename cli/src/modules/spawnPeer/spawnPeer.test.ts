import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    SpawnPeerError,
    exitCodeForSpawnPeerError,
    isCrossPlatformAbsolutePath,
    resolveSpawnPeerDirectory,
    spawnPeer
} from './spawnPeer'

type MockResponse = {
    status: number
    data: unknown
}

const SESSION_ID = 'cccccccc-1111-1111-1111-111111111111'
const MACHINE_ID = 'machine-abc'

const STOCK_RESOLVED_HUB_DEFAULTS = {
    agent: 'claude' as const,
    permissionMode: 'bypassPermissions' as const,
    models: { claude: 'sonnet' }
}

function createHttpMock(handlers: {
    post?: (url: string, body?: unknown) => MockResponse | Promise<MockResponse>
    get?: (url: string, config?: { params?: Record<string, unknown> }) => MockResponse | Promise<MockResponse>
    patch?: (url: string, body?: unknown) => MockResponse | Promise<MockResponse>
}) {
    return {
        post: vi.fn(async (url: string, body?: unknown) => {
            if (!handlers.post) {
                throw new Error(`unexpected POST ${url}`)
            }
            return handlers.post(url, body)
        }),
        get: vi.fn(async (url: string, config?: { params?: Record<string, unknown> }) => {
            if (handlers.get) {
                try {
                    return await handlers.get(url, config)
                } catch (error) {
                    if (typeof url === 'string' && url.endsWith('/api/hub-settings')) {
                        return {
                            status: 200,
                            data: {
                                sessionSummaryContract: false,
                                sessionSummaryInChat: false,
                                peerSpawnDefaults: STOCK_RESOLVED_HUB_DEFAULTS
                            }
                        }
                    }
                    throw error
                }
            }
            if (typeof url === 'string' && url.endsWith('/api/hub-settings')) {
                return {
                    status: 200,
                    data: {
                        sessionSummaryContract: false,
                        sessionSummaryInChat: false,
                        peerSpawnDefaults: STOCK_RESOLVED_HUB_DEFAULTS
                    }
                }
            }
            throw new Error(`unexpected GET ${url}`)
        }),
        patch: vi.fn(async (url: string, body?: unknown) => {
            if (!handlers.patch) {
                throw new Error(`unexpected PATCH ${url}`)
            }
            return handlers.patch(url, body)
        })
    }
}
function userMessageRow(text: string) {
    return {
        id: 'msg-1',
        createdAt: 1,
        content: { role: 'user', content: { text } }
    }
}

describe('resolveSpawnPeerDirectory', () => {
    it('detects POSIX and Windows absolute paths on either host OS', () => {
        expect(isCrossPlatformAbsolutePath('/srv/repo')).toBe(true)
        expect(isCrossPlatformAbsolutePath('C:\\Users\\ops\\repo')).toBe(true)
        expect(isCrossPlatformAbsolutePath('C:/Users/ops/repo')).toBe(true)
        expect(isCrossPlatformAbsolutePath('\\\\server\\share')).toBe(true)
        expect(isCrossPlatformAbsolutePath('\\repo')).toBe(true)
        expect(isCrossPlatformAbsolutePath('relative/dir')).toBe(false)
        expect(isCrossPlatformAbsolutePath('.')).toBe(false)
    })

    it('preserves foreign absolute roots for cross-host; resolves relative against cwd', () => {
        expect(resolveSpawnPeerDirectory('C:\\Users\\ops\\repo', {
            cwd: '/home/agent',
            crossHost: true,
        })).toBe('C:\\Users\\ops\\repo')
        expect(resolveSpawnPeerDirectory('/srv/repo', {
            cwd: 'C:\\Users\\ops\\session',
            crossHost: true,
        })).toBe('/srv/repo')
        expect(resolveSpawnPeerDirectory('peer-dir', {
            cwd: '/repo-b',
            crossHost: true,
        })).toBe(resolve('/repo-b', 'peer-dir'))
        expect(resolveSpawnPeerDirectory('.', {
            cwd: '/repo-b',
            crossHost: false,
        })).toBe(resolve('/repo-b', '.'))
    })

    it('uses native resolve for local spawn so Windows drive-less rooted paths bind to cwd drive', () => {
        // On any host OS, native path.resolve against a Windows cwd drive-prefixes `\repo`.
        expect(resolveSpawnPeerDirectory('\\repo', {
            cwd: 'D:\\work\\session',
            crossHost: false,
        })).toBe(resolve('D:\\work\\session', '\\repo'))
        // Cross-host keeps the drive-less root for the target Windows runner.
        expect(resolveSpawnPeerDirectory('\\repo', {
            cwd: 'D:\\work\\session',
            crossHost: true,
        })).toBe('\\repo')
    })
})

describe('spawnPeer', () => {
    let nowMs: number

    beforeEach(() => {
        vi.stubEnv('HAPI_DISABLE_PEER_TOOLS', '')
        nowMs = 1_000_000
        // Unit tests must not inherit the wrapping HAPI session identity.
        delete process.env.HAPI_SESSION_ID
        delete process.env.HAPI_SESSION_NAME
        delete process.env.HAPI_AGENT_SESSION_ID
    })

    afterEach(() => {
        vi.unstubAllEnvs()
    })

    it('refuses disabled peer tools before authenticating or spawning a child', async () => {
        vi.stubEnv('HAPI_DISABLE_PEER_TOOLS', '1')
        const http = createHttpMock({})
        await expect(spawnPeer({
            directory: '/srv/project',
            message: 'Run the tests',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never,
        })).rejects.toMatchObject({ code: 'disabled' })
        expect(http.post).not.toHaveBeenCalled()
        expect(http.get).not.toHaveBeenCalled()
    })

    it('rejects an empty remit', async () => {
        await expect(spawnPeer({
            directory: '/tmp/project',
            message: '   ',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test'
        })).rejects.toMatchObject({ code: 'bad_args' })
    })

    it('rejects a blank remit even when a Parent stamp would otherwise fill it', async () => {
        // Regression: ensureParentStamp used to turn '' into "## Parent\n..." so the
        // post-stamp emptiness check passed and idle sessions could be created.
        process.env.HAPI_SESSION_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
        process.env.HAPI_SESSION_NAME = 'Parent'
        await expect(spawnPeer({
            directory: '/tmp/project',
            message: '   ',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test'
        })).rejects.toMatchObject({
            code: 'bad_args',
            message: expect.stringMatching(/empty remit/i),
        })
    })

    it('rejects a missing directory', async () => {
        await expect(spawnPeer({
            directory: '',
            message: 'do the work',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test'
        })).rejects.toMatchObject({ code: 'bad_args' })
    })

    it('rejects a permissionMode the selected agent does not support before spawn', async () => {
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                throw new Error(`spawn must not run; unexpected POST ${url}`)
            }
        })

        await expect(spawnPeer({
            directory: '/tmp/project',
            message: 'do the work',
            agent: 'codex',
            permissionMode: 'bypassPermissions',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never,
            hubPeerSpawnDefaults: null
        })).rejects.toMatchObject({ code: 'bad_args' })

        expect(http.post).toHaveBeenCalledTimes(1)
    })

    it('accepts read-only when agent is omitted and hub default is Codex', async () => {
        let spawnedBody: Record<string, unknown> | undefined
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    spawnedBody = body as Record<string, unknown>
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/hub-settings')) {
                    return {
                        status: 200,
                        data: {
                            peerSpawnDefaults: {
                                agent: 'codex',
                                permissionMode: 'yolo',
                                models: {}
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { messages: [userMessageRow('do the work')] } }
                }
                if (url.includes('/api/sessions')) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{ id: SESSION_ID, active: true, metadata: { flavor: 'codex' } }],
                            session: { id: SESSION_ID, active: true, metadata: { flavor: 'codex' } }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await spawnPeer({
            directory: '/tmp/project',
            message: 'do the work',
            permissionMode: 'read-only',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(spawnedBody).toMatchObject({
            agent: 'codex',
            permissionMode: 'read-only'
        })
    })

    it('rejects plan when agent is omitted and hub default is Codex', async () => {
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                throw new Error(`spawn must not run; unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/hub-settings')) {
                    return {
                        status: 200,
                        data: {
                            peerSpawnDefaults: {
                                agent: 'codex',
                                permissionMode: 'yolo',
                                models: {}
                            }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await expect(spawnPeer({
            directory: '/tmp/project',
            message: 'do the work',
            permissionMode: 'plan',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })).rejects.toMatchObject({ code: 'bad_args' })
    })

    it('aborts when hub spawn defaults cannot be loaded', async () => {
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                throw new Error(`spawn must not run; unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/hub-settings')) {
                    return { status: 500, data: { error: 'boom' } }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await expect(spawnPeer({
            directory: '/tmp/project',
            message: 'do the work',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })).rejects.toMatchObject({
            code: 'spawn_failed',
            message: expect.stringMatching(/hub spawn defaults/i)
        })
        expect(http.post).toHaveBeenCalledTimes(1)
    })


    it('spawns museai and forwards launch permission modes', async () => {
        let spawnedBody: Record<string, unknown> | undefined
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    spawnedBody = body as Record<string, unknown>
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/sessions') && !url.includes(SESSION_ID)) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{
                                id: SESSION_ID,
                                active: true,
                                metadata: { flavor: 'museai' }
                            }]
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { flavor: 'museai' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { messages: [userMessageRow('do the work')] } }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await spawnPeer({
            directory: '/tmp/project',
            message: 'do the work',
            agent: 'museai',
            permissionMode: 'default',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never,
            hubPeerSpawnDefaults: null,
            waitActiveSecs: 1,
            now: () => nowMs,
            sleep: async () => { nowMs += 500 }
        })

        expect(spawnedBody?.agent).toBe('museai')
        expect(spawnedBody?.permissionMode).toBe('default')
    })

    it('does not reject museai when permissionMode is omitted (hub yolo default)', async () => {
        let spawnedBody: Record<string, unknown> | undefined
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    spawnedBody = body as Record<string, unknown>
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { messages: [userMessageRow('do the work')] } }
                }
                if (url.includes('/api/sessions')) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{ id: SESSION_ID, active: true, metadata: { flavor: 'museai' } }],
                            session: { id: SESSION_ID, active: true, metadata: { flavor: 'museai' } }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await spawnPeer({
            directory: '/tmp/project',
            message: 'do the work',
            agent: 'museai',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never,
            hubPeerSpawnDefaults: null,
            waitActiveSecs: 1,
            now: () => nowMs,
            sleep: async () => { nowMs += 500 }
        })

        expect(spawnedBody?.agent).toBe('museai')
        expect(spawnedBody?.permissionMode).toBe('yolo')
    })

    it('omits permissionMode for pi (empty launch catalog)', async () => {
        let spawnedBody: Record<string, unknown> | undefined
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    spawnedBody = body as Record<string, unknown>
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/sessions') && !url.includes(SESSION_ID)) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{
                                id: SESSION_ID,
                                active: true,
                                metadata: { flavor: 'pi' }
                            }]
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { flavor: 'pi' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { messages: [userMessageRow('do the work')] } }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await spawnPeer({
            directory: '/tmp/project',
            message: 'do the work',
            agent: 'pi',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never,
            hubPeerSpawnDefaults: null,
            waitActiveSecs: 1,
            now: () => nowMs,
            sleep: async () => { nowMs += 500 }
        })

        expect(spawnedBody?.agent).toBe('pi')
        expect(spawnedBody).not.toHaveProperty('permissionMode')
    })

it('resolves relative directory against cwd (MCP session working directory)', async () => {
        let spawnedBody: Record<string, unknown> | undefined
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    spawnedBody = body as Record<string, unknown>
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { messages: [userMessageRow('do the work')] } }
                }
                if (url.includes('/api/sessions')) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{ id: SESSION_ID, active: true, metadata: { flavor: 'claude' } }],
                            session: { id: SESSION_ID, active: true, metadata: { flavor: 'claude' } }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await spawnPeer({
            directory: '.',
            cwd: '/repo-b',
            message: 'do the work',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never,
            hubPeerSpawnDefaults: null
        })

        expect(spawnedBody?.directory).toBe('/repo-b')
    })

    it('rejects a Claude-illegal permissionMode when agent is omitted (hub default Claude)', async () => {
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                throw new Error(`spawn must not run; unexpected POST ${url}`)
            }
        })

        await expect(spawnPeer({
            directory: '/tmp/project',
            message: 'do the work',
            permissionMode: 'read-only',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never,
            hubPeerSpawnDefaults: {
                agent: 'claude',
                permissionMode: 'bypassPermissions',
                models: { claude: 'sonnet' }
            }
        })).rejects.toMatchObject({
            code: 'bad_args',
            message: expect.stringContaining('supported: default, acceptEdits, auto, bypassPermissions, plan')
        })

        expect(http.post).toHaveBeenCalledTimes(1)
    })

    it.each([
        ['grok', 'bypassPermissions'],
        ['agy', 'always-proceed'],
        ['codex', 'yolo']
    ] as const)('sends explicit yolo to %s as %s', async (agent, nativeMode) => {
        let spawnedBody: Record<string, unknown> | undefined
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                spawnedBody = body as Record<string, unknown>
                return { status: 500, data: { error: 'stop after spawn request' } }
            }
        })

        await expect(spawnPeer({
            directory: '/tmp/project',
            message: 'do the work',
            agent,
            permissionMode: 'yolo',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never,
            hubPeerSpawnDefaults: null
        })).rejects.toThrow()

        expect(spawnedBody).toMatchObject({ agent, permissionMode: nativeMode })
    })

    it('rejects a name longer than the hub rename max before spawn', async () => {
        const http = createHttpMock({
            post: (url) => {
                throw new Error(`spawn must not run; unexpected POST ${url}`)
            }
        })

        await expect(spawnPeer({
            directory: '/tmp/project',
            message: 'do the work',
            name: 'n'.repeat(256),
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })).rejects.toMatchObject({ code: 'bad_args' })

        expect(http.post).not.toHaveBeenCalled()
    })

    const diagnostic = " (runner's latest spawn error on this machine, may be unrelated to this request: Cannot use this model)"

    it.each([
        ['fresh', diagnostic],
        ['stale', diagnostic],
        ['missing', ''],
        ['unreadable', '']
    ] as const)('handles a spawn timeout with %s runner diagnostics', async (scenario, suffix) => {
        let startedAt = 0
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    nowMs += 100
                    return { status: 200, data: { token: 'jwt' } }
                }
                startedAt = nowMs
                nowMs += 60_000
                throw Object.assign(new Error('timeout of 60000ms exceeded'), { code: 'ECONNABORTED' })
            },
            get: (url) => {
                if (!url.endsWith('/api/machines') || scenario === 'unreadable') {
                    throw new Error('read failed')
                }
                const lastSpawnError = scenario === 'missing' ? undefined : {
                    message: 'Cannot use this model',
                    exitCode: 1,
                    signal: 'SIGTERM',
                    at: startedAt - (scenario === 'stale' ? 1 : 0)
                }
                return { status: 200, data: { machines: [
                    { id: 'other', runnerState: { lastSpawnError: { message: 'unrelated', at: nowMs } } },
                    { id: MACHINE_ID, runnerState: { lastSpawnError } }
                ] } }
            }
        })

        const error = await spawnPeer({
            directory: '/tmp/project',
            message: 'do the work',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never,
            now: () => nowMs
        }).catch((error: unknown) => error)

        // The original transport error is preserved (not a SpawnPeerError), so the command's
        // generic handler keeps its exit status 1.
        expect(error).toBeInstanceOf(Error)
        expect(error).not.toBeInstanceOf(SpawnPeerError)
        expect(error).toMatchObject({ code: 'ECONNABORTED' })
        expect(http.get).toHaveBeenCalledWith('http://hub.test/api/machines', expect.anything())
        expect((error as Error).message).toBe(`timeout of 60000ms exceeded${suffix}`)
    })

    it.each([
        ['spawn timeout', 'timeout'],
        ['hub RPC timeout', 'rpc']
    ] as const)('strips terminal control sequences from the runner diagnostic on a %s', async (_label, kind) => {
        const hostile = '\u001b[2J\u001b[Hspawn \u001b]52;c;ZXZpbA==\u0007failed\u009b31m\r\nagain\u0000'
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (kind === 'rpc') {
                    return { status: 200, data: { type: 'error', message: 'operation has timed out' } }
                }
                throw Object.assign(new Error('timeout of 60000ms exceeded'), { code: 'ECONNABORTED' })
            },
            get: (url) => {
                if (!url.endsWith('/api/machines')) {
                    throw new Error('not a machine list')
                }
                return { status: 200, data: { machines: [
                    { id: MACHINE_ID, runnerState: { lastSpawnError: { message: hostile, at: nowMs } } }
                ] } }
            }
        })

        const error = await spawnPeer({
            directory: '/tmp/project',
            message: 'do the work',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never,
            now: () => nowMs
        }).catch((error: unknown) => error)

        const message = (error as Error).message
        expect(message).toContain("runner's latest spawn error")
        expect(message).toContain('failed')
        // eslint-disable-next-line no-control-regex
        expect(message).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/)
        expect(message).not.toContain('ZXZpbA')
        expect(message).not.toContain('[2J')
    })

    it.each([
        ['fresh', diagnostic],
        ['stale', diagnostic],
        ['missing', '']
    ] as const)('preserves the hub RPC timeout with %s runner diagnostics', async (scenario, suffix) => {
        let startedAt = 0
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    nowMs += 100
                    return { status: 200, data: { token: 'jwt' } }
                }
                startedAt = nowMs
                nowMs += 30_000
                return { status: 200, data: { type: 'error', message: 'operation has timed out' } }
            },
            get: (url) => {
                if (!url.endsWith('/api/machines')) {
                    throw new Error('not a machine list')
                }
                const lastSpawnError = scenario === 'missing' ? undefined : {
                    message: 'Cannot use this model',
                    exitCode: 1,
                    at: startedAt - (scenario === 'stale' ? 1 : 0)
                }
                return { status: 200, data: { machines: [{ id: MACHINE_ID, runnerState: { lastSpawnError } }] } }
            }
        })

        const error = await spawnPeer({
            directory: '/tmp/project',
            message: 'do the work',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never,
            now: () => nowMs
        }).catch((error: unknown) => error)

        expect(error).toBeInstanceOf(SpawnPeerError)
        if (!(error instanceof SpawnPeerError)) throw error
        expect(error.code).toBe('spawn_failed')
        expect(error.message).toBe(`spawn failed: operation has timed out${suffix}`)
    })

    it('maps spawn type=error to spawn_failed', async () => {
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    return { status: 200, data: { type: 'error', message: 'Path is not a Git repository' } }
                }
                throw new Error(`unexpected POST ${url}`)
            }
        })

        await expect(spawnPeer({
            directory: '/tmp/project',
            message: 'do the work',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })).rejects.toMatchObject({ code: 'spawn_failed', message: 'spawn failed: Path is not a Git repository' })
        expect(http.post).toHaveBeenCalledTimes(2)
    })

    it('maps missing sessionId after spawn HTTP 200 to spawn_failed', async () => {
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    return { status: 200, data: { type: 'success' } }
                }
                throw new Error(`unexpected POST ${url}`)
            }
        })

        await expect(spawnPeer({
            directory: '/tmp/project',
            message: 'do the work',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })).rejects.toMatchObject({ code: 'spawn_failed' })
    })

    it('spawns, renames, delivers remit, and verifies a user message', async () => {
        let spawnedBody: Record<string, unknown> | undefined
        let delivered: unknown
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    spawnedBody = body as Record<string, unknown>
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    delivered = body
                    return { status: 200, data: { ok: true } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/archive`)) {
                    throw new Error('happy-path spawn must not archive the child')
                }
                throw new Error(`unexpected POST ${url}`)
            },
            patch: (url, body) => {
                expect(url.endsWith(`/api/sessions/${SESSION_ID}`)).toBe(true)
                expect(body).toEqual({ name: 'Peer #1509: spawn-peer remit' })
                return { status: 200, data: { ok: true } }
            },
            get: (url) => {
                if (url.endsWith('/api/sessions') && !url.includes(SESSION_ID)) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'Peer #1509: spawn-peer remit', flavor: 'cursor' }
                            }]
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'Peer #1509: spawn-peer remit', flavor: 'cursor' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return {
                        status: 200,
                        data: { messages: [userMessageRow('do the work')] }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await spawnPeer({
            directory: '/home/u/coding/hapi/worktrees/spawn-peer-remit',
            message: 'do the work',
            name: 'Peer #1509: spawn-peer remit',
            agent: 'cursor',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(result).toEqual({
            sessionId: SESSION_ID,
            name: 'Peer #1509: spawn-peer remit',
            localId: (delivered as { localId?: string } | undefined)?.localId,
            flavor: 'cursor'
        })
        expect(spawnedBody).toMatchObject({
            directory: '/home/u/coding/hapi/worktrees/spawn-peer-remit',
            agent: 'cursor',
            permissionMode: 'yolo',
            sessionType: 'simple'
        })
        expect(spawnedBody).not.toHaveProperty('message')
        expect(spawnedBody).not.toHaveProperty('prompt')
        expect(spawnedBody).not.toHaveProperty('text')
        expect(spawnedBody).not.toHaveProperty('yolo')
        expect(spawnedBody).toHaveProperty('permissionMode', 'yolo')
        expect(delivered).toEqual({ text: 'do the work', localId: expect.stringMatching(/^ping-peer-/) })
        expect(http.patch).toHaveBeenCalledTimes(1)
    })

    it('waits for a freshly spawned inactive session without posting /resume', async () => {
        let resumeCalls = 0
        let sessionGets = 0
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/resume`)) {
                    resumeCalls += 1
                    throw new Error('spawn-peer must not resume a just-spawned child')
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    sessionGets += 1
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: sessionGets >= 3,
                                metadata: { name: 'Fresh', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return {
                        status: 200,
                        data: { messages: [userMessageRow('brief')] }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await spawnPeer({
            directory: '/tmp/project',
            message: 'brief',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            waitActiveSecs: 10,
            http: http as never,
            now: () => nowMs,
            sleep: async (ms) => {
                nowMs += ms
            }
        })

        expect(resumeCalls).toBe(0)
    })

    it('resolves a relative directory in the caller before the spawn POST', async () => {
        let spawnedBody: Record<string, unknown> | undefined
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    spawnedBody = body as Record<string, unknown>
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'Rel', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return {
                        status: 200,
                        data: { messages: [userMessageRow('brief')] }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await spawnPeer({
            directory: 'relative-peer-dir',
            message: 'brief',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(spawnedBody?.directory).toBe(resolve('relative-peer-dir'))
    })

    it('preserves a Windows absolute directory for cross-host spawn (no Linux resolve)', async () => {
        const REMOTE_ID = 'win-runner-1'
        const LOCAL_ID = 'linux-local'
        const winDir = 'C:\\Users\\ops\\coding\\hapi'
        let spawnedBody: Record<string, unknown> | undefined
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${REMOTE_ID}/spawn`)) {
                    spawnedBody = body as Record<string, unknown>
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/machines')) {
                    return {
                        status: 200,
                        data: {
                            machines: [{ id: REMOTE_ID, hostname: 'teemo-win', metadata: { host: 'teemo-win' } }]
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'WinPeer', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return {
                        status: 200,
                        data: { messages: [userMessageRow('brief')] }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await spawnPeer({
            directory: winDir,
            message: 'brief',
            machine: 'teemo-win',
            localMachineId: LOCAL_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never,
            hubPeerSpawnDefaults: null,
            cwd: '/home/agent/session',
        })

        expect(spawnedBody?.directory).toBe(winDir)
        expect(String(spawnedBody?.directory)).not.toContain('/home/agent/session')
    })

    it('preserves a POSIX absolute directory even when cwd is set (Windows-caller case)', async () => {
        let spawnedBody: Record<string, unknown> | undefined
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    spawnedBody = body as Record<string, unknown>
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'PosixPeer', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return {
                        status: 200,
                        data: { messages: [userMessageRow('brief')] }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await spawnPeer({
            directory: '/srv/repo',
            message: 'brief',
            machineId: MACHINE_ID,
            // Pretend local machine differs so we skip local existsSync
            localMachineId: 'other-machine',
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never,
            hubPeerSpawnDefaults: null,
            cwd: 'C:\\Users\\ops\\session',
        })

        expect(spawnedBody?.directory).toBe('/srv/repo')
    })

    it('does not archive when ping-peer delivery throws and transcript cannot be verified', async () => {
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/archive`)) {
                    throw new Error('must not archive when transcript verification is unavailable')
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return { status: 404, data: { error: 'missing' } }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 404, data: { error: 'missing' } }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await expect(spawnPeer({
            directory: '/tmp/project',
            message: 'brief',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            waitActiveSecs: 2,
            http: http as never,
            now: () => nowMs,
            sleep: async (ms) => {
                nowMs += ms
            }
        })).rejects.toMatchObject({ code: 'verify_failed' })

        expect(http.post).not.toHaveBeenCalledWith(
            `http://hub.test/api/sessions/${SESSION_ID}/archive`,
            expect.anything(),
            expect.anything()
        )
    })

    it('keeps the child when ping-peer throws but the remit is already in the transcript', async () => {
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    throw new Error('socket hang up after hub accepted the remit')
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/archive`)) {
                    throw new Error('must not archive a child that already has the remit')
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'Kept', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return {
                        status: 200,
                        data: { messages: [userMessageRow('brief')] }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await spawnPeer({
            directory: '/tmp/project',
            message: 'brief',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(result).toEqual({ sessionId: SESSION_ID, name: SESSION_ID.slice(0, 8), flavor: 'claude' })
    })

    it('does not report a requested name when rename failed and ping-peer threw', async () => {
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    throw new Error('socket hang up after hub accepted the remit')
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/archive`)) {
                    throw new Error('must not archive a child that already has the remit')
                }
                throw new Error(`unexpected POST ${url}`)
            },
            patch: () => ({ status: 409, data: { error: 'rename rejected' } }),
            get: (url) => {
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'Untitled', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return {
                        status: 200,
                        data: { messages: [userMessageRow('brief')] }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await spawnPeer({
            directory: '/tmp/project',
            message: 'brief',
            name: 'Peer that was never renamed',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(result.name).toBe(SESSION_ID.slice(0, 8))
        expect(result.name).not.toBe('Peer that was never renamed')
    })

    it('retries a thrown transcript GET and does not archive when verification never succeeds', async () => {
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/archive`)) {
                    throw new Error('must not archive when transcript verification failed')
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'Empty', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    throw new Error('temporary hub disconnect')
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await expect(spawnPeer({
            directory: '/tmp/project',
            message: 'this remit must land',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            waitActiveSecs: 2,
            http: http as never,
            now: () => nowMs,
            sleep: async (ms) => {
                nowMs += ms
            }
        })).rejects.toMatchObject({
            code: 'verify_failed',
            message: expect.stringMatching(new RegExp(`left child running[\\s\\S]*${SESSION_ID}`, 'i'))
        })

        expect(http.post).not.toHaveBeenCalledWith(
            `http://hub.test/api/sessions/${SESSION_ID}/archive`,
            expect.anything(),
            expect.anything()
        )
    })

    it('retries a thrown transcript GET then succeeds when the remit appears', async () => {
        let messageGets = 0
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/archive`)) {
                    throw new Error('must not archive after remit is visible')
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'Recovered', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    messageGets += 1
                    if (messageGets === 1) {
                        throw new Error('temporary hub disconnect')
                    }
                    return {
                        status: 200,
                        data: { messages: [userMessageRow('brief')] }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await spawnPeer({
            directory: '/tmp/project',
            message: 'brief',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            waitActiveSecs: 10,
            http: http as never,
            now: () => nowMs,
            sleep: async (ms) => {
                nowMs += ms
            }
        })

        expect(result.sessionId).toBe(SESSION_ID)
        expect(messageGets).toBeGreaterThan(1)
    })

    it('does not archive when transcript pagination is exhausted while hasMore stays true', async () => {
        // Cap is 40 pages; if every page says hasMore, remit may still exist older.
        let messageGets = 0
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/archive`)) {
                    throw new Error('must not archive when pagination is inconclusive')
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'Busy', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    messageGets += 1
                    return {
                        status: 200,
                        data: {
                            messages: [{
                                content: {
                                    role: 'user',
                                    content: [{ type: 'text', text: 'unrelated noise' }]
                                }
                            }],
                            page: {
                                hasMore: true,
                                nextBeforeAt: 1_000_000 - messageGets,
                                nextBeforeSeq: messageGets
                            }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await expect(spawnPeer({
            directory: '/tmp/project',
            message: 'this remit is buried past the page cap',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            waitActiveSecs: 2,
            http: http as never,
            now: () => nowMs,
            sleep: async (ms) => {
                nowMs += ms
            }
        })).rejects.toMatchObject({ code: 'verify_failed' })

        expect(messageGets).toBeGreaterThanOrEqual(40)
        expect(http.post).not.toHaveBeenCalledWith(
            `http://hub.test/api/sessions/${SESSION_ID}/archive`,
            expect.anything(),
            expect.anything()
        )
    })

    it('finds the remit on an older messages page instead of archiving', async () => {
        const messageGets: Array<Record<string, unknown> | undefined> = []
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/archive`)) {
                    throw new Error('must not archive when remit is on an older page')
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url, config) => {
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'Busy child', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    messageGets.push(config?.params)
                    if (!config?.params?.beforeAt) {
                        return {
                            status: 200,
                            data: {
                                messages: [userMessageRow('later assistant chatter')],
                                page: {
                                    hasMore: true,
                                    nextBeforeAt: 1_700_000_000_000,
                                    nextBeforeSeq: 10
                                }
                            }
                        }
                    }
                    expect(config.params).toMatchObject({
                        beforeAt: 1_700_000_000_000,
                        beforeSeq: 10,
                        limit: 50
                    })
                    return {
                        status: 200,
                        data: {
                            messages: [userMessageRow('do the work')],
                            page: { hasMore: false }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await spawnPeer({
            directory: '/tmp/project',
            message: 'do the work',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            waitActiveSecs: 10,
            http: http as never,
            now: () => nowMs,
            sleep: async (ms) => {
                nowMs += ms
            }
        })

        expect(result.sessionId).toBe(SESSION_ID)
        expect(messageGets.length).toBeGreaterThanOrEqual(2)
    })

    it('fails closed when spawn+send succeed but the session still has no user message', async () => {
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/archive`)) {
                    throw new Error('must not auto-archive on empty remit')
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/sessions') && !url.includes(SESSION_ID)) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'Empty', flavor: 'claude' }
                            }]
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'Empty', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { messages: [] } }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await expect(spawnPeer({
            directory: '/tmp/project',
            message: 'this remit must land',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            waitActiveSecs: 2,
            http: http as never,
            now: () => nowMs,
            sleep: async (ms) => {
                nowMs += ms
            }
        })).rejects.toMatchObject({
            code: 'empty_session',
            message: expect.stringMatching(new RegExp(`left child running[\\s\\S]*${SESSION_ID}`, 'i'))
        })

        expect(http.post).not.toHaveBeenCalledWith(
            `http://hub.test/api/sessions/${SESSION_ID}/archive`,
            expect.anything(),
            expect.anything()
        )
    })

    it('reports verify_failed when transcript becomes unavailable after an empty read', async () => {
        let messageGets = 0
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/archive`)) {
                    throw new Error('must not auto-archive when verify is unavailable')
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'Unread', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    messageGets += 1
                    if (messageGets === 1) {
                        return { status: 200, data: { messages: [] } }
                    }
                    return { status: 503, data: { error: 'hub unavailable' } }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await expect(spawnPeer({
            directory: '/tmp/project',
            message: 'this remit must land',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            waitActiveSecs: 2,
            http: http as never,
            now: () => nowMs,
            sleep: async (ms) => {
                nowMs += ms
            }
        })).rejects.toMatchObject({
            code: 'verify_failed',
            message: expect.stringMatching(/transcript unread/i)
        })

        expect(messageGets).toBeGreaterThanOrEqual(2)
        expect(http.post).not.toHaveBeenCalledWith(
            `http://hub.test/api/sessions/${SESSION_ID}/archive`,
            expect.anything(),
            expect.anything()
        )
    })

    it('applies hub peerSpawnDefaults when explicit args are omitted', async () => {
        let spawnedBody: Record<string, unknown> | undefined
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    spawnedBody = body as Record<string, unknown>
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/hub-settings')) {
                    return {
                        status: 200,
                        data: {
                            sessionSummaryContract: false,
                            peerSpawnDefaults: {
                                agent: 'codex',
                                permissionMode: 'read-only',
                                models: { codex: 'gpt-5' }
                            }
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'Hub defaults', flavor: 'codex' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return {
                        status: 200,
                        data: { messages: [userMessageRow('brief')] }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await spawnPeer({
            directory: '/tmp/project',
            message: 'brief',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(spawnedBody).toMatchObject({
            agent: 'codex',
            permissionMode: 'read-only',
            model: 'gpt-5'
        })
    })

    it('forwards explicit model and effort overrides', async () => {
        let spawnedBody: Record<string, unknown> | undefined
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    spawnedBody = body as Record<string, unknown>
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'Named', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return {
                        status: 200,
                        data: { messages: [userMessageRow('brief')] }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await spawnPeer({
            directory: '/tmp/project',
            message: 'brief',
            agent: 'claude',
            model: 'opus',
            effort: 'high',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(spawnedBody).toMatchObject({
            agent: 'claude',
            model: 'opus',
            effort: 'high'
        })
    })

    it('maps Codex and OpenCode effort overrides to modelReasoningEffort', async () => {
        let spawnedBody: Record<string, unknown> | undefined
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    spawnedBody = body as Record<string, unknown>
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'Named', flavor: 'codex' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return {
                        status: 200,
                        data: { messages: [userMessageRow('brief')] }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await spawnPeer({
            directory: '/tmp/project',
            message: 'brief',
            agent: 'codex',
            effort: 'high',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(spawnedBody).toMatchObject({
            agent: 'codex',
            modelReasoningEffort: 'high'
        })
        expect(spawnedBody).not.toHaveProperty('effort')
    })

    it('passes an explicit permissionMode and does not clone yolo', async () => {
        let spawnedBody: Record<string, unknown> | undefined
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    spawnedBody = body as Record<string, unknown>
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/sessions') && !url.includes(SESSION_ID)) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'Named', flavor: 'claude' }
                            }]
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'Named', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return {
                        status: 200,
                        data: { messages: [userMessageRow('brief')] }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await spawnPeer({
            directory: '/tmp/project',
            message: 'brief',
            permissionMode: 'default',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(spawnedBody).toMatchObject({
            directory: '/tmp/project',
            agent: 'claude',
            sessionType: 'simple',
            permissionMode: 'default',
            model: 'sonnet'
        })
        expect(spawnedBody).not.toHaveProperty('yolo')
    })

    it('does not treat a different user message as a landed remit', async () => {
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/archive`)) {
                    throw new Error('must not auto-archive when remit mismatch')
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'Other', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return {
                        status: 200,
                        data: { messages: [userMessageRow('some other prompt')] }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await expect(spawnPeer({
            directory: '/tmp/project',
            message: 'the actual remit',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            waitActiveSecs: 2,
            http: http as never,
            now: () => nowMs,
            sleep: async (ms) => {
                nowMs += ms
            }
        })).rejects.toMatchObject({ code: 'empty_session' })
    })

    it('forwards an explicit worktree sessionType', async () => {
        let spawnedBody: Record<string, unknown> | undefined
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    spawnedBody = body as Record<string, unknown>
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'WT', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return {
                        status: 200,
                        data: { messages: [userMessageRow('brief')] }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await spawnPeer({
            directory: '/tmp/repo',
            message: 'brief',
            sessionType: 'worktree',
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })
        expect(spawnedBody).toMatchObject({ sessionType: 'worktree' })
    })

    it('stamps a durable Parent chip onto the remit before delivery', async () => {
        const PARENT_ID = '4bd4d2b9-e114-4e03-af4c-03e9e4f7439e'
        let deliveredText = ''
        let spawnedBody: Record<string, unknown> | undefined
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/machines/${MACHINE_ID}/spawn`)) {
                    spawnedBody = body as Record<string, unknown>
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    deliveredText = String((body as { text?: string }).text ?? '')
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith(`/api/sessions/${SESSION_ID}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION_ID,
                                active: true,
                                metadata: { name: 'Child', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return {
                        status: 200,
                        data: {
                            messages: [userMessageRow(deliveredText)]
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await spawnPeer({
            directory: '/tmp/project',
            message: 'Own steps: implement P0',
            parent: {
                sessionId: PARENT_ID,
                name: 'Producer',
                agentSessionId: 'cursor-agent-xyz',
            },
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never,
        })

        expect(deliveredText).toContain(`## Parent`)
        expect(deliveredText).toContain(`[Producer](/sessions/${PARENT_ID})`)
        expect(deliveredText).toContain('agentSessionId: `cursor-agent-xyz`')
        expect(deliveredText).toContain('Own steps: implement P0')
        // The hub groups the new session under the parent from this id.
        expect(spawnedBody?.parentSessionId).toBe(PARENT_ID)
    })

    it('fail-closes in-session spawn when requireParent and parent id is missing', async () => {
        await expect(spawnPeer({
            directory: '/tmp/project',
            message: 'do the work',
            requireParent: true,
            parent: null,
            machineId: MACHINE_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
        })).rejects.toMatchObject({
            code: 'bad_args',
            message: expect.stringMatching(/parent session id/i),
        })
    })

    it('maps exit codes', () => {
        expect(exitCodeForSpawnPeerError(new SpawnPeerError('bad_args', 'x'))).toBe(2)
        expect(exitCodeForSpawnPeerError(new SpawnPeerError('spawn_failed', 'x'))).toBe(3)
        expect(exitCodeForSpawnPeerError(new SpawnPeerError('empty_session', 'x'))).toBe(4)
        expect(exitCodeForSpawnPeerError(new SpawnPeerError('verify_failed', 'x'))).toBe(4)
        expect(exitCodeForSpawnPeerError(new SpawnPeerError('send_failed', 'x'))).toBe(4)
    })

    it('preserves Windows absolute directory when spawning from a POSIX caller', async () => {
        const REMOTE_ID = '5f5a87e8-25b2-4732-ba4c-aba95f695bd7'
        const LOCAL_ID = 'local-machine-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
        let spawnedBody: Record<string, unknown> | undefined
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (typeof url === 'string' && url.includes('/api/machines/') && url.endsWith('/spawn')) {
                    spawnedBody = body as Record<string, unknown>
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/machines')) {
                    return {
                        status: 200,
                        data: {
                            machines: [{
                                id: REMOTE_ID,
                                metadata: { host: 'teemo' },
                            }],
                        },
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { messages: [userMessageRow('do the work')] } }
                }
                if (url.includes('/api/sessions')) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{ id: SESSION_ID, active: true, metadata: { flavor: 'claude' } }],
                            session: { id: SESSION_ID, active: true, metadata: { flavor: 'claude' } },
                        },
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            },
        })

        await spawnPeer({
            directory: 'C:\\repo',
            message: 'do the work',
            machine: 'teemo',
            localMachineId: LOCAL_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never,
            hubPeerSpawnDefaults: null,
        })

        expect(spawnedBody?.directory).toBe('C:\\repo')
        // Caller cwd must not prefix the Windows root (the bug this guards).
        expect(String(spawnedBody?.directory)).not.toContain(resolve('.'))
    })

    it('resolves machine hostname via GET /api/machines and spawns there', async () => {
        const REMOTE_ID = '5f5a87e8-25b2-4732-ba4c-aba95f695bd7'
        const LOCAL_ID = 'local-machine-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
        let spawnedUrl = ''
        const progress: string[] = []
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (typeof url === 'string' && url.includes('/api/machines/') && url.endsWith('/spawn')) {
                    spawnedUrl = url
                    return { status: 200, data: { type: 'success', sessionId: SESSION_ID } }
                }
                if (url.endsWith(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url} body=${JSON.stringify(body)}`)
            },
            get: (url) => {
                if (url.endsWith('/api/machines')) {
                    return {
                        status: 200,
                        data: {
                            machines: [
                                { id: REMOTE_ID, metadata: { host: 'oos-llm-lab' } },
                                { id: LOCAL_ID, metadata: { host: 'oos-linux' } },
                            ]
                        }
                    }
                }
                if (url.includes(`/api/sessions/${SESSION_ID}/messages`)) {
                    return { status: 200, data: { messages: [userMessageRow('do the work')] } }
                }
                if (url.includes('/api/sessions')) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{ id: SESSION_ID, active: true, metadata: { flavor: 'claude' } }],
                            session: { id: SESSION_ID, active: true, metadata: { flavor: 'claude' } }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await spawnPeer({
            directory: '/does/not/exist/on/this/host',
            message: 'do the work',
            machine: 'oos-llm-lab',
            localMachineId: LOCAL_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never,
            hubPeerSpawnDefaults: null,
            onProgress: (line) => progress.push(line),
        })

        expect(spawnedUrl).toContain(`/api/machines/${REMOTE_ID}/spawn`)
        expect(progress.some((line) => line.includes('cross-machine spawn'))).toBe(true)
        expect(http.get).toHaveBeenCalledWith(
            'http://hub.test/api/machines',
            expect.objectContaining({ headers: expect.any(Object) })
        )
    })

    it('rejects unknown machine hostnames before spawn', async () => {
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                throw new Error(`spawn must not run; unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/machines')) {
                    return { status: 200, data: { machines: [] } }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await expect(spawnPeer({
            directory: '/tmp/project',
            message: 'do the work',
            machine: 'no-such-host',
            localMachineId: 'local-1',
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never,
            hubPeerSpawnDefaults: null,
        })).rejects.toMatchObject({
            code: 'bad_args',
            message: expect.stringMatching(/no hub machine matched/i),
        })
    })

    it('rejects ambiguous machine hostnames before spawn', async () => {
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                throw new Error(`spawn must not run; unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/machines')) {
                    return {
                        status: 200,
                        data: {
                            machines: [
                                { id: 'id-a', metadata: { host: 'dup-lab' } },
                                { id: 'id-b', metadata: { name: 'dup-lab' } },
                            ]
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await expect(spawnPeer({
            directory: '/tmp/project',
            message: 'do the work',
            machine: 'dup-lab',
            localMachineId: 'local-1',
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never,
            hubPeerSpawnDefaults: null,
        })).rejects.toMatchObject({
            code: 'ambiguous',
            message: expect.stringMatching(/matches 2 online runners/i),
        })
    })

    it('requires a local directory when targeting this machine', async () => {
        const LOCAL_ID = 'local-only-machine'
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                throw new Error(`spawn must not run; unexpected POST ${url}`)
            }
        })

        await expect(spawnPeer({
            directory: '/definitely/missing/spawn-peer-dir-1931',
            message: 'do the work',
            machineId: LOCAL_ID,
            localMachineId: LOCAL_ID,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never,
            hubPeerSpawnDefaults: null,
        })).rejects.toMatchObject({
            code: 'bad_args',
            message: expect.stringMatching(/directory not found on this host/i),
        })
    })
})
