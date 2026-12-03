import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { Hono } from 'hono'
import type { SyncEngine } from '../../sync/syncEngine'
import { createConfiguration, getConfiguration, resetConfigurationForTests } from '../../configuration'
import { writeAutoBridgeTransientModelErrorsEnabled } from '../../config/autoBridgeTransientModelErrors'
import { writeDisablePeerToolsEnabled, writePeerToolsBotsOnlyEnabled } from '../../config/disablePeerTools'
import { createCliRoutes } from './cli'
import { SessionIdentityConflictError } from '../../store/sessions'

function createApp(engine: Partial<SyncEngine>) {
    const app = new Hono()
    // Every session bootstrap asks which bot, if any, the session is the home chat of.
    const withBots = { botService: { botIdForHomeChat: () => undefined }, ...engine }
    app.route('/cli', createCliRoutes(() => withBots as SyncEngine))
    return app
}

function authHeaders() {
    return {
        authorization: 'Bearer test-token'
    }
}

let homeDir = ''
let previousHapiHome: string | undefined

// Actions runners under a full hub suite occasionally exceed bun's default 5s
// hook budget during createConfiguration (seen as an unnamed
// beforeEach/afterEach timeout). Give setup headroom — tiann/hapi#2514.
beforeAll(async () => {
    previousHapiHome = process.env.HAPI_HOME
    homeDir = mkdtempSync(join(tmpdir(), 'hapi-cli-test-'))
    process.env.HAPI_HOME = homeDir
    resetConfigurationForTests()
    const config = await createConfiguration()
    config._setCliApiToken('test-token', 'env', false)
    await config.setGithubPrAwareness(true)
}, 30_000)

afterAll(() => {
    if (previousHapiHome === undefined) delete process.env.HAPI_HOME
    else process.env.HAPI_HOME = previousHapiHome
    if (homeDir) {
        resetConfigurationForTests(homeDir)
        rmSync(homeDir, { recursive: true, force: true })
    }
})

describe('cli shutdown preparation', () => {
    function fixture(machineId = 'machine-1') {
        let calls = 0
        let fail = false
        const app = createApp({
            resolveSessionAccess: (_id: string, namespace: string) => namespace === 'default'
                ? { ok: true, sessionId: 'session-1', session: { metadata: { machineId } } }
                : { ok: false, reason: 'access-denied' },
            prepareOpenCodeSessionStop: async () => { calls++; if (fail) throw new Error('offline'); return 'ready' }
        } as never)
        const request = (runner: string, token = 'test-token') => app.request('/cli/sessions/session-1/prepare-stop', {
            method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ machineId: runner, pid: 123, processStartMarker: 'gen-a',
                preparationLease: { id: 'fixture', expiresAt: 123456 } })
        })
        return { request, calls: () => calls, offline: () => { fail = true } }
    }

    it('requires the same namespace and runner machine before requesting shutdown', async () => {
        const f = fixture()
        expect((await f.request('machine-1', 'test-token:other')).status).toBe(403)
        expect((await f.request('machine-2')).status).toBe(403)
        expect(f.calls()).toBe(0)
        const response = await f.request('machine-1')
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ status: 'ready', preparationLease: { id: 'fixture', expiresAt: 123456 } })
        expect(f.calls()).toBe(1)
    })

    it('returns an unconfirmed failure when the OpenCode drain cannot be acknowledged', async () => {
        const f = fixture()
        f.offline()
        expect((await f.request('machine-1')).status).toBe(503)
    })
})

describe('cli resume routes', () => {
    it('returns local resumable sessions', async () => {
        const app = createApp({
            listLocalResumableSessions: () => [{
                sessionId: 'session-1',
                flavor: 'codex',
                directory: '/tmp/project',
                machineId: 'machine-1',
                active: false,
                thinking: false,
                controlledByUser: false,
                agentSessionId: 'codex-thread-1',
                updatedAt: 123
            }]
        } as never)

        const response = await app.request('/cli/sessions/resumable?machineId=machine-1', {
            headers: authHeaders()
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            sessions: [{
                sessionId: 'session-1',
                flavor: 'codex',
                directory: '/tmp/project',
                machineId: 'machine-1',
                active: false,
                thinking: false,
                controlledByUser: false,
                agentSessionId: 'codex-thread-1',
                updatedAt: 123
            }]
        })
    })

    it('returns a local resume target', async () => {
        const app = createApp({
            resolveLocalResumeTarget: () => ({
                type: 'success',
                target: {
                    sessionId: 'session-1',
                    flavor: 'claude',
                    directory: '/tmp/project',
                    machineId: 'machine-1',
                    active: false,
                    thinking: false,
                    controlledByUser: false,
                    agentSessionId: '11111111-1111-4111-8111-111111111111'
                }
            })
        } as never)

        const response = await app.request('/cli/sessions/session-1/resume-target', {
            headers: authHeaders()
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            target: {
                sessionId: 'session-1',
                flavor: 'claude',
                directory: '/tmp/project',
                machineId: 'machine-1',
                active: false,
                thinking: false,
                controlledByUser: false,
                agentSessionId: '11111111-1111-4111-8111-111111111111'
            }
        })
    })

    it('looks up the HAPI session that owns a Claude session id', async () => {
        const calls: unknown[] = []
        const app = createApp({
            resolveLocalResumeTargetByAgentSessionId: (agentSessionId: string, namespace: string, opts?: { machineId?: string }) => {
                calls.push({ agentSessionId, namespace, opts })
                return {
                    type: 'success',
                    historical: true,
                    target: {
                        sessionId: 'session-1',
                        flavor: 'claude',
                        directory: '/tmp/project',
                        machineId: 'machine-1',
                        active: false,
                        thinking: false,
                        controlledByUser: false,
                        agentSessionId: 'claude-current'
                    }
                }
            }
        } as never)

        const response = await app.request(
            '/cli/sessions/resume-target-by-agent?flavor=claude&agentSessionId=claude-old&machineId=machine-1',
            { headers: authHeaders() }
        )

        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({
            historical: true,
            target: { sessionId: 'session-1', agentSessionId: 'claude-current' }
        })
        expect(calls).toEqual([{ agentSessionId: 'claude-old', namespace: 'default', opts: { machineId: 'machine-1' } }])
    })

    it('rejects by-agent lookups for unsupported flavors or a missing id', async () => {
        const app = createApp({} as never)
        for (const query of ['flavor=codex&agentSessionId=x', 'flavor=claude', 'agentSessionId=x']) {
            const response = await app.request(`/cli/sessions/resume-target-by-agent?${query}`, {
                headers: authHeaders()
            })
            expect(response.status).toBe(400)
        }
    })

    it('prepares a session for local resume and maps errors to status codes', async () => {
        const results: Record<string, unknown> = {
            revive: { type: 'success', revived: true },
            active: { type: 'error', message: 'Session is active', code: 'session_active' },
            missing: { type: 'error', message: 'Session not found', code: 'session_not_found' }
        }
        const app = createApp({
            prepareLocalResume: async (sessionId: string) => results[sessionId]
        } as never)

        const ok = await app.request('/cli/sessions/revive/prepare-local-resume', { method: 'POST', headers: authHeaders() })
        expect(ok.status).toBe(200)
        expect(await ok.json()).toEqual({ ok: true, revived: true })

        const active = await app.request('/cli/sessions/active/prepare-local-resume', { method: 'POST', headers: authHeaders() })
        expect(active.status).toBe(409)
        const missing = await app.request('/cli/sessions/missing/prepare-local-resume', { method: 'POST', headers: authHeaders() })
        expect(missing.status).toBe(404)
    })

    it('follows merged-away session redirects for CLI lookups', async () => {
        const calls: unknown[] = []
        const app = createApp({
            resolveSessionAccess: (sessionId: string, namespace: string, opts?: { followRedirects?: boolean }) => {
                calls.push({ sessionId, namespace, opts })
                return { ok: false, reason: 'not-found' }
            }
        } as never)

        const response = await app.request('/cli/sessions/merged-away', { headers: authHeaders() })

        expect(response.status).toBe(404)
        expect(calls).toEqual([{ sessionId: 'merged-away', namespace: 'default', opts: { followRedirects: true } }])
    })

    it('returns handoff errors with status codes', async () => {
        const app = createApp({
            handoffSessionToLocal: async () => ({
                type: 'error',
                message: 'Session is already controlled by a local terminal',
                code: 'already_local'
            })
        } as never)

        const response = await app.request('/cli/sessions/session-1/handoff-local', {
            method: 'POST',
            headers: authHeaders()
        })

        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
            error: 'Session is already controlled by a local terminal',
            code: 'already_local'
        })
    })
})

describe('cli OpenCode clear route', () => {
    it.each(['confirm-cleanup', 'abort'] as const)('maps transient %s persistence failure to retryable 500', async (action) => {
        const failure = mock(() => ({
            type: 'error' as const,
            code: 'replacement_link_failed' as const,
            message: 'metadata write failed'
        }))
        const app = createApp(action === 'confirm-cleanup'
            ? { confirmOpenCodeClearCleanup: failure } as never
            : { abortOpenCodeClearSession: failure } as never)
        const response = await app.request(`/cli/sessions/source-session/clear-opencode/${action}`, {
            method: 'POST', headers: authHeaders(), body: JSON.stringify({ replacementSessionId: 'reserved-session' })
        })
        expect(response.status).toBe(500)
        expect(await response.json()).toMatchObject({ code: 'replacement_link_failed' })
        expect(failure).toHaveBeenCalledWith('source-session', 'default', 'reserved-session')
    })

    it.each(['confirm-cleanup', 'abort'] as const)('requires reservation identity for %s', async (action) => {
        const app = createApp({} as never)
        const response = await app.request(`/cli/sessions/source-session/clear-opencode/${action}`, {
            method: 'POST', headers: authHeaders(), body: '{}'
        })
        expect(response.status).toBe(400)
    })

    it('durably reserves through the namespace-scoped engine route', async () => {
        const reserveOpenCodeClearSession = mock(() => ({ type: 'success' as const, sessionId: 'reserved-session' }))
        const app = createApp({ reserveOpenCodeClearSession } as never)
        const response = await app.request('/cli/sessions/source-session/clear-opencode/reserve', {
            method: 'POST', headers: authHeaders()
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true, sessionId: 'reserved-session' })
        expect(reserveOpenCodeClearSession).toHaveBeenCalledWith('source-session', 'default')
    })

    it('orchestrates a fresh session only through the namespace-scoped engine route', async () => {
        const clearOpenCodeSession = mock(async () => ({ type: 'success' as const, sessionId: 'fresh-opencode-session' }))
        const app = createApp({ clearOpenCodeSession } as never)

        const response = await app.request('/cli/sessions/source-session/clear-opencode', {
            method: 'POST',
            headers: authHeaders()
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true, sessionId: 'fresh-opencode-session' })
        expect(clearOpenCodeSession).toHaveBeenCalledWith('source-session', 'default')
    })

    it('does not turn an active or wrong-flavor source into a new session', async () => {
        const app = createApp({
            clearOpenCodeSession: async () => ({
                type: 'error' as const,
                code: 'clear_unavailable' as const,
                message: 'Session must be an archived OpenCode clear source'
            })
        } as never)

        const response = await app.request('/cli/sessions/source-session/clear-opencode', {
            method: 'POST',
            headers: authHeaders()
        })

        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
            error: 'Session must be an archived OpenCode clear source',
            code: 'clear_unavailable'
        })
    })
})

describe('cli lazy session creation', () => {
    const sessionId = '11111111-1111-4111-8111-111111111111'

    it('creates the machine and requested session identity in one request', async () => {
        const getOrCreateMachine = mock(() => ({ id: 'machine-1' }))
        const getOrCreateSession = mock(() => ({ id: sessionId }))
        const app = createApp({
            getMachine: () => null,
            getOrCreateMachine,
            getOrCreateSession
        } as never)

        const response = await app.request('/cli/sessions', {
            method: 'POST',
            headers: {
                ...authHeaders(),
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                id: sessionId,
                tag: 'lazy-tag',
                metadata: { path: '/tmp/project' },
                agentState: { controlledByUser: true },
                machine: {
                    id: 'machine-1',
                    metadata: { host: 'localhost' }
                }
            })
        })

        expect(response.status).toBe(200)
        expect(getOrCreateMachine).toHaveBeenCalledWith(
            'machine-1',
            { host: 'localhost' },
            null,
            'default'
        )
        expect(getOrCreateSession).toHaveBeenCalledWith(
            'lazy-tag',
            { path: '/tmp/project' },
            { controlledByUser: true },
            'default',
            undefined,
            undefined,
            undefined,
            sessionId
        )
    })

    it('rejects session create with invalid metadata.externalRefs when awareness is enabled', async () => {
        const getOrCreateSession = mock(() => ({ id: sessionId }))
        const app = createApp({
            getOrCreateSession
        } as never)

        const response = await app.request('/cli/sessions', {
            method: 'POST',
            headers: {
                ...authHeaders(),
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                id: sessionId,
                tag: 'lazy-tag',
                metadata: {
                    path: '/tmp/project',
                    externalRefs: [
                        {
                            kind: 'github_pr',
                            repo: 'tiann/hapi',
                            number: 1,
                            url: 'https://github.com/tiann/hapi/pull/1',
                            role: 'primary'
                        },
                        {
                            kind: 'github_pr',
                            repo: 'tiann/hapi',
                            number: 2,
                            url: 'https://github.com/tiann/hapi/pull/2',
                            role: 'primary'
                        }
                    ]
                }
            })
        })

        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({ error: 'Invalid metadata.externalRefs' })
        expect(getOrCreateSession).not.toHaveBeenCalled()
    })

    it('rejects session create with malformed metadata.waiting (#2616)', async () => {
        const getOrCreateSession = mock(() => ({ id: sessionId }))
        const app = createApp({
            getOrCreateSession
        } as never)

        const response = await app.request('/cli/sessions', {
            method: 'POST',
            headers: {
                ...authHeaders(),
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                id: sessionId,
                tag: 'lazy-tag',
                metadata: {
                    path: '/tmp/project',
                    waiting: { reason: 'watch CI' }
                }
            })
        })

        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({ error: 'Invalid metadata.waiting' })
        expect(getOrCreateSession).not.toHaveBeenCalled()
    })

    it('rejects session adopt with malformed metadata.waiting (#2616)', async () => {
        const adoptPreallocatedSession = mock(() => ({ id: sessionId }))
        const app = createApp({
            adoptPreallocatedSession
        } as never)

        const response = await app.request('/cli/sessions', {
            method: 'POST',
            headers: {
                ...authHeaders(),
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                id: sessionId,
                adopt: true,
                tag: 'adopt-tag',
                metadata: {
                    path: '/tmp/project',
                    waiting: { reason: 'missing since' }
                }
            })
        })

        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({ error: 'Invalid metadata.waiting' })
        expect(adoptPreallocatedSession).not.toHaveBeenCalled()
    })

    it.each([
        ['create', false],
        ['adopt', true],
    ] as const)('drops a CLI-supplied group leader on session %s', async (_name, adopt) => {
        const received: unknown[] = []
        const capture = mock((...args: unknown[]) => {
            received.push(args.find(arg => arg && typeof arg === 'object' && 'path' in arg))
            return { id: sessionId }
        })
        const app = createApp({
            getOrCreateSession: capture,
            adoptPreallocatedSession: capture
        } as never)

        const response = await app.request('/cli/sessions', {
            method: 'POST',
            headers: { ...authHeaders(), 'content-type': 'application/json' },
            body: JSON.stringify({
                id: sessionId,
                ...(adopt ? { adopt: true } : {}),
                tag: 'group-tag',
                metadata: { path: '/tmp/project', host: 'h', groupLeaderId: 'forged-leader' }
            })
        })

        expect(response.status).toBe(200)
        expect(received).toEqual([{ path: '/tmp/project', host: 'h' }])
    })

    it('rejects an embedded machine owned by another namespace', async () => {
        const getOrCreateMachine = mock(() => ({ id: 'machine-1' }))
        const getOrCreateSession = mock(() => ({ id: sessionId }))
        const app = createApp({
            getMachine: () => ({ id: 'machine-1', namespace: 'other' }),
            getOrCreateMachine,
            getOrCreateSession
        } as never)

        const response = await app.request('/cli/sessions', {
            method: 'POST',
            headers: {
                ...authHeaders(),
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                id: sessionId,
                tag: 'lazy-tag',
                metadata: {},
                machine: { id: 'machine-1', metadata: {} }
            })
        })

        expect(response.status).toBe(403)
        expect(getOrCreateMachine).not.toHaveBeenCalled()
        expect(getOrCreateSession).not.toHaveBeenCalled()
    })

    it('returns 409 for a requested identity conflict', async () => {
        const app = createApp({
            getOrCreateSession: () => {
                throw new SessionIdentityConflictError('Session tag is already bound to a different id')
            }
        })

        const response = await app.request('/cli/sessions', {
            method: 'POST',
            headers: {
                ...authHeaders(),
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                id: sessionId,
                tag: 'lazy-tag',
                metadata: {}
            })
        })

        expect(response.status).toBe(409)
    })
})

describe('cli features and external-refs read', () => {
    it('returns githubPrAwareness for CLI token auth', async () => {
        const app = createApp({} as never)
        const response = await app.request('/cli/features', { headers: authHeaders() })
        expect(response.status).toBe(200)
        const body = await response.json() as { githubPrAwareness: { enabled: boolean; source: string } }
        expect(body.githubPrAwareness).toMatchObject({
            enabled: expect.any(Boolean),
            source: expect.any(String)
        })
    })
})

describe('cli autoBridgeTransientModelErrors namespace gate', () => {
    afterEach(async () => {
        await writeAutoBridgeTransientModelErrorsEnabled(getConfiguration().dataDir, false)
    }, 30_000)

    it('returns hub auto-bridge only for the default namespace', async () => {
        await writeAutoBridgeTransientModelErrorsEnabled(getConfiguration().dataDir, true)
        const sessionId = '22222222-2222-4222-8222-222222222222'
        const app = createApp({
            getOrCreateSession: () => ({ id: sessionId }),
            resolveSessionAccess: () => ({
                ok: true,
                session: { id: sessionId },
                sessionId
            })
        } as never)

        const defaultCreate = await app.request('/cli/sessions', {
            method: 'POST',
            headers: {
                ...authHeaders(),
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                id: sessionId,
                tag: 'auto-bridge-default',
                metadata: {}
            })
        })
        expect(defaultCreate.status).toBe(200)
        const defaultBody = await defaultCreate.json() as { autoBridgeTransientModelErrors?: boolean }
        expect(defaultBody.autoBridgeTransientModelErrors).toBe(true)

        const tenantCreate = await app.request('/cli/sessions', {
            method: 'POST',
            headers: {
                authorization: 'Bearer test-token:tenant-a',
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                id: sessionId,
                tag: 'auto-bridge-tenant',
                metadata: {}
            })
        })
        expect(tenantCreate.status).toBe(200)
        const tenantCreateBody = await tenantCreate.json() as { autoBridgeTransientModelErrors?: boolean }
        expect(tenantCreateBody.autoBridgeTransientModelErrors).toBe(false)

        const tenantGet = await app.request(`/cli/sessions/${sessionId}`, {
            headers: { authorization: 'Bearer test-token:tenant-a' }
        })
        expect(tenantGet.status).toBe(200)
        const tenantGetBody = await tenantGet.json() as { autoBridgeTransientModelErrors?: boolean }
        expect(tenantGetBody.autoBridgeTransientModelErrors).toBe(false)
    })
})

describe('cli HTTP gzip compression', () => {
    it('compresses large /cli responses with gzip and honors q=0 refusal', async () => {
        const sessionId = '33333333-3333-4333-8333-333333333333'
        const messages = Array.from({ length: 40 }, (_, index) => ({
            id: `msg-${index + 1}`,
            sessionId,
            seq: index + 1,
            localId: `local-${index + 1}`,
            createdAt: 1_700_000_000_000 + index,
            invokedAt: 1_700_000_000_000 + index,
            content: { role: 'assistant', content: { type: 'text', text: `Repeated backfill payload line ${index} `.repeat(6) } }
        }))
        const app = createApp({
            resolveSessionAccess: () => ({
                ok: true,
                session: { id: sessionId },
                sessionId
            }),
            getDeliverableMessagesAfter: () => messages
        } as never)

        const gzipRes = await app.request(`/cli/sessions/${sessionId}/messages?afterSeq=0`, {
            headers: {
                ...authHeaders(),
                'accept-encoding': 'gzip'
            }
        })
        expect(gzipRes.status).toBe(200)
        expect(gzipRes.headers.get('content-encoding')).toBe('gzip')
        expect(gzipRes.headers.get('vary')).toContain('Accept-Encoding')
        const compressedBytes = new Uint8Array(await gzipRes.arrayBuffer())
        const decompressed = gunzipSync(compressedBytes).toString('utf8')
        expect(JSON.parse(decompressed)).toEqual({ messages })
        expect(compressedBytes.byteLength).toBeLessThan(Buffer.byteLength(decompressed, 'utf8') / 2)

        const refusedRes = await app.request(`/cli/sessions/${sessionId}/messages?afterSeq=0`, {
            headers: {
                ...authHeaders(),
                'accept-encoding': 'gzip;q=0'
            }
        })
        expect(refusedRes.status).toBe(200)
        expect(refusedRes.headers.get('content-encoding')).toBeNull()
        expect(refusedRes.headers.get('vary')).toContain('Accept-Encoding')
        expect(await refusedRes.json()).toEqual({ messages })
    })
})

describe('cli session bootstrap: bot home chat identity', () => {
    async function bootstrap(botIdForHomeChat: (sessionId: string) => string | undefined) {
        const sessionId = '33333333-3333-4333-8333-333333333333'
        const app = createApp({
            botService: { botIdForHomeChat },
            getMachine: () => null,
            getOrCreateMachine: () => ({ id: 'machine-1' }),
            getOrCreateSession: () => ({ id: sessionId })
        } as never)
        const response = await app.request('/cli/sessions', {
            method: 'POST',
            headers: { ...authHeaders(), 'content-type': 'application/json' },
            body: JSON.stringify({
                id: sessionId,
                tag: 'bootstrap-tag',
                metadata: { path: '/tmp/project' },
                agentState: { controlledByUser: true },
                machine: { id: 'machine-1', metadata: { host: 'localhost' } }
            })
        })
        expect(response.status).toBe(200)
        return await response.json() as { botId?: string }
    }

    it('names the bot only for its home chat', async () => {
        expect(await bootstrap((sessionId) => (sessionId.startsWith('3333') ? 'bot-1' : undefined)))
            .toMatchObject({ botId: 'bot-1' })
        expect((await bootstrap(() => undefined)).botId).toBeUndefined()
    })
})

describe('cli session bootstrap: disablePeerTools', () => {
    afterEach(async () => {
        await writeDisablePeerToolsEnabled(getConfiguration().dataDir, false)
    }, 30_000)

    it('returns disablePeerTools on both POST /cli/sessions and GET /cli/sessions/:id', async () => {
        const sessionId = '33333333-3333-4333-8333-333333333333'
        const app = createApp({
            getMachine: () => null,
            getOrCreateMachine: () => ({ id: 'machine-1' }),
            getOrCreateSession: () => ({ id: sessionId }),
            resolveSessionAccess: () => ({
                ok: true,
                session: { id: sessionId },
                sessionId
            })
        } as never)

        const defaultCreate = await app.request('/cli/sessions', {
            method: 'POST',
            headers: { ...authHeaders(), 'content-type': 'application/json' },
            body: JSON.stringify({
                id: sessionId,
                tag: 'bootstrap-tag',
                metadata: { path: '/tmp/project' },
                agentState: { controlledByUser: true },
                machine: { id: 'machine-1', metadata: { host: 'localhost' } }
            })
        })
        expect(defaultCreate.status).toBe(200)
        expect((await defaultCreate.json() as { disablePeerTools?: boolean }).disablePeerTools).toBe(false)

        await writeDisablePeerToolsEnabled(getConfiguration().dataDir, true)

        const disabledCreate = await app.request('/cli/sessions', {
            method: 'POST',
            headers: { ...authHeaders(), 'content-type': 'application/json' },
            body: JSON.stringify({
                id: sessionId,
                tag: 'bootstrap-tag',
                metadata: { path: '/tmp/project' },
                agentState: { controlledByUser: true },
                machine: { id: 'machine-1', metadata: { host: 'localhost' } }
            })
        })
        expect(disabledCreate.status).toBe(200)
        expect((await disabledCreate.json() as { disablePeerTools?: boolean }).disablePeerTools).toBe(true)

        const disabledGet = await app.request(`/cli/sessions/${sessionId}`, {
            headers: authHeaders()
        })
        expect(disabledGet.status).toBe(200)
        expect((await disabledGet.json() as { disablePeerTools?: boolean }).disablePeerTools).toBe(true)
    })
})

describe('cli session bootstrap: peer tools for bots only', () => {
    afterEach(async () => {
        await writePeerToolsBotsOnlyEnabled(getConfiguration().dataDir, false)
        await writeDisablePeerToolsEnabled(getConfiguration().dataDir, false)
    }, 30_000)

    type Bootstrap = { disablePeerTools?: boolean; botId?: string }

    /** What a session is told at its start (POST) and at a later fetch (GET). */
    async function bootstrap(isHomeChat: boolean): Promise<{ create: Bootstrap; get: Bootstrap }> {
        const sessionId = '44444444-4444-4444-8444-444444444444'
        const app = createApp({
            botService: { botIdForHomeChat: (id: string) => (isHomeChat && id === sessionId ? 'bot-1' : undefined) },
            getMachine: () => null,
            getOrCreateMachine: () => ({ id: 'machine-1' }),
            getOrCreateSession: () => ({ id: sessionId }),
            resolveSessionAccess: () => ({ ok: true, session: { id: sessionId }, sessionId })
        } as never)
        const create = await app.request('/cli/sessions', {
            method: 'POST',
            headers: { ...authHeaders(), 'content-type': 'application/json' },
            body: JSON.stringify({
                tag: 'bootstrap-tag',
                metadata: { path: '/tmp/project' },
                agentState: { controlledByUser: true },
                machine: { id: 'machine-1', metadata: { host: 'localhost' } }
            })
        })
        expect(create.status).toBe(200)
        const get = await app.request(`/cli/sessions/${sessionId}`, { headers: authHeaders() })
        expect(get.status).toBe(200)
        return { create: await create.json() as Bootstrap, get: await get.json() as Bootstrap }
    }

    it('spares the home chat of a bot, and only when asked', async () => {
        await writeDisablePeerToolsEnabled(getConfiguration().dataDir, true)

        // Off for everyone, a bot's home chat included.
        const home = await bootstrap(true)
        expect(home.create).toMatchObject({ disablePeerTools: true, botId: 'bot-1' })
        expect(home.get).toMatchObject({ disablePeerTools: true, botId: 'bot-1' })

        await writePeerToolsBotsOnlyEnabled(getConfiguration().dataDir, true)

        const exempt = await bootstrap(true)
        expect(exempt.create).toMatchObject({ disablePeerTools: false, botId: 'bot-1' })
        expect(exempt.get).toMatchObject({ disablePeerTools: false, botId: 'bot-1' })
        // Every other session stays without the tools.
        const ordinary = await bootstrap(false)
        expect(ordinary.create).toMatchObject({ disablePeerTools: true })
        expect(ordinary.get).toMatchObject({ disablePeerTools: true })
        expect(ordinary.create).not.toHaveProperty('botId')

        // With the tools on for everyone, the exemption changes nothing.
        await writeDisablePeerToolsEnabled(getConfiguration().dataDir, false)
        const everyone = await bootstrap(false)
        expect(everyone.create).toMatchObject({ disablePeerTools: false })
        expect(everyone.get).toMatchObject({ disablePeerTools: false })
    })
})
