import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test'
import { gunzipSync } from 'node:zlib'
import { Hono } from 'hono'
import type { SyncEngine } from '../../sync/syncEngine'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeAutoBridgeTransientModelErrorsEnabled } from '../../config/autoBridgeTransientModelErrors'
import { createCliRoutes } from './cli'
import { SessionIdentityConflictError } from '../../store/sessions'

function createApp(engine: Partial<SyncEngine>) {
    const app = new Hono()
    app.route('/cli', createCliRoutes(() => engine as SyncEngine, () => ({
        cliApiToken: 'test-token', dataDir, githubPrAwareness: true, sources: { githubPrAwareness: 'file' }
    })))
    return app
}

function authHeaders() {
    return {
        authorization: 'Bearer test-token'
    }
}

let dataDir: string
beforeAll(async () => { dataDir = await mkdtemp(join(tmpdir(), 'hapi-cli-routes-')) }, 30_000)
afterAll(async () => { await rm(dataDir, { recursive: true, force: true }) }, 30_000)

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

    it('strips lifecycleState=archived from POST /cli/sessions create (#2839)', async () => {
        const getOrCreateSession = mock(() => ({ id: sessionId }))
        const app = createApp({
            getOrCreateSession,
        } as never)

        const response = await app.request('/cli/sessions', {
            method: 'POST',
            headers: {
                ...authHeaders(),
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                id: sessionId,
                tag: 'archive-smuggle',
                metadata: {
                    path: '/tmp/project',
                    lifecycleState: 'archived',
                    archivedBy: 'cli',
                    archiveReason: 'smuggled',
                    lifecycleStateSince: 1,
                },
            }),
        })

        expect(response.status).toBe(200)
        expect(getOrCreateSession).toHaveBeenCalledWith(
            'archive-smuggle',
            { path: '/tmp/project' },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            sessionId,
        )
    })

    it('retains running lifecycle metadata on POST /cli/sessions create (#2839)', async () => {
        const getOrCreateSession = mock(() => ({ id: sessionId }))
        const app = createApp({
            getOrCreateSession,
        } as never)

        const response = await app.request('/cli/sessions', {
            method: 'POST',
            headers: {
                ...authHeaders(),
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                id: sessionId,
                tag: 'running-keep',
                metadata: {
                    path: '/tmp/project',
                    lifecycleState: 'running',
                    lifecycleStateSince: 1_700_000_000_000,
                },
            }),
        })

        expect(response.status).toBe(200)
        expect(getOrCreateSession).toHaveBeenCalledWith(
            'running-keep',
            {
                path: '/tmp/project',
                lifecycleState: 'running',
                lifecycleStateSince: 1_700_000_000_000,
            },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            sessionId,
        )
    })

    it('passes adopt lifecycle metadata through for store sanitiser (#2839)', async () => {
        const adoptPreallocatedSession = mock(() => ({ id: sessionId }))
        const app = createApp({
            adoptPreallocatedSession,
        } as never)

        const response = await app.request('/cli/sessions', {
            method: 'POST',
            headers: {
                ...authHeaders(),
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                id: sessionId,
                tag: 'adopt-smuggle',
                adopt: true,
                metadata: {
                    path: '/tmp/project',
                    lifecycleState: 'archived',
                    archivedBy: 'cli',
                    archiveReason: 'smuggled',
                    lifecycleStateSince: 1,
                },
            }),
        })

        expect(response.status).toBe(200)
        expect(adoptPreallocatedSession).toHaveBeenCalledWith(
            sessionId,
            'adopt-smuggle',
            {
                path: '/tmp/project',
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'smuggled',
                lifecycleStateSince: 1,
            },
            null,
            'default',
            undefined,
            undefined,
            undefined,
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
        await writeAutoBridgeTransientModelErrorsEnabled(dataDir, false)
    }, 30_000)

    it('returns hub auto-bridge only for the default namespace', async () => {
        await writeAutoBridgeTransientModelErrorsEnabled(dataDir, true)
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

describe('POST /cli/sessions/:id/peer-messages', () => {
    const sourceId = '6212dae5-8a60-4284-b7a5-c09aa3571ce4'
    const targetId = '05d9f0f2-9273-4137-933c-07459a1146a2'

    it('attributes peer delivery from the path source session id', async () => {
        const sentMessages: Array<{ sessionId: string; payload: unknown }> = []
        const app = createApp({
            resolveSessionAccess: (id: string, _namespace: string) => {
                if (id === sourceId) {
                    return {
                        ok: true as const,
                        sessionId: sourceId,
                        session: { id: sourceId, active: true, metadata: { name: 'Orchestrator' } }
                    }
                }
                if (id === targetId) {
                    return {
                        ok: true as const,
                        sessionId: targetId,
                        session: { id: targetId, active: true, metadata: { name: 'Target' } }
                    }
                }
                return { ok: false as const, reason: 'not-found' as const }
            },
            sendMessage: async (sessionId: string, payload: unknown) => {
                sentMessages.push({ sessionId, payload })
            }
        } as never)

        const response = await app.request(`/cli/sessions/${sourceId}/peer-messages`, {
            method: 'POST',
            headers: {
                ...authHeaders(),
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                targetSessionId: targetId,
                text: 'handoff',
            })
        })

        expect(response.status).toBe(200)
        expect(sentMessages).toEqual([{
            sessionId: targetId,
            payload: {
                text: 'handoff',
                localId: undefined,
                sentFrom: 'peer',
                peer: { sourceSessionId: sourceId, sourceName: 'Orchestrator' },
            }
        }])
    })

    it('snapshots summary title when metadata.name is unset', async () => {
        const sentMessages: Array<{ sessionId: string; payload: unknown }> = []
        const app = createApp({
            resolveSessionAccess: (id: string) => {
                if (id === sourceId) {
                    return {
                        ok: true as const,
                        sessionId: sourceId,
                        session: {
                            id: sourceId,
                            active: true,
                            metadata: { summary: { text: 'Remote peer session' } }
                        }
                    }
                }
                if (id === targetId) {
                    return {
                        ok: true as const,
                        sessionId: targetId,
                        session: { id: targetId, active: true, metadata: { name: 'Target' } }
                    }
                }
                return { ok: false as const, reason: 'not-found' as const }
            },
            sendMessage: async (sessionId: string, payload: unknown) => {
                sentMessages.push({ sessionId, payload })
            }
        } as never)

        const response = await app.request(`/cli/sessions/${sourceId}/peer-messages`, {
            method: 'POST',
            headers: {
                ...authHeaders(),
                'content-type': 'application/json'
            },
            body: JSON.stringify({ targetSessionId: targetId, text: 'handoff' })
        })

        expect(response.status).toBe(200)
        expect(sentMessages[0]?.payload).toMatchObject({
            peer: { sourceSessionId: sourceId, sourceName: 'Remote peer session' }
        })
    })

    it('rejects delivery when the target is inactive', async () => {
        const app = createApp({
            resolveSessionAccess: (id: string) => {
                if (id === sourceId) {
                    return {
                        ok: true as const,
                        sessionId: sourceId,
                        session: { id: sourceId, active: true, metadata: { name: 'Source' } }
                    }
                }
                if (id === targetId) {
                    return {
                        ok: true as const,
                        sessionId: targetId,
                        session: { id: targetId, active: false, metadata: { name: 'Target' } }
                    }
                }
                return { ok: false as const, reason: 'not-found' as const }
            },
            sendMessage: async () => {
                throw new Error('should not send')
            }
        } as never)

        const response = await app.request(`/cli/sessions/${sourceId}/peer-messages`, {
            method: 'POST',
            headers: {
                ...authHeaders(),
                'content-type': 'application/json'
            },
            body: JSON.stringify({ targetSessionId: targetId, text: 'handoff' })
        })

        expect(response.status).toBe(409)
    })

    it('rejects deliveryMode on peer-messages (queue+/steer ACK contract)', async () => {
        const app = createApp({
            resolveSessionAccess: (id: string) => {
                if (id === sourceId || id === targetId) {
                    return {
                        ok: true as const,
                        sessionId: id,
                        session: { id, active: true, metadata: { name: 'S' } }
                    }
                }
                return { ok: false as const, reason: 'not-found' as const }
            },
            sendMessage: async () => {
                throw new Error('should not send')
            }
        } as never)

        const response = await app.request(`/cli/sessions/${sourceId}/peer-messages`, {
            method: 'POST',
            headers: {
                ...authHeaders(),
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                targetSessionId: targetId,
                text: 'handoff',
                deliveryMode: 'steer'
            })
        })

        expect(response.status).toBe(400)
    })

    it('rejects forged peer body fields on peer-messages (path source only)', async () => {
        const app = createApp({
            resolveSessionAccess: (id: string) => {
                if (id === sourceId || id === targetId) {
                    return {
                        ok: true as const,
                        sessionId: id,
                        session: { id, active: true, metadata: { name: 'S' } }
                    }
                }
                return { ok: false as const, reason: 'not-found' as const }
            },
            sendMessage: async () => {
                throw new Error('should not send')
            }
        } as never)

        const response = await app.request(`/cli/sessions/${sourceId}/peer-messages`, {
            method: 'POST',
            headers: {
                ...authHeaders(),
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                targetSessionId: targetId,
                text: 'handoff',
                peer: { sourceSessionId: targetId, sourceName: 'forged' }
            })
        })

        expect(response.status).toBe(400)
    })
})
