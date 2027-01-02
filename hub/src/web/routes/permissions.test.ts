import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { CODEX_ASYNC_QUESTION_REQUEST_PREFIX, CODEX_QUESTION_REISSUED, PERMISSION_REQUEST_NOT_FOUND_MESSAGE } from '@hapi/protocol/rpcMethods'
import type { Server } from 'socket.io'
import type { RpcRegistry } from '../../socket/rpcRegistry'
import type { Session, SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { PermissionRequestNotFoundError, PermissionResponseRejectedError, RpcGateway } from '../../sync/rpcGateway'
import { createPermissionsRoutes } from './permissions'

function createSession(flavor: 'claude' | 'codex' = 'claude'): Session {
    return {
        id: 'session-1',
        namespace: 'default',
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: true,
        activeAt: 1,
        metadata: { path: '/tmp/project', host: 'localhost', flavor },
        metadataVersion: 1,
        agentState: {
            controlledByUser: false,
            requests: {
                'request-1': { tool: 'AskUserQuestion', arguments: {}, createdAt: 1 }
            },
            completedRequests: {}
        },
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 1,
        model: null,
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        permissionMode: 'default',
        collaborationMode: 'default'
    } as Session
}

function createApp(opts?: {
    session?: Session
    approvePermission?: SyncEngine['approvePermission']
    denyPermission?: SyncEngine['denyPermission']
    metadata?: Session['metadata']
}) {
    const session = opts?.session ?? createSession()
    if (opts?.metadata !== undefined) session.metadata = opts.metadata
    const engine = {
        resolveSessionAccess: () => ({ ok: true, sessionId: session.id, session }),
        approvePermission: opts?.approvePermission ?? (async () => {}),
        denyPermission: opts?.denyPermission ?? (async () => {})
    } as Partial<SyncEngine>

    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', 'default')
        await next()
    })
    app.route('/api', createPermissionsRoutes(() => engine as SyncEngine))
    return app
}

// tiann/hapi#1735: a stale/canceled permission request must not silently
// accept an answer — the operator needs to see it failed.
describe('permissions routes (tiann/hapi#1735)', () => {
    it.each(['approve', 'deny'])('returns a retryable error detail for a rejected %s reply', async action => {
        const reason = 'The selected response is not offered by this request'
        let rejected = true
        const reply = async () => {
            if (rejected) throw new PermissionResponseRejectedError(reason)
            return undefined
        }
        const app = createApp({ approvePermission: reply, denyPermission: reply })
        const send = () => app.request('/api/sessions/session-1/permissions/request-1/' + action, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({})
        })
        const failure = await send()
        expect(failure.status).toBe(502)
        expect(await failure.json()).toEqual({ error: reason })
        rejected = false
        expect((await send()).status).toBe(200)
    })

    it('approves a pending request', async () => {
        const app = createApp()
        const res = await app.request('/api/sessions/session-1/permissions/request-1/approve', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ answers: { '0': ['Alpha'] } })
        })
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ ok: true })
    })

    it('rejects agy auto on approve even when the session advertises it', async () => {
        const app = createApp({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'agy', agyAvailableModes: ['default', 'auto'] }
        })
        const res = await app.request('/api/sessions/session-1/permissions/request-1/approve', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'auto' })
        })
        expect(res.status).toBe(400)
        expect(await res.json()).toEqual({ error: 'Invalid permission mode for session flavor' })
    })

    it('rejects a failed Codex async answer RPC and accepts a subsequent corrected answer', async () => {
        const id = `${CODEX_ASYNC_QUESTION_REQUEST_PREFIX}test`
        const session = createSession('codex')
        session.agentState = { requests: { [id]: { tool: 'request_user_input', arguments: { isBlocking: false } } } }
        let reply = { error: 'An answer is required' } as { error: string } | { ok: true }
        const socket = { timeout: () => ({ emitWithAck: async () => JSON.stringify(reply) }) }
        const io = { of: () => ({ sockets: new Map([['socket-1', socket]]) }) } as unknown as Server
        const registry = { getSocketIdForMethod: () => 'socket-1' } as unknown as RpcRegistry
        const gateway = new RpcGateway(io, registry)
        const app = createApp({ session, approvePermission: gateway.approvePermission.bind(gateway) })
        const answer = (answers: string[]) => app.request(`/api/sessions/session-1/permissions/${encodeURIComponent(id)}/approve`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ answers: { q: { answers } } })
        })

        expect((await answer(['None of the above'])).status).toBe(422)
        reply = { ok: true }
        expect((await answer(['None of the above', 'user_note: corrected'])).status).toBe(200)
    })

    it('rejects dismiss while an async answer is in flight even if the answer later fails', async () => {
        const id = `${CODEX_ASYNC_QUESTION_REQUEST_PREFIX}test`
        const session = createSession('codex')
        session.agentState = { requests: { [id]: { tool: 'request_user_input', arguments: { isBlocking: false } } } }
        const started = Promise.withResolvers<void>()
        const inFlight = Promise.withResolvers<string>()
        const socket = { timeout: () => ({ emitWithAck: async (_event: string, request: { params: string }) => {
            if (!JSON.parse(request.params).approved) {
                return JSON.stringify({ error: 'Question already submitted or unavailable' })
            }
            started.resolve()
            return inFlight.promise
        } }) }
        const io = { of: () => ({ sockets: new Map([['socket-1', socket]]) }) } as unknown as Server
        const registry = { getSocketIdForMethod: () => 'socket-1' } as unknown as RpcRegistry
        const gateway = new RpcGateway(io, registry)
        const app = createApp({
            session, approvePermission: gateway.approvePermission.bind(gateway), denyPermission: gateway.denyPermission.bind(gateway)
        })
        const post = (action: 'approve' | 'deny') => app.request(`/api/sessions/session-1/permissions/${encodeURIComponent(id)}/${action}`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(action === 'approve' ? { answers: { q: ['Web'] } } : {})
        })

        const answering = post('approve')
        await started.promise
        const dismissal = await post('deny')
        inFlight.resolve(JSON.stringify({ error: 'Native input failed' }))
        expect(dismissal.status).toBe(422)
        expect((await answering).status).toBe(422)
        expect(session.agentState.requests?.[id]).toBeDefined()
    })

    it('returns only a matching runner acknowledgement for a Codex decision', async () => {
        const requestId = `${CODEX_ASYNC_QUESTION_REQUEST_PREFIX}test`
        const instanceId = 'issuance'
        const session = createSession('codex')
        session.agentState = { requests: { [requestId]: { tool: 'request_user_input', arguments: {}, instanceId } } }
        const acknowledgement = { requestId, instanceId }
        const socket = { timeout: () => ({ emitWithAck: async () => JSON.stringify(rpcResponse) }) }
        const io = { of: () => ({ sockets: new Map([['socket-1', socket]]) }) } as unknown as Server
        const registry = { getSocketIdForMethod: () => 'socket-1' } as unknown as RpcRegistry
        const gateway = new RpcGateway(io, registry)
        const app = createApp({
            session, approvePermission: gateway.approvePermission.bind(gateway), denyPermission: gateway.denyPermission.bind(gateway)
        })
        let rpcResponse: unknown
        for (const action of ['approve', 'deny']) {
            for (const ack of [acknowledgement, undefined, { ...acknowledgement, instanceId: 'different' }]) {
                rpcResponse = { ok: true, acknowledgement: ack }
                const response = await app.request(`/api/sessions/session-1/permissions/${encodeURIComponent(requestId)}/${action}`, {
                    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ instanceId })
                })
                expect(response.status).toBe(200)
                expect(await response.json()).toEqual(ack === acknowledgement ? { ok: true, acknowledgement } : { ok: true })
            }
        }
    })

    it('forwards the expected issuance and returns a distinguishable conflict for a replacement', async () => {
        const id = `${CODEX_ASYNC_QUESTION_REQUEST_PREFIX}test`
        const session = createSession('codex')
        session.agentState = { requests: { [id]: { tool: 'request_user_input', arguments: {}, instanceId: 'replacement' } } }
        const socket = { timeout: () => ({ emitWithAck: async (_event: string, request: { params: string }) => {
            const { instanceId } = JSON.parse(request.params)
            if (instanceId === 'original') return JSON.stringify({ error: CODEX_QUESTION_REISSUED })
            return JSON.stringify({ ok: true })
        } }) }
        const io = { of: () => ({ sockets: new Map([['socket-1', socket]]) }) } as unknown as Server
        const registry = { getSocketIdForMethod: () => 'socket-1' } as unknown as RpcRegistry
        const gateway = new RpcGateway(io, registry)
        const app = createApp({
            session, approvePermission: gateway.approvePermission.bind(gateway), denyPermission: gateway.denyPermission.bind(gateway)
        })
        for (const action of ['approve', 'deny']) {
            const response = await app.request(`/api/sessions/session-1/permissions/${encodeURIComponent(id)}/${action}`, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ instanceId: 'original' })
            })
            expect(response.status).toBe(409)
            expect(await response.json()).toEqual({ error: 'Question was reissued', code: CODEX_QUESTION_REISSUED })
        }
    })

    it('returns 404 if the Codex runner already consumed an async question the hub still lists', async () => {
        const id = `${CODEX_ASYNC_QUESTION_REQUEST_PREFIX}test`
        const session = createSession('codex')
        session.agentState = { requests: { [id]: { tool: 'request_user_input', arguments: { isBlocking: false } } } }
        const socket = { timeout: () => ({
            emitWithAck: async () => JSON.stringify({ error: PERMISSION_REQUEST_NOT_FOUND_MESSAGE })
        }) }
        const io = { of: () => ({ sockets: new Map([['socket-1', socket]]) }) } as unknown as Server
        const registry = { getSocketIdForMethod: () => 'socket-1' } as unknown as RpcRegistry
        const gateway = new RpcGateway(io, registry)
        const app = createApp({
            session, approvePermission: gateway.approvePermission.bind(gateway), denyPermission: gateway.denyPermission.bind(gateway)
        })
        for (const action of ['approve', 'deny']) {
            const response = await app.request(`/api/sessions/session-1/permissions/${encodeURIComponent(id)}/${action}`, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
            })
            expect(response.status).toBe(404)
        }
    })

    it('maps a legacy consumed-question reply to 404 but keeps an in-flight submission at 422', async () => {
        const id = `${CODEX_ASYNC_QUESTION_REQUEST_PREFIX}test`
        const session = createSession('codex')
        session.agentState = { requests: { [id]: { tool: 'request_user_input', arguments: { isBlocking: false } } } }
        let error = 'Request already resolved or submitted'
        const socket = { timeout: () => ({ emitWithAck: async () => JSON.stringify({ error }) }) }
        const io = { of: () => ({ sockets: new Map([['socket-1', socket]]) }) } as unknown as Server
        const registry = { getSocketIdForMethod: () => 'socket-1' } as unknown as RpcRegistry
        const gateway = new RpcGateway(io, registry)
        const app = createApp({ session, approvePermission: gateway.approvePermission.bind(gateway) })
        const answer = () => app.request(`/api/sessions/session-1/permissions/${encodeURIComponent(id)}/approve`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ answers: { q: ['Web'] } })
        })

        expect((await answer()).status).toBe(404)
        error = 'Question already submitted or unavailable'
        expect((await answer()).status).toBe(422)
    })

    it('surfaces distinct 422 reasons for a duplicate in-flight answer, a missing answer, and an unknown rejection', async () => {
        const id = `${CODEX_ASYNC_QUESTION_REQUEST_PREFIX}test`
        const session = createSession('codex')
        session.agentState = { requests: { [id]: { tool: 'request_user_input', arguments: { isBlocking: false } } } }
        let reason = 'Question already submitted or unavailable'
        const socket = { timeout: () => ({ emitWithAck: async () => JSON.stringify({ error: reason }) }) }
        const io = { of: () => ({ sockets: new Map([['socket-1', socket]]) }) } as unknown as Server
        const registry = { getSocketIdForMethod: () => 'socket-1' } as unknown as RpcRegistry
        const gateway = new RpcGateway(io, registry)
        const app = createApp({ session, approvePermission: gateway.approvePermission.bind(gateway) })
        const answer = () => app.request(`/api/sessions/session-1/permissions/${encodeURIComponent(id)}/approve`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ answers: { q: ['Web'] } })
        })

        for (const [runnerReason, expected] of [
            ['Question already submitted or unavailable', 'Question already submitted or unavailable'],
            ['An answer is required', 'An answer is required'],
            ['Native input failed', 'The agent rejected the answer']
        ]) {
            reason = runnerReason
            const response = await answer()
            expect(response.status).toBe(422)
            expect(await response.json()).toEqual({ error: expected })
        }
    })

    it('returns 409 when the CLI no longer has the request pending on approve', async () => {
        const app = createApp({
            approvePermission: async () => { throw new PermissionRequestNotFoundError('request-1') }
        })
        const res = await app.request('/api/sessions/session-1/permissions/request-1/approve', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ answers: { '0': ['Alpha'] } })
        })
        expect(res.status).toBe(409)
        expect(await res.json()).toEqual({ error: 'Permission request is no longer active: request-1' })
    })

    it('returns 409 when the CLI no longer has the request pending on deny', async () => {
        const app = createApp({
            denyPermission: async () => { throw new PermissionRequestNotFoundError('request-1') }
        })
        const res = await app.request('/api/sessions/session-1/permissions/request-1/deny', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({})
        })
        expect(res.status).toBe(409)
        expect(await res.json()).toEqual({ error: 'Permission request is no longer active: request-1' })
    })

    it('404s for a request id the session has never heard of, without calling the engine', async () => {
        let called = false
        const app = createApp({ approvePermission: async () => { called = true; return undefined } })
        const res = await app.request('/api/sessions/session-1/permissions/unknown-request/approve', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({})
        })
        expect(res.status).toBe(404)
        expect(called).toBe(false)
    })

    it('lets an unrelated engine error propagate instead of being swallowed as a 409', async () => {
        const app = createApp({
            approvePermission: async () => { throw new Error('boom') }
        })
        const res = await app.request('/api/sessions/session-1/permissions/request-1/approve', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({})
        })
        // Hono's default error handling turns an unhandled throw into a 500,
        // not one of the route's mapped permission failure statuses.
        expect(res.status).toBe(500)
    })

    it.each([
        ['approve', '{"decision":"denied"'],
        ['approve', '{"answers":{"0":["Alpha"]}'],
        ['deny', '{"decision":"abort"'],
        ['approve', ' \n']
    ])('rejects a malformed %s body instead of applying defaults: %s', async (action, body) => {
        let called = false
        const reply = async () => { called = true; return undefined }
        const app = createApp({ approvePermission: reply, denyPermission: reply })
        const res = await app.request('/api/sessions/session-1/permissions/request-1/' + action, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body
        })
        expect(res.status).toBe(400)
        expect(called).toBe(false)
    })

    it('still accepts an approve request without a body', async () => {
        const res = await createApp().request('/api/sessions/session-1/permissions/request-1/approve', { method: 'POST' })
        expect(res.status).toBe(200)
    })

    it('accepts only an option that the request offers on that route', async () => {
        const session = createSession()
        session.agentState!.requests!['request-1'].options = [
            { id: 'once', kind: 'allow', label: 'Allow once' },
            { id: 'no', kind: 'deny', label: 'Deny' }
        ]
        const chosen: unknown[] = []
        const reply = async (...args: unknown[]) => { chosen.push(args.at(-1)); return undefined }
        const app = createApp({ session, approvePermission: reply, denyPermission: reply })
        const send = async (action: string, optionId: string) => (await app.request(
            '/api/sessions/session-1/permissions/request-1/' + action,
            { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ optionId }) }
        )).status

        expect(await send('approve', 'once')).toBe(200)
        expect(await send('deny', 'no')).toBe(200)
        expect(await send('approve', 'no')).toBe(400)
        expect(await send('deny', 'gone')).toBe(400)
        expect(chosen).toEqual(['once', 'no'])
    })
})
