import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageDeliveryModeSchema } from '@hapi/protocol'
import { PeerDeliveryModeSchema } from './deliveryMode'
import {
    HAPI_PEER_DELIVERY_HEADER,
    HAPI_PEER_DELIVERY_HEADER_VALUE
} from '@hapi/protocol'
import {
    PingPeerError,
    exitCodeForPingPeerError,
    inspectPeer,
    listPeerSessions,
    pingPeer,
    resolveSessionByPrefix,
    resolvePeerSessionTarget,
    type PingPeerSessionSummary
} from './pingPeer'

type MockResponse = {
    status: number
    data: unknown
}

function createHttpMock(handlers: {
    post?: (
        url: string,
        body?: unknown,
        config?: { headers?: Record<string, string> }
    ) => MockResponse | Promise<MockResponse>
    get?: (url: string, config?: { params?: Record<string, unknown> }) => MockResponse | Promise<MockResponse>
}) {
    return {
        post: vi.fn(async (
            url: string,
            body?: unknown,
            config?: { headers?: Record<string, string> }
        ) => {
            if (!handlers.post) {
                throw new Error(`unexpected POST ${url}`)
            }
            return handlers.post(url, body, config)
        }),
        get: vi.fn(async (url: string, config?: { params?: Record<string, unknown> }) => {
            if (!handlers.get) {
                throw new Error(`unexpected GET ${url}`)
            }
            return handlers.get(url, config)
        })
    }
}

describe('resolveSessionByPrefix', () => {
    const sessions: PingPeerSessionSummary[] = [
        { id: 'aaaaaaaa-1111-1111-1111-111111111111', active: true, metadata: { name: 'A' } },
        { id: 'aaaaaaab-2222-2222-2222-222222222222', active: false, metadata: { name: 'B' } },
        { id: 'bbbbbbbb-3333-3333-3333-333333333333', active: true, metadata: { name: 'C' } }
    ]

    it('resolves a unique id prefix', () => {
        expect(resolveSessionByPrefix(sessions, 'bbbb').id).toBe(sessions[2]!.id)
    })

    it('prefers an exact id match', () => {
        expect(resolveSessionByPrefix(sessions, sessions[0]!.id).id).toBe(sessions[0]!.id)
    })

    it('refuses ambiguous prefixes', () => {
        expect(() => resolveSessionByPrefix(sessions, 'aaaa')).toThrow(PingPeerError)
        try {
            resolveSessionByPrefix(sessions, 'aaaa')
        } catch (error) {
            expect(error).toBeInstanceOf(PingPeerError)
            expect((error as PingPeerError).code).toBe('ambiguous')
            expect((error as PingPeerError).message).toMatch(/hub id prefix/)
            expect((error as PingPeerError).message).toMatch(/name=/)
        }
    })

    it('refuses unknown prefixes with actionable hints', () => {
        expect(() => resolveSessionByPrefix(sessions, 'zzzz')).toThrowError(/no session matching/)
        try {
            resolveSessionByPrefix(sessions, 'zzzz')
        } catch (error) {
            expect((error as PingPeerError).message).toMatch(/agentSessionId prefix/)
            expect((error as PingPeerError).message).toMatch(/Sample:/)
        }
    })

    it('resolves by exact agentSessionId (case insensitive)', () => {
        const withAgent: PingPeerSessionSummary[] = [
            {
                id: '11111111-1111-1111-1111-111111111111',
                active: false,
                updatedAt: 100,
                metadata: {
                    name: 'Stale row',
                    flavor: 'cursor',
                    machineId: 'machine-a',
                    agentSessionId: '8e1f4fd4-durable-agent',
                    nativeIdDedup: {
                        field: 'cursorSessionId',
                        value: '8e1f4fd4-durable-agent',
                        machineId: 'machine-a',
                        bindingId: null
                    }
                }
            },
            {
                id: '22222222-2222-2222-2222-222222222222',
                active: true,
                updatedAt: 200,
                metadata: {
                    name: 'Current row',
                    flavor: 'cursor',
                    machineId: 'machine-a',
                    agentSessionId: '8e1f4fd4-durable-agent',
                    nativeIdDedup: {
                        field: 'cursorSessionId',
                        value: '8e1f4fd4-durable-agent',
                        machineId: 'machine-a',
                        bindingId: null
                    }
                }
            }
        ]
        expect(resolveSessionByPrefix(withAgent, '8e1f4fd4-durable-agent').id).toBe(withAgent[1]!.id)
        expect(resolveSessionByPrefix(withAgent, '8E1F4FD4-DURABLE-AGENT').id).toBe(withAgent[1]!.id)
    })

    it('resolves multiple hub rows for the same agentSessionId prefix to the active row', () => {
        const withAgent: PingPeerSessionSummary[] = [
            {
                id: 'aaaaaaaa-1111-1111-1111-111111111111',
                active: false,
                updatedAt: 50,
                metadata: {
                    name: 'Old',
                    flavor: 'cursor',
                    machineId: 'machine-a',
                    agentSessionId: 'peer-agent-aaaa',
                    nativeIdDedup: {
                        field: 'cursorSessionId',
                        value: 'peer-agent-aaaa',
                        machineId: 'machine-a',
                        bindingId: null
                    }
                }
            },
            {
                id: 'bbbbbbbb-2222-2222-2222-222222222222',
                active: true,
                updatedAt: 100,
                metadata: {
                    name: 'Live',
                    flavor: 'cursor',
                    machineId: 'machine-a',
                    agentSessionId: 'peer-agent-aaaa',
                    nativeIdDedup: {
                        field: 'cursorSessionId',
                        value: 'peer-agent-aaaa',
                        machineId: 'machine-a',
                        bindingId: null
                    }
                }
            }
        ]
        expect(resolveSessionByPrefix(withAgent, 'peer-agent').id).toBe(withAgent[1]!.id)
    })

    it('refuses an agentSessionId prefix shared by distinct durable identities', () => {
        const withAgent: PingPeerSessionSummary[] = [
            {
                id: 'aaaaaaaa-1111-1111-1111-111111111111',
                active: false,
                updatedAt: 50,
                metadata: { name: 'A', flavor: 'cursor', agentSessionId: 'shared-prefix-1111' }
            },
            {
                id: 'bbbbbbbb-2222-2222-2222-222222222222',
                active: true,
                updatedAt: 100,
                metadata: { name: 'B', flavor: 'cursor', agentSessionId: 'shared-prefix-2222' }
            }
        ]
        expect(() => resolveSessionByPrefix(withAgent, 'shared-prefix')).toThrow(PingPeerError)
        try {
            resolveSessionByPrefix(withAgent, 'shared-prefix')
        } catch (error) {
            expect((error as PingPeerError).code).toBe('ambiguous')
            expect((error as PingPeerError).message).toMatch(/agentSessionId prefix/)
        }
    })

    it('does not resolve agentSessionId substrings', () => {
        const withAgent: PingPeerSessionSummary[] = [
            {
                id: 'aaaaaaaa-1111-1111-1111-111111111111',
                active: true,
                updatedAt: 100,
                metadata: { name: 'A', agentSessionId: 'durable-shared-suffix' }
            }
        ]
        expect(() => resolveSessionByPrefix(withAgent, 'shared-suffix')).toThrowError(/no session matching/)
    })

    it('refuses the same agentSessionId reused by different flavors', () => {
        const withAgent: PingPeerSessionSummary[] = [
            {
                id: 'aaaaaaaa-1111-1111-1111-111111111111',
                active: false,
                updatedAt: 50,
                metadata: { name: 'Cursor', flavor: 'cursor', agentSessionId: 'native-thread-1' }
            },
            {
                id: 'bbbbbbbb-2222-2222-2222-222222222222',
                active: true,
                updatedAt: 100,
                metadata: { name: 'Claude', flavor: 'claude', agentSessionId: 'native-thread-1' }
            }
        ]
        expect(() => resolveSessionByPrefix(withAgent, 'native-thread-1'))
            .toThrowError(/agentSessionId/)
    })

    it('refuses a Pi agentSessionId reused on different machines', () => {
        const withAgent: PingPeerSessionSummary[] = [
            {
                id: 'aaaaaaaa-1111-1111-1111-111111111111',
                active: false,
                updatedAt: 50,
                metadata: {
                    name: 'Pi A',
                    flavor: 'pi',
                    machineId: 'machine-a',
                    agentSessionId: 'pi-thread-1',
                    nativeIdDedup: {
                        field: 'piSessionId',
                        value: 'pi-thread-1',
                        machineId: 'machine-a',
                        bindingId: null
                    }
                }
            },
            {
                id: 'bbbbbbbb-2222-2222-2222-222222222222',
                active: true,
                updatedAt: 100,
                metadata: {
                    name: 'Pi B',
                    flavor: 'pi',
                    machineId: 'machine-b',
                    agentSessionId: 'pi-thread-1',
                    nativeIdDedup: {
                        field: 'piSessionId',
                        value: 'pi-thread-1',
                        machineId: 'machine-b',
                        bindingId: null
                    }
                }
            }
        ]
        expect(() => resolveSessionByPrefix(withAgent, 'pi-thread-1'))
            .toThrowError(/agentSessionId/)
    })

    it('refuses an OpenCode agentSessionId reused on different machines', () => {
        const withAgent: PingPeerSessionSummary[] = [
            {
                id: 'aaaaaaaa-1111-1111-1111-111111111111',
                active: false,
                updatedAt: 50,
                metadata: {
                    name: 'OpenCode A',
                    flavor: 'opencode',
                    machineId: 'machine-a',
                    agentSessionId: 'opencode-thread-1',
                    nativeIdDedup: {
                        field: 'opencodeSessionId',
                        value: 'opencode-thread-1',
                        machineId: 'machine-a',
                        bindingId: null
                    }
                }
            },
            {
                id: 'bbbbbbbb-2222-2222-2222-222222222222',
                active: true,
                updatedAt: 100,
                metadata: {
                    name: 'OpenCode B',
                    flavor: 'opencode',
                    machineId: 'machine-b',
                    agentSessionId: 'opencode-thread-1',
                    nativeIdDedup: {
                        field: 'opencodeSessionId',
                        value: 'opencode-thread-1',
                        machineId: 'machine-b',
                        bindingId: null
                    }
                }
            }
        ]
        expect(() => resolveSessionByPrefix(withAgent, 'opencode-thread-1'))
            .toThrowError(/agentSessionId/)
    })

    it('refuses Codex rows that share a native id but differ by runtime binding', () => {
        const withAgent: PingPeerSessionSummary[] = [
            {
                id: 'aaaaaaaa-1111-1111-1111-111111111111',
                active: true,
                updatedAt: 50,
                metadata: {
                    name: 'Codex A',
                    flavor: 'codex',
                    machineId: 'machine-a',
                    agentSessionId: 'codex-thread-1',
                    nativeIdDedup: {
                        field: 'codexSessionId',
                        value: 'codex-thread-1',
                        machineId: 'machine-a',
                        bindingId: 'binding-a'
                    }
                }
            },
            {
                id: 'bbbbbbbb-2222-2222-2222-222222222222',
                active: true,
                updatedAt: 100,
                metadata: {
                    name: 'Codex B',
                    flavor: 'codex',
                    machineId: 'machine-a',
                    agentSessionId: 'codex-thread-1',
                    nativeIdDedup: {
                        field: 'codexSessionId',
                        value: 'codex-thread-1',
                        machineId: 'machine-a',
                        bindingId: 'binding-b'
                    }
                }
            }
        ]
        expect(() => resolveSessionByPrefix(withAgent, 'codex-thread-1'))
            .toThrowError(/agentSessionId/)
    })

    it('refuses a prefix that hits one hub id and a different native id', () => {
        const sessions: PingPeerSessionSummary[] = [
            {
                id: 'abcd1234-1111-1111-1111-111111111111',
                active: true,
                metadata: { name: 'Hub hit' }
            },
            {
                id: 'ffffffff-2222-2222-2222-222222222222',
                active: true,
                metadata: {
                    name: 'Native hit',
                    flavor: 'cursor',
                    machineId: 'machine-a',
                    agentSessionId: 'abcd1234-native-thread',
                    nativeIdDedup: {
                        field: 'cursorSessionId',
                        value: 'abcd1234-native-thread',
                        machineId: 'machine-a',
                        bindingId: null
                    }
                }
            }
        ]
        expect(() => resolveSessionByPrefix(sessions, 'abcd1234'))
            .toThrowError(/hub id prefix vs agentSessionId/)
    })
})

describe('resolvePeerSessionTarget', () => {
    const oldId = '36985b00-e7ba-448c-812c-9eb4f611ff6e'
    const newId = '0b350082-d60d-4705-b0ab-d0d80a861660'

    it('follows supersededBySessionId on a list match', async () => {
        const sessions: PingPeerSessionSummary[] = [
            {
                id: oldId,
                active: false,
                metadata: { name: 'Build coordinator', supersededBySessionId: newId }
            },
            {
                id: newId,
                active: true,
                metadata: { name: 'Build coordinator' }
            }
        ]
        const resolved = await resolvePeerSessionTarget(sessions, oldId)
        expect(resolved.id).toBe(newId)
    })

    it('fail-closed when cited id is gone — no title auto-routing', async () => {
        const sessions: PingPeerSessionSummary[] = [
            {
                id: newId,
                active: true,
                metadata: { name: 'Build coordinator' }
            }
        ]
        await expect(
            resolvePeerSessionTarget(
                sessions,
                oldId
            )
        ).rejects.toMatchObject({ code: 'not_found' })
    })

    it('mentions list_peers when id is gone', async () => {
        await expect(
            resolvePeerSessionTarget([], oldId)
        ).rejects.toThrow(/list_peers/)
    })

    it('hydrates list matches before following supersession', async () => {
        const sessions: PingPeerSessionSummary[] = [
            {
                id: oldId,
                active: false,
                metadata: { name: 'Build coordinator' }
            },
            {
                id: newId,
                active: true,
                metadata: { name: 'Build coordinator' }
            }
        ]
        const fetchSession = async (sessionId: string) => {
            if (sessionId === oldId) {
                return {
                    id: oldId,
                    active: false,
                    metadata: { name: 'Build coordinator', supersededBySessionId: newId }
                }
            }
            if (sessionId === newId) {
                return {
                    id: newId,
                    active: true,
                    metadata: { name: 'Build coordinator' }
                }
            }
            return null
        }
        const resolved = await resolvePeerSessionTarget(sessions, oldId, { fetchSession })
        expect(resolved.id).toBe(newId)
    })

    it('follows more than ten OpenCode supersession hops to the live row', async () => {
        const ids = Array.from({ length: 12 }, (_, i) =>
            `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`
        )
        const sessions: PingPeerSessionSummary[] = ids.map((id, i) => ({
            id,
            active: i === ids.length - 1,
            metadata: {
                name: 'Cleared',
                ...(i < ids.length - 1 ? { supersededBySessionId: ids[i + 1]! } : {})
            }
        }))
        const resolved = await resolvePeerSessionTarget(sessions, ids[0]!)
        expect(resolved.id).toBe(ids[ids.length - 1]!)
    })
})

describe('pingPeer', () => {
    let nowMs: number
    let sleepCalls: number[]

    beforeEach(() => {
        nowMs = 1_000_000
        sleepCalls = []
    })

    it('sends to an already-active session without resume', async () => {
        const sessionId = '05d9f0f2-9273-4137-933c-07459a1146a2'
        const http = createHttpMock({
            post: (url, body, config) => {
                if (url.endsWith('/api/auth')) {
                    expect(body).toEqual({ accessToken: 'tok' })
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/messages`)) {
                    // Bare CLI: unattributed peer header + localId, no body source claim.
                    expect(body).toMatchObject({ text: 'hello peer' })
                    expect(typeof (body as { localId?: unknown }).localId).toBe('string')
                    expect(String((body as { localId?: unknown }).localId)).toMatch(/^ping-peer-/)
                    expect(config?.headers?.[HAPI_PEER_DELIVERY_HEADER])
                        .toBe(HAPI_PEER_DELIVERY_HEADER_VALUE)
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/sessions')) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{
                                id: sessionId,
                                active: true,
                                metadata: { name: 'Orchestrator', flavor: 'cursor' }
                            }]
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: sessionId,
                                active: true,
                                metadata: { name: 'Orchestrator', flavor: 'cursor' }
                            }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await pingPeer({
            sessionIdPrefix: '05d9f0f2',
            message: 'hello peer',
            accessToken: 'tok',
            apiUrl: 'http://127.0.0.1:3006',
            http: http as never
        })

        expect(result).toMatchObject({
            sessionId,
            name: 'Orchestrator',
            resumed: false,
            delivery: 'accepted',
            flavor: 'cursor'
        })
        expect(result.localId).toMatch(/^ping-peer-/)
        expect(http.post.mock.calls[1]?.[1]).toEqual({ text: 'hello peer', localId: result.localId })
        expect(http.post).toHaveBeenCalledTimes(2)
    })

    it('takes the redirect target\'s own active flag, not the stale list row\'s, when deciding steer vs queue', async () => {
        const staleId = '22222222-0000-0000-0000-000000000001'
        const canonicalId = '22222222-0000-0000-0000-000000000002'
        // The list endpoint still shows the pre-merge row as inactive; the hub's
        // own GET for that id 301s to a different, canonical row that IS active.
        const canonicalRow = {
            id: canonicalId,
            active: true,
            metadata: { name: 'Canonical', flavor: 'cursor' }
        }
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/sessions/${canonicalId}/messages`)) {
                    expect(body).toMatchObject({ text: 'hello peer' })
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/sessions')) {
                    return {
                        status: 200,
                        data: { sessions: [{ id: staleId, active: false, metadata: { name: 'Stale', flavor: 'cursor' } }] }
                    }
                }
                if (url.endsWith(`/api/sessions/${staleId}`) || url.endsWith(`/api/sessions/${canonicalId}`)) {
                    return { status: 200, data: { session: canonicalRow } }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await pingPeer({
            sessionIdPrefix: staleId,
            message: 'hello peer',
            accessToken: 'tok',
            apiUrl: 'http://127.0.0.1:3006',
            http: http as never
        })

        expect(result.sessionId).toBe(canonicalId)
        expect(result.resumed).toBe(false)
        expect(result.delivery).toBe('accepted')
        // Before the fix, the stale list row's active:false survived the redirect
        // onto matched.id=canonicalId, and auto delivery blamed "target was not
        // active" even though the resolved target was active the whole time.
        expect(result.steerNote).not.toContain('target was not active')
    })

    it.each([undefined, 'auto', 'queue'] as const)('resumes an inactive session with %s delivery, waits for active, then sends', async (deliveryMode) => {
        const sessionId = 'aaaaaaaa-1111-1111-1111-111111111111'
        let active = false
        let polls = 0

        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/resume`)) {
                    return { status: 200, data: { type: 'success', sessionId, resumed: true } }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/messages`)) {
                    expect(active).toBe(true)
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/sessions') && !url.includes(sessionId)) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{
                                id: sessionId,
                                active: false,
                                metadata: { name: 'Peer', flavor: 'claude' }
                            }]
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}`)) {
                    polls += 1
                    if (polls >= 4) {
                        active = true
                    }
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: sessionId,
                                active,
                                metadata: { name: 'Peer', flavor: 'claude' }
                            }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await pingPeer({
            sessionIdPrefix: 'aaaaaaaa',
            message: 'wake up',
            deliveryMode,
            wake: true,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            waitActiveSecs: 10,
            http: http as never,
            now: () => nowMs,
            sleep: async (ms) => {
                sleepCalls.push(ms)
                nowMs += ms
            }
        })

        expect(result.resumed).toBe(true)
        expect(result.sessionId).toBe(sessionId)
        expect(sleepCalls.length).toBeGreaterThan(0)
    })

    it('re-checks active before send when the list snapshot was stale', async () => {
        const sessionId = 'bbbbbbbb-1111-1111-1111-111111111111'
        let active = false
        let resumeCalls = 0

        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/resume`)) {
                    resumeCalls += 1
                    return { status: 200, data: { type: 'success', sessionId, resumed: true } }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/messages`)) {
                    expect(active).toBe(true)
                    expect(resumeCalls).toBe(1)
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/sessions') && !url.includes(sessionId)) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{
                                id: sessionId,
                                // Stale snapshot: list claims active, live GET disagrees.
                                active: true,
                                metadata: { name: 'Stale', flavor: 'claude' }
                            }]
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: sessionId,
                                active,
                                metadata: { name: 'Stale', flavor: 'claude' }
                            }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await pingPeer({
            sessionIdPrefix: 'bbbbbbbb',
            message: 'still here?',
            wake: true,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            waitActiveSecs: 10,
            http: http as never,
            now: () => nowMs,
            sleep: async (ms) => {
                sleepCalls.push(ms)
                nowMs += ms
                // Become active only after resume has been requested.
                if (resumeCalls > 0) {
                    active = true
                }
            }
        })

        expect(result.resumed).toBe(true)
        expect(resumeCalls).toBe(1)
    })

    it('waits for piSessionId before sending to a pi session', async () => {
        const sessionId = 'piiiiiii-1111-1111-1111-111111111111'
        let piSessionId: string | undefined
        let getCount = 0

        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/messages`)) {
                    expect(piSessionId).toBe('pi-ready-1')
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/sessions') && !url.includes(sessionId)) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{
                                id: sessionId,
                                active: true,
                                metadata: { name: 'Pi', flavor: 'pi' }
                            }]
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}`)) {
                    getCount += 1
                    if (getCount >= 2) {
                        piSessionId = 'pi-ready-1'
                    }
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: sessionId,
                                active: true,
                                metadata: { name: 'Pi', flavor: 'pi', piSessionId }
                            }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await pingPeer({
            sessionIdPrefix: 'piiiiiii',
            message: 'hi pi',
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            waitActiveSecs: 5,
            http: http as never,
            now: () => nowMs,
            sleep: async (ms) => {
                nowMs += ms
            }
        })
    })

    it('delivers to a known sessionId without listing sessions', async () => {
        const sessionId = 'dddddddd-1111-1111-1111-111111111111'
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/messages`)) {
                    expect(body).toEqual({ text: 'remit', localId: expect.stringMatching(/^ping-peer-/) })
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/sessions') && !url.includes(sessionId)) {
                    throw new Error('list must not be called when sessionId is known')
                }
                if (url.endsWith(`/api/sessions/${sessionId}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: sessionId,
                                active: true,
                                metadata: { name: 'Spawned', flavor: 'cursor' }
                            }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await pingPeer({
            sessionId,
            message: 'remit',
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })
        expect(result).toEqual({
            sessionId,
            name: 'Spawned',
            resumed: false,
            delivery: 'accepted',
            flavor: 'cursor',
            steerNote: expect.stringMatching(/^steer not attempted: /),
            localId: expect.stringMatching(/^ping-peer-/),
        })
    })

    it('waitForInitialActive polls until active without posting /resume', async () => {
        const sessionId = 'eeeeeeee-1111-1111-1111-111111111111'
        let active = false
        let polls = 0
        let resumeCalls = 0

        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/resume`)) {
                    resumeCalls += 1
                    throw new Error('resume must not run for a just-spawned session')
                }
                if (url.endsWith(`/api/sessions/${sessionId}/messages`)) {
                    expect(active).toBe(true)
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith(`/api/sessions/${sessionId}`)) {
                    polls += 1
                    if (polls >= 4) {
                        active = true
                    }
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: sessionId,
                                active,
                                metadata: { name: 'Fresh', flavor: 'claude' }
                            }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await pingPeer({
            sessionId,
            message: 'remit',
            waitForInitialActive: true,
            waitActiveSecs: 10,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never,
            now: () => nowMs,
            sleep: async (ms) => {
                sleepCalls.push(ms)
                nowMs += ms
            }
        })

        expect(result.resumed).toBe(false)
        expect(resumeCalls).toBe(0)
        expect(sleepCalls.length).toBeGreaterThan(0)
    })

    it('maps resume failures to resume_failed', async () => {
        const sessionId = 'deadbeef-1111-1111-1111-111111111111'
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/resume`)) {
                    return {
                        status: 503,
                        data: { type: 'error', code: 'no_machine_online', message: 'no runner' }
                    }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/sessions') && !url.includes(sessionId)) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{
                                id: sessionId,
                                active: false,
                                metadata: { name: 'Dead' }
                            }]
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: sessionId,
                                active: false,
                                metadata: { name: 'Dead' }
                            }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await expect(pingPeer({
            sessionIdPrefix: 'deadbeef',
            message: 'nudge',
            wake: true,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })).rejects.toMatchObject({ code: 'resume_failed' })
    })

    it.each([
        ['resume', '/resume', 'resume_failed', /resume request failed.*timeout of 30000ms exceeded.*no message sent/],
        ['send', '/messages', 'send_failed', /Send not confirmed.*timeout of 30000ms exceeded.*may have been accepted/]
    ] as const)('names the %s phase when the request times out', async (_phase, suffix, code, pattern) => {
        const sessionId = 'deadbeef-1111-1111-1111-111111111111'
        const session = { id: sessionId, active: _phase === 'send', metadata: { name: 'Dead' } }
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) return { status: 200, data: { token: 'jwt' } }
                if (url.endsWith(`/api/sessions/${sessionId}${suffix}`)) throw new Error('timeout of 30000ms exceeded')
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => url.endsWith('/api/sessions')
                ? { status: 200, data: { sessions: [session] } }
                : { status: 200, data: { session } }
        })

        await expect(pingPeer({
            sessionIdPrefix: 'deadbeef',
            message: 'nudge',
            deliveryMode: 'queue',
            wake: true,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })).rejects.toMatchObject({ code, message: expect.stringMatching(pattern) })
    })

    it.each([
        ['list snapshot inactive', false],
        ['stale active list snapshot', true]
    ] as const)('refuses an inactive target without wake (%s) and never resumes or sends', async (_label, listedActive) => {
        const sessionId = 'cafecafe-1111-1111-1111-111111111111'
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => url.endsWith('/api/sessions')
                ? { status: 200, data: { sessions: [{ id: sessionId, active: listedActive, metadata: { name: 'Old peer' } }] } }
                : { status: 200, data: { session: { id: sessionId, active: false, metadata: { name: 'Old peer' } } } }
        })

        await expect(pingPeer({
            sessionIdPrefix: 'cafecafe',
            message: 'fyi: done',
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })).rejects.toMatchObject({ code: 'inactive', message: expect.stringContaining('no message sent') })
        expect(http.post.mock.calls.map(([url]) => url)).toEqual(['http://hub.test/api/auth'])
    })

    it('maps exit codes', () => {
        expect(exitCodeForPingPeerError(new PingPeerError('bad_args', 'x'))).toBe(2)
        expect(exitCodeForPingPeerError(new PingPeerError('resume_failed', 'x'))).toBe(3)
        expect(exitCodeForPingPeerError(new PingPeerError('inactive', 'x'))).toBe(5)
        expect(exitCodeForPingPeerError(new PingPeerError('timeout', 'x'))).toBe(4)
        expect(exitCodeForPingPeerError(new PingPeerError('send_failed', 'x'))).toBe(4)
    })
})

describe('pingPeer delivery modes', () => {
    const sessionId = 'aaaaaaaa-1111-1111-1111-111111111111'
    const active: PingPeerSessionSummary = {
        id: sessionId, active: true, thinking: true,
        agentState: { steeringActive: true }, metadata: { flavor: 'codex' }
    }

    function setup(session = active, steerResult: MockResponse | Error = {
        status: 200, data: { status: 'steered' }
    }, listedSession = session) {
        const http = createHttpMock({
            get: (url) => url.endsWith('/api/sessions')
                ? { status: 200, data: { sessions: [listedSession] } }
                : { status: 200, data: { session } },
            post: (url) => {
                if (url.endsWith('/api/auth')) return { status: 200, data: { token: 'jwt' } }
                if (url.endsWith('/messages')) return { status: 200, data: { ok: true } }
                if (url.endsWith('/steer')) {
                    if (steerResult instanceof Error) throw steerResult
                    return steerResult
                }
                throw new Error(`Unexpected POST ${url}`)
            }
        })
        return {
            http,
            options: {
                sessionIdPrefix: sessionId, message: 'adjust the task',
                apiUrl: 'http://hub.test', accessToken: 'tok', http: http as never
            }
        }
    }

    it('keeps auto out of the hub wire delivery modes', () => {
        expect(PeerDeliveryModeSchema.parse('auto')).toBe('auto')
        expect(MessageDeliveryModeSchema.safeParse('auto').success).toBe(false)
    })

    it('honors explicit queue even when a Codex turn is steerable', async () => {
        const { http, options } = setup()
        const result = await pingPeer({ ...options, deliveryMode: 'queue' })
        expect(result.delivery).toBe('accepted')
        expect(result.localId).toMatch(/^ping-peer-[0-9a-f-]{36}$/)
        expect(http.post.mock.calls.map(([url]) => url)).toEqual([
            'http://hub.test/api/auth', `http://hub.test/api/sessions/${sessionId}/messages`
        ])
        expect(http.post.mock.calls[1]?.[1]).toEqual({ text: options.message, localId: result.localId })
    })

    it.each([undefined, 'auto'] as const)('steers an active Codex peer with %s delivery', async (deliveryMode) => {
        const { http, options } = setup()
        const onProgress = vi.fn()
        const result = await pingPeer({ ...options, deliveryMode, onProgress })
        expect(result.delivery).toBe('steered')
        expect(http.post.mock.calls.map(([url]) => url)).toEqual([
            'http://hub.test/api/auth',
            `http://hub.test/api/sessions/${sessionId}/messages`,
            `http://hub.test/api/sessions/${sessionId}/messages/${result.localId}/steer`
        ])
        expect(http.post.mock.calls[1]?.[1]).toEqual({ text: options.message, localId: result.localId })
        expect(onProgress).toHaveBeenCalledWith(expect.stringContaining('steer via auto'))
    })

    it.each([
        { name: 'idle Codex', session: { ...active, thinking: false, agentState: { steeringActive: false } } },
        { name: 'thinking Codex without a steerable turn', session: { ...active, agentState: { steeringActive: false } } },
        { name: 'Codex without steering state', session: { ...active, agentState: null } },
        { name: 'local Codex without concurrent control', session: { ...active, agentState: { steeringActive: true, controlledByUser: true } } },
        { name: 'unknown flavor', session: { ...active, metadata: null } },
        { name: 'legacy Cursor', session: { ...active, metadata: { flavor: 'cursor', cursorSessionProtocol: 'stream-json' as const } } },
        { name: 'idle Claude', session: { ...active, agentState: { steeringActive: false }, metadata: { flavor: 'claude' } } }
    ])('auto queues for $name', async ({ session }) => {
        const { http, options } = setup(session)
        expect((await pingPeer({ ...options, deliveryMode: 'auto' })).delivery).toBe('accepted')
        expect(http.post.mock.calls.map(([url]) => url)).toEqual([
            'http://hub.test/api/auth', `http://hub.test/api/sessions/${sessionId}/messages`
        ])
    })

    it('auto steers concurrent Codex when thinking is false but steeringActive is true', async () => {
        const { options } = setup({
            ...active, thinking: false,
            agentState: { steeringActive: true, controlledByUser: true },
            metadata: { flavor: 'codex', capabilities: { concurrentClients: true } }
        })
        expect((await pingPeer({ ...options, deliveryMode: 'auto' })).delivery).toBe('steered')
    })

    it.each([true, false])('auto uses live steeringActive=%s rather than the list snapshot', async (steeringActive) => {
        const { http, options } = setup(
            { ...active, agentState: { steeringActive } },
            undefined,
            { ...active, agentState: { steeringActive: !steeringActive } }
        )
        expect((await pingPeer({ ...options, deliveryMode: 'auto' })).delivery).toBe(steeringActive ? 'steered' : 'accepted')
        expect(http.post.mock.calls.filter(([url]) => url.endsWith('/steer'))).toHaveLength(steeringActive ? 1 : 0)
    })

    it.each([true, false])('auto queues after resume even with Codex steeringActive=%s', async (steeringActive) => {
        let resumed = false
        const http = createHttpMock({
            get: (url) => url.endsWith('/api/sessions')
                ? { status: 200, data: { sessions: [{ ...active, active: false }] } }
                : { status: 200, data: { session: { ...active, active: resumed, agentState: { steeringActive: resumed && steeringActive } } } },
            post: (url) => {
                if (url.endsWith('/api/auth')) return { status: 200, data: { token: 'jwt' } }
                if (url.endsWith('/resume')) {
                    resumed = true
                    return { status: 200, data: { type: 'success', sessionId } }
                }
                if (url.endsWith('/messages')) return { status: 200, data: { ok: true } }
                if (url.endsWith('/steer')) return { status: 200, data: { status: 'steered' } }
                throw new Error(`Unexpected POST ${url}`)
            }
        })
        const result = await pingPeer({
            sessionIdPrefix: sessionId, message: 'update', deliveryMode: 'auto', wake: true,
            apiUrl: 'http://hub.test', accessToken: 'tok', http: http as never
        })
        expect(result.resumed).toBe(true)
        expect(result.delivery).toBe('accepted')
        expect(http.post.mock.calls.filter(([url]) => url.endsWith('/resume'))).toHaveLength(1)
        expect(http.post.mock.calls.filter(([url]) => url.endsWith('/messages'))).toHaveLength(1)
        expect(http.post.mock.calls.filter(([url]) => url.endsWith('/steer'))).toHaveLength(0)
    })

    it.each([
        { flavor: 'codex' },
        { flavor: 'pi', piSessionId: 'pi-thread' },
        { flavor: 'cursor', cursorSessionProtocol: 'acp' as const },
        { flavor: 'claude' },
        { flavor: 'opencode' }
    ])('steers an ackable message in $flavor using its localId', async (metadata) => {
        const { http, options } = setup({ ...active, metadata })
        const result = await pingPeer({ ...options, deliveryMode: 'steer' })
        expect(result.delivery).toBe('steered')
        const body = http.post.mock.calls[1]?.[1] as { text: string; localId: string }
        expect(body.text).toBe(options.message)
        expect(body.localId).toMatch(/^ping-peer-[0-9a-f-]{36}$/)
        expect(result.localId).toBe(body.localId)
        expect(http.post.mock.calls[2]?.[0]).toBe(
            `http://hub.test/api/sessions/${sessionId}/messages/${body.localId}/steer`
        )
        expect(http.post).toHaveBeenCalledTimes(3)
    })

    it.each([undefined, 'auto', 'steer'] as const)('reports a message consumed before %s steer without claiming it was steered', async (deliveryMode) => {
        const { options } = setup(active, { status: 200, data: { status: 'invoked' } })
        expect((await pingPeer({ ...options, deliveryMode })).delivery).toBe('invoked')
    })

    it.each([
        { ...active, active: false },
        { ...active, thinking: false, agentState: { steeringActive: false } },
        { ...active, metadata: { flavor: 'gemini' } },
        { ...active, metadata: { flavor: 'cursor', cursorSessionProtocol: 'stream-json' as const } },
        { ...active, metadata: { flavor: 'cursor', cursorSessionId: 'legacy' } },
        { ...active, agentState: { controlledByUser: true } }
    ])('rejects an unavailable steer before sending or resuming: %j', async (session) => {
        const { http, options } = setup(session)
        await expect(pingPeer({ ...options, deliveryMode: 'steer' })).rejects.toThrow(/no message sent/)
        expect(http.post.mock.calls.map(([url]) => url)).toEqual(['http://hub.test/api/auth'])
    })

    it('accepts a concurrent Codex turn even when thinking is false', async () => {
        const { options } = setup({
            ...active, thinking: false, agentState: { steeringActive: true, controlledByUser: true },
            metadata: { flavor: 'codex', capabilities: { concurrentClients: true } }
        })
        expect((await pingPeer({ ...options, deliveryMode: 'steer' })).delivery).toBe('steered')
    })

    it.each([
        { flavor: 'codex', steeringActive: false },
        { flavor: 'codex', steeringActive: undefined },
        { flavor: 'cursor', steeringActive: false },
        { flavor: 'cursor', steeringActive: undefined },
        { flavor: 'opencode', steeringActive: false },
        { flavor: 'opencode', steeringActive: undefined }
    ])('does not send to a thinking $flavor peer with steeringActive=$steeringActive', async ({ flavor, steeringActive }) => {
        const { http, options } = setup({
            ...active, metadata: { flavor }, agentState: { steeringActive }
        })
        await expect(pingPeer({ ...options, deliveryMode: 'steer' })).rejects.toThrow(/no message sent/)
        expect(http.post.mock.calls.map(([url]) => url)).toEqual(['http://hub.test/api/auth'])
    })

    it('uses thinking rather than steeringActive for an active Pi turn', async () => {
        const { options } = setup({
            ...active, agentState: { steeringActive: false },
            metadata: { flavor: 'pi', piSessionId: 'pi-thread' }
        })
        expect((await pingPeer({ ...options, deliveryMode: 'steer' })).delivery).toBe('steered')
    })

    it('does not send to an idle Pi peer even if steeringActive is true', async () => {
        const { http, options } = setup({
            ...active, thinking: false, metadata: { flavor: 'pi', piSessionId: 'pi-thread' }
        })
        await expect(pingPeer({ ...options, deliveryMode: 'steer' })).rejects.toThrow(/no message sent/)
        expect(http.post.mock.calls.map(([url]) => url)).toEqual(['http://hub.test/api/auth'])
    })

    it('validates delivery mode before making requests', async () => {
        const { http, options } = setup()
        await expect(pingPeer({ ...options, deliveryMode: 'interrupt' as never })).rejects.toThrow(
            'deliveryMode must be auto, queue or steer'
        )
        expect(http.post).not.toHaveBeenCalled()
        expect(http.get).not.toHaveBeenCalled()
    })

    describe.each([undefined, 'auto', 'steer'] as const)('selected steer with %s delivery', (deliveryMode) => {
        it.each([
            { status: 200, data: { status: 'failed', error: 'No active turn' } },
            { status: 200, data: { status: 'failed', error: 'Message not in queue' } },
            { status: 409, data: { error: 'Session inactive' } },
            new Error('Request timed out')
        ])('preserves the single submission when steer is unconfirmed: %j', async (failure) => {
            const { http, options } = setup(active, failure)
            if (deliveryMode === 'steer') {
                await expect(pingPeer({ ...options, deliveryMode })).rejects.toThrow(
                    /Message accepted \(localId=ping-peer-.+\), but steer was not confirmed: .*Do not resend automatically/
                )
            } else {
                expect((await pingPeer({ ...options, deliveryMode })).delivery).toBe('accepted')
            }
            expect(http.post.mock.calls.filter(([url]) => url.endsWith('/messages'))).toHaveLength(1)
            expect(http.post.mock.calls.filter(([url]) => url.endsWith('/steer'))).toHaveLength(1)
        })

        it('does not steer or resend when the initial send times out', async () => {
            const { http, options } = setup()
            http.post.mockImplementationOnce(async () => ({ status: 200, data: { token: 'jwt' } }))
            http.post.mockImplementationOnce(async () => { throw new Error('Request timed out') })
            await expect(pingPeer({ ...options, deliveryMode })).rejects.toThrow(
                /Send not confirmed \(localId=ping-peer-.+\).*Do not resend automatically/
            )
            expect(http.post).toHaveBeenCalledTimes(2)
        })

        it.each([
            { status: 500, data: { error: 'Publish failed' } },
            { status: 200, data: { ok: false } }
        ])('retains the localId when the initial send response does not confirm acceptance: %j', async (response) => {
            const { http, options } = setup()
            http.post.mockImplementationOnce(async () => ({ status: 200, data: { token: 'jwt' } }))
            http.post.mockImplementationOnce(async () => response)
            await expect(pingPeer({ ...options, deliveryMode })).rejects.toThrow(
                /Send not confirmed \(localId=ping-peer-.+\).*Do not resend automatically/
            )
            expect(http.post).toHaveBeenCalledTimes(2)
        })
    })

    it('does not attempt steering when a queue submission fails', async () => {
        const { http, options } = setup()
        http.post.mockImplementationOnce(async () => ({ status: 200, data: { token: 'jwt' } }))
        http.post.mockImplementationOnce(async () => ({ status: 500, data: { error: 'Publish failed' } }))
        await expect(pingPeer({ ...options, deliveryMode: 'queue' })).rejects.toMatchObject({
            code: 'send_failed', message: 'send failed: Publish failed'
        })
        expect(http.post).toHaveBeenCalledTimes(2)
    })
})

describe('formatPeerSessionsList', () => {
    it('formats newest-first peer rows with id prefix and metadata', async () => {
        const { formatPeerSessionsList } = await import('./pingPeer')
        const text = formatPeerSessionsList([
            {
                id: 'aaaaaaaa-1111-1111-1111-111111111111',
                active: false,
                updatedAt: 100,
                metadata: { name: 'Old', flavor: 'claude' }
            },
            {
                id: 'bbbbbbbb-2222-2222-2222-222222222222',
                active: true,
                thinking: true,
                updatedAt: 200,
                machineLabel: 'studio',
                metadata: { name: 'Fresh', flavor: 'cursor', path: '/repo/app', machineId: 'm-1' }
            }
        ], { includeInactive: true })
        const lines = text.split('\n')
        expect(lines[0]).toContain('bbbbbbbb-2222-2222-2222-222222222222')
        expect(lines[0]).toContain('busy')
        expect(lines[0]).toContain('flavor=cursor')
        expect(lines[0]).toContain('machine=studio')
        expect(lines[0]).toContain('cwd=/repo/app')
        expect(lines[0]).toContain('Fresh')
        expect(lines[1]).toContain('aaaaaaaa-1111-1111-1111-111111111111')
        expect(lines[1]).toContain('inactive')
        expect(lines.at(-1)).toMatch(/not a recipient list/)
    })

    it('marks peers sharing the caller machine and cwd', async () => {
        const { formatPeerSessionsList } = await import('./pingPeer')
        const selfId = 'cccccccc-3333-3333-3333-333333333333'
        const text = formatPeerSessionsList([
            { id: selfId, active: true, updatedAt: 3, metadata: { machineId: 'm-1', path: '/repo' } },
            { id: 'aaaaaaaa-1111-1111-1111-111111111111', active: true, updatedAt: 2, metadata: { name: 'Same', machineId: 'm-1', path: '/repo' } },
            { id: 'bbbbbbbb-2222-2222-2222-222222222222', active: true, updatedAt: 1, metadata: { name: 'Elsewhere', machineId: 'm-2', path: '/repo' } }
        ], { excludeSessionId: selfId })
        const lines = text.split('\n')
        expect(lines[0]).toContain('[same-machine, same-cwd]')
        expect(lines[1]).not.toContain('same-')
        expect(text).not.toContain(selfId)
    })

    it('emits full session ids so colliding 8-char prefixes stay resolvable', async () => {
        const { formatPeerSessionsList } = await import('./pingPeer')
        const text = formatPeerSessionsList([
            {
                id: 'aaaaaaaa-1111-1111-1111-111111111111',
                active: true,
                updatedAt: 2,
                metadata: { name: 'A', flavor: 'claude' }
            },
            {
                id: 'aaaaaaaa-2222-2222-2222-222222222222',
                active: true,
                updatedAt: 1,
                metadata: { name: 'B', flavor: 'cursor' }
            }
        ])
        expect(text).toContain('aaaaaaaa-1111-1111-1111-111111111111')
        expect(text).toContain('aaaaaaaa-2222-2222-2222-222222222222')
        expect(text.split('\n')).toHaveLength(3)
    })

    it('uses summary.text when name is unset and collapses multiline titles', async () => {
        const { formatPeerSessionsList, resolvePeerSessionLabel } = await import('./pingPeer')
        const session = {
            id: 'dddddddd-4444-4444-4444-444444444444',
            active: true,
            updatedAt: 50,
            metadata: {
                flavor: 'codex',
                summary: { text: 'Peer\nwith\ttabs' },
                path: '/home/user/projects/widget'
            }
        }
        expect(resolvePeerSessionLabel(session)).toBe('Peer with tabs')
        const text = formatPeerSessionsList([session])
        expect(text).toContain('Peer with tabs')
        expect(text.split('\n')).toHaveLength(2)
        expect(text).not.toContain('(unnamed)')
    })

    it('falls back to path basename then id prefix', async () => {
        const { resolvePeerSessionLabel } = await import('./pingPeer')
        expect(resolvePeerSessionLabel({
            id: 'eeeeeeee-5555-5555-5555-555555555555',
            active: true,
            metadata: { path: '/tmp/my-worktree' }
        })).toBe('my-worktree')
        expect(resolvePeerSessionLabel({
            id: 'ffffffff-6666-6666-6666-666666666666',
            active: true,
            metadata: null
        })).toBe('ffffffff')
        expect(resolvePeerSessionLabel({
            id: 'aaaaaaaa-7777-7777-7777-777777777777',
            active: true,
            metadata: { path: 'C:\\Users\\me\\repo' }
        })).toBe('repo')
    })

    it('respects maxRows and empty list', async () => {
        const { formatPeerSessionsList } = await import('./pingPeer')
        expect(formatPeerSessionsList([])).toContain('No active peer sessions')
        expect(formatPeerSessionsList([], { includeInactive: true })).toContain('No peer sessions')
        const many = Array.from({ length: 5 }, (_, i) => ({
            id: `${String(i).padStart(8, '0')}-0000-0000-0000-000000000000`,
            active: true,
            updatedAt: i,
            metadata: { name: `S${i}`, flavor: 'pi' as string | null }
        }))
        const text = formatPeerSessionsList(many, { maxRows: 2 })
        expect(text.split('\n').filter((l) => l.includes('flavor='))).toHaveLength(2)
    })

    it('omits the calling session even when it is newest', async () => {
        const { formatPeerSessionsList } = await import('./pingPeer')
        const selfId = 'cccccccc-3333-3333-3333-333333333333'
        const text = formatPeerSessionsList([
            {
                id: selfId,
                active: true,
                updatedAt: 300,
                metadata: { name: 'Self', flavor: 'cursor' }
            },
            {
                id: 'bbbbbbbb-2222-2222-2222-222222222222',
                active: true,
                updatedAt: 200,
                metadata: { name: 'Peer', flavor: 'claude' }
            }
        ], { excludeSessionId: selfId })
        expect(text).not.toContain('cccccccc-3333-3333-3333-333333333333')
        expect(text).not.toContain('Self')
        expect(text).toContain('bbbbbbbb-2222-2222-2222-222222222222')
        expect(text).toContain('Peer')
    })

    it('hasMore marks overflow without requiring an exact omitted count', async () => {
        const { formatPeerSessionsList } = await import('./pingPeer')
        const text = formatPeerSessionsList([
            {
                id: 'aaaaaaaa-1111-1111-1111-111111111111',
                active: true,
                updatedAt: 1,
                metadata: { name: 'Only', flavor: 'claude' }
            }
        ], { maxRows: 1, hasMore: true })
        expect(text).toContain('Only')
        expect(text).toMatch(/more sessions available/)
    })

    it('peerListFetchLimit pads for caller exclusion and overflow probe', async () => {
        const { peerListFetchLimit } = await import('./pingPeer')
        expect(peerListFetchLimit(100, { excludeCaller: true })).toBe(102)
        expect(peerListFetchLimit(100)).toBe(101)
        expect(peerListFetchLimit(499, { excludeCaller: true })).toBe(500)
    })

    it('dense layout uses a legend and compact a|i rows for MCP context', async () => {
        const { formatPeerSessionsList } = await import('./pingPeer')
        const longTitle = `ExcuseMe ${'x'.repeat(120)}`
        const text = formatPeerSessionsList([
            {
                id: '3df6f984-44f4-4885-8a87-86fc4fedf833',
                active: false,
                updatedAt: 1,
                metadata: { name: longTitle, flavor: 'cursor' }
            },
            {
                id: 'aaaaaaaa-1111-1111-1111-111111111111',
                active: true,
                updatedAt: 2,
                metadata: { name: 'Hot', flavor: 'claude' }
            }
        ], { dense: true, preserveOrder: true, maxRows: 2 })
        const lines = text.split('\n')
        expect(lines[0]).toBe('# id a=active|i=inactive flavor title')
        expect(lines[1]).toBe(
            `3df6f984-44f4-4885-8a87-86fc4fedf833 i cursor ${longTitle.slice(0, 72)}`
        )
        expect(lines[2]).toBe('aaaaaaaa-1111-1111-1111-111111111111 a claude Hot')
        expect(text).not.toContain('active=')
        expect(text).not.toContain('flavor=')
    })

    it('dense truncation drops a whole emoji that would straddle the 72-unit cutoff', async () => {
        const { resolvePeerSessionLabel } = await import('./pingPeer')
        const emoji = '\u{1F600}' // 😀 — two UTF-16 units
        const straddling = `${'a'.repeat(71)}${emoji}` // 73 units
        const fitting = `${'a'.repeat(70)}${emoji}` // 72 units
        const session = (name: string) => ({
            id: 'dddddddd-4444-4444-4444-444444444444',
            active: false,
            updatedAt: 1,
            metadata: { name, flavor: 'cursor' }
        })
        const dropped = resolvePeerSessionLabel(session(straddling), { maxChars: 72 })
        expect(dropped).toBe('a'.repeat(71))
        expect(dropped).not.toMatch(/\uFFFD/)
        expect(dropped.includes('\uD83D') || dropped.includes('\uDE00')).toBe(false)
        expect(resolvePeerSessionLabel(session(fitting), { maxChars: 72 })).toBe(fitting)
    })

    it('dense overflow footer stays short', async () => {
        const { formatPeerSessionsList } = await import('./pingPeer')
        const text = formatPeerSessionsList([
            {
                id: 'aaaaaaaa-1111-1111-1111-111111111111',
                active: true,
                updatedAt: 1,
                metadata: { name: 'Only', flavor: 'claude' }
            }
        ], { dense: true, maxRows: 1, hasMore: true })
        expect(text.split('\n').at(-1)).toBe('…+')
    })

    it('dense rows strip terminal controls from titles', async () => {
        const { formatPeerSessionsList } = await import('./pingPeer')
        const dirty = 'Restore\u001b[31m staging\u001b[0m\u0007'
        const text = formatPeerSessionsList([
            {
                id: 'bbbbbbbb-2222-2222-2222-222222222222',
                active: false,
                updatedAt: 1,
                metadata: { name: dirty, flavor: 'codex' }
            }
        ], { dense: true, maxRows: 1 })
        expect(text).not.toMatch(/\u001b|\u0007/)
        expect(text).toContain('Restore staging')
    })

    it('verbose rows sanitize promptTitle controls via shared label', async () => {
        const { formatPeerSessionsList, resolvePeerSessionLabel } = await import('./pingPeer')
        const dirty = 'Scout\u001b[31m hetzner\u001b[0m\u0007'
        const session = {
            id: 'cccccccc-3333-3333-3333-333333333333',
            active: true,
            updatedAt: 1,
            metadata: { promptTitle: dirty, flavor: 'cursor', path: '/tmp/x' }
        }
        expect(resolvePeerSessionLabel(session)).toBe('Scout hetzner')
        const text = formatPeerSessionsList([session])
        expect(text).not.toMatch(/\u001b|\u0007/)
        expect(text).toContain('Scout hetzner')
        expect(text).not.toContain('(unnamed)')
    })

    it('empty search miss message strips terminal controls from the echoed query', async () => {
        const { formatPeerSessionsList, formatSearchPeersEmptyMessage } = await import('./pingPeer')
        const dirty = 'Scout\u001b[31m hetzner\u001b[0m\u0007'
        expect(formatSearchPeersEmptyMessage(dirty)).toBe("No peer sessions matched query 'Scout hetzner'.")
        expect(formatSearchPeersEmptyMessage('\u0007')).toBe('No peer sessions matched the query.')
        const text = formatPeerSessionsList([], {
            dense: true,
            emptyMessage: formatSearchPeersEmptyMessage(dirty)
        })
        expect(text).not.toMatch(/\u001b|\u0007/)
        expect(text).toContain("No peer sessions matched query 'Scout hetzner'.")
    })

    it('sanitizes emptyMessage at the list writer even if a caller forgets the helper', async () => {
        const { formatPeerSessionsList } = await import('./pingPeer')
        const text = formatPeerSessionsList([], {
            dense: true,
            emptyMessage: "No peer sessions matched query 'Scout\u001b[31m x\u001b[0m\u0007'."
        })
        expect(text).not.toMatch(/\u001b|\u0007/)
        expect(text).toMatch(/No peer sessions matched query 'Scout x\s*'\./)
    })
})

describe('listPeerSessions auth failures', () => {
    it('hints at auth login and hub URL when JWT exchange fails', async () => {
        const { listPeerSessions, PingPeerError } = await import('./pingPeer')
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 401, data: { error: 'invalid token' } }
                }
                throw new Error(`unexpected POST ${url}`)
            }
        })

        let caught: unknown
        try {
            await listPeerSessions({
                accessToken: 'bad',
                apiUrl: 'http://remote-hub:3006',
                http: http as never
            })
        } catch (error) {
            caught = error
        }
        expect(caught).toBeInstanceOf(PingPeerError)
        const message = (caught as InstanceType<typeof PingPeerError>).message
        expect(message).toMatch(/auth login|CLI_API_TOKEN/i)
        expect(message).toContain('http://remote-hub:3006')
        expect(message).toMatch(/list_peers|MCP/i)
    })

    it('hints when CLI_API_TOKEN is missing', async () => {
        const { listPeerSessions, PingPeerError } = await import('./pingPeer')
        const { configuration } = await import('@/configuration')
        const previous = configuration.cliApiToken
        configuration._setCliApiToken('')
        let caught: unknown
        try {
            await listPeerSessions({
                apiUrl: 'http://hub.test',
                accessToken: '   '
            })
        } catch (error) {
            caught = error
        } finally {
            configuration._setCliApiToken(previous)
        }
        expect(caught).toBeInstanceOf(PingPeerError)
        const message = (caught as InstanceType<typeof PingPeerError>).message
        expect(message).toMatch(/auth login/i)
        expect(message).toMatch(/HAPI_API_URL/)
        expect(message).toMatch(/CLI_API_TOKEN|auth login/i)
    })
})

describe('listSessions query params', () => {
    it('listPeerSessions sends limit + order=updatedAt; pingPeer omits limit', async () => {
        const { listPeerSessions, pingPeer } = await import('./pingPeer')
        const listParams: Array<Record<string, unknown> | undefined> = []
        const pingParams: Array<Record<string, unknown> | undefined> = []
        const sessionId = 'zzzzzzzz-9999-9999-9999-999999999999'

        const listHttp = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url, config) => {
                if (url.endsWith('/api/sessions')) {
                    listParams.push(config?.params)
                    return {
                        status: 200,
                        data: { sessions: [{ id: sessionId, active: true, updatedAt: 1, metadata: { name: 'Z', machineId: 'machine-1234' } }] }
                    }
                }
                if (url.endsWith('/api/machines')) {
                    return { status: 200, data: { machines: [{ id: 'machine-1234', metadata: { host: 'studio.local' } }] } }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })
        const listed = await listPeerSessions({
            apiUrl: 'http://hub.test',
            accessToken: 'tok',
            http: listHttp as never,
            limit: 40
        })
        expect(listParams[0]).toEqual({ limit: 40, order: 'updatedAt', active: 'true' })
        expect(listed[0]?.machineLabel).toBe('studio.local')

        await listPeerSessions({
            apiUrl: 'http://hub.test',
            accessToken: 'tok',
            http: listHttp as never,
            limit: 40,
            includeInactive: true
        })
        expect(listParams[1]).toEqual({ limit: 40, order: 'updatedAt' })

        const pingHttp = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/messages`)) {
                    expect(body).toMatchObject({ text: 'hi' })
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url, config) => {
                if (url.endsWith('/api/sessions') && !url.includes(sessionId)) {
                    pingParams.push(config?.params)
                    return {
                        status: 200,
                        data: {
                            sessions: Array.from({ length: 501 }, (_, i) => ({
                                id: i === 500 ? sessionId : `${String(i).padStart(8, '0')}-0000-0000-0000-000000000000`,
                                active: true,
                                updatedAt: i,
                                metadata: { name: `S${i}` }
                            }))
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}`)) {
                    return {
                        status: 200,
                        data: { session: { id: sessionId, active: true, metadata: { name: 'Target' } } }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })
        const result = await pingPeer({
            sessionIdPrefix: sessionId,
            message: 'hi',
            apiUrl: 'http://hub.test',
            accessToken: 'tok',
            http: pingHttp as never
        })
        expect(result.sessionId).toBe(sessionId)
        expect(pingParams[0]).toBeUndefined()
    })

    it('attributes via CLI peer-messages when authenticatedSourceSessionId is set', async () => {
        const targetId = '05d9f0f2-9273-4137-933c-07459a1146a2'
        const sourceId = '6212dae5-8a60-4284-b7a5-c09aa3571ce4'

        const http = createHttpMock({
            post: (url, body, config) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/cli/sessions/${sourceId}/peer-messages`)) {
                    expect(body).toMatchObject({
                        targetSessionId: targetId,
                        text: 'handoff'
                    })
                    expect(typeof (body as { localId?: unknown }).localId).toBe('string')
                    expect((body as { deliveryMode?: unknown }).deliveryMode).toBeUndefined()
                    expect(config?.headers?.Authorization).toBe('Bearer tok')
                    expect(config?.headers?.[HAPI_PEER_DELIVERY_HEADER]).toBeUndefined()
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/sessions')) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{
                                id: targetId,
                                active: true,
                                metadata: { name: 'Target' }
                            }]
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${targetId}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: targetId,
                                active: true,
                                metadata: { name: 'Target' }
                            }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await pingPeer({
            sessionIdPrefix: '05d9f0f2',
            message: 'handoff',
            accessToken: 'tok',
            authenticatedSourceSessionId: sourceId,
            apiUrl: 'http://127.0.0.1:3006',
            http: http as never
        })
    })


    it('attributes + steers Pi without sending deliveryMode on peer-messages', async () => {
        const targetId = '05d9f0f2-9273-4137-933c-07459a1146a2'
        const sourceId = '6212dae5-8a60-4284-b7a5-c09aa3571ce4'
        let peerBody: unknown
        const http = createHttpMock({
            post: (url, body, config) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/cli/sessions/${sourceId}/peer-messages`)) {
                    peerBody = body
                    expect((body as { deliveryMode?: unknown }).deliveryMode).toBeUndefined()
                    expect(config?.headers?.Authorization).toBe('Bearer tok')
                    return { status: 200, data: { ok: true } }
                }
                if (url.includes('/messages/') && url.endsWith('/steer')) {
                    return { status: 200, data: { status: 'steered' } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/sessions') || url.endsWith(`/api/sessions/${targetId}`)) {
                    const session = {
                        id: targetId,
                        active: true,
                        thinking: true,
                        metadata: {
                            name: 'Pi Peer',
                            flavor: 'pi',
                            // Avoid waitForPiReady polling in this unit test.
                            piSessionId: 'pi-ready-1'
                        }
                    }
                    return {
                        status: 200,
                        data: url.endsWith('/api/sessions')
                            ? { sessions: [session] }
                            : { session }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await pingPeer({
            sessionIdPrefix: targetId,
            message: 'mid-turn note',
            deliveryMode: 'steer',
            accessToken: 'tok',
            authenticatedSourceSessionId: sourceId,
            apiUrl: 'http://127.0.0.1:3006',
            http: http as never
        })
        expect(result.delivery).toBe('steered')
        expect(peerBody).toMatchObject({
            targetSessionId: targetId,
            text: 'mid-turn note'
        })
        expect((peerBody as { deliveryMode?: unknown }).deliveryMode).toBeUndefined()
        expect(http.post.mock.calls.some(([url]) => String(url).endsWith('/steer'))).toBe(true)
    })

it('resolves by agentSessionId prefix and posts to the current hub id', async () => {
        const hubId = 'cccccccc-3333-3333-3333-333333333333'
        const agentSessionId = '05d9f0f2-durable-cursor-thread'
        const http = createHttpMock({
            post: (url, body, config) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith(`/api/sessions/${hubId}/messages`)) {
                    expect(body).toMatchObject({ text: 'via agentSessionId' })
                    expect(typeof (body as { localId?: unknown }).localId).toBe('string')
                    expect(config?.headers?.[HAPI_PEER_DELIVERY_HEADER])
                        .toBe(HAPI_PEER_DELIVERY_HEADER_VALUE)
                    return { status: 200, data: { ok: true } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url) => {
                if (url.endsWith('/api/sessions') && !url.includes(hubId)) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{
                                id: hubId,
                                active: true,
                                metadata: {
                                    name: 'Orchestrator',
                                    flavor: 'cursor',
                                    agentSessionId
                                }
                            }]
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${hubId}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: hubId,
                                active: true,
                                metadata: {
                                    name: 'Orchestrator',
                                    flavor: 'cursor',
                                    agentSessionId
                                }
                            }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await pingPeer({
            sessionIdPrefix: '05d9f0f2',
            message: 'via agentSessionId',
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(result.sessionId).toBe(hubId)
        expect(result.name).toBe('Orchestrator')
    })
})


describe('HAPI_DISABLE_PEER_TOOLS kill switch', () => {
    const original = process.env.HAPI_DISABLE_PEER_TOOLS

    beforeEach(() => {
        process.env.HAPI_DISABLE_PEER_TOOLS = '1'
    })

    afterEach(() => {
        if (original === undefined) {
            delete process.env.HAPI_DISABLE_PEER_TOOLS
        } else {
            process.env.HAPI_DISABLE_PEER_TOOLS = original
        }
    })

    it('pingPeer refuses before any network call', async () => {
        await expect(pingPeer({ sessionIdPrefix: 'abc', message: 'hi' }))
            .rejects.toMatchObject({ code: 'disabled' })
    })

    it('inspectPeer refuses before any network call', async () => {
        await expect(inspectPeer({ sessionIdPrefix: 'abc' }))
            .rejects.toMatchObject({ code: 'disabled' })
    })

    it('listPeerSessions refuses before any network call', async () => {
        await expect(listPeerSessions()).rejects.toMatchObject({ code: 'disabled' })
    })

    it('searchPeerSessions refuses before any network call', async () => {
        const { searchPeerSessions } = await import('./pingPeer')
        await expect(searchPeerSessions({ query: 'hetzner' })).rejects.toMatchObject({ code: 'disabled' })
    })

    it('maps the disabled code to the usage exit code', () => {
        expect(exitCodeForPingPeerError(new PingPeerError('disabled', 'disabled on this machine'))).toBe(2)
    })
})

describe('searchPeerSessions', () => {
    it('POSTs /api/sessions/search with q + limit in JSON body', async () => {
        const { searchPeerSessions } = await import('./pingPeer')
        let captured: { url?: string; body?: unknown } = {}
        const http = createHttpMock({
            post: (url, body) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith('/api/sessions/search')) {
                    captured = { url, body }
                    return {
                        status: 200,
                        data: {
                            sessions: [{
                                id: '08461427-9b0e-48c2-82cc-cbb5fad1c148',
                                active: false,
                                updatedAt: 10,
                                metadata: { name: 'Arthur Scout deploy (hetzner)', path: '/tmp', flavor: 'cursor' }
                            }],
                            q: 'hetzner'
                        }
                    }
                }
                throw new Error(`unexpected POST ${url}`)
            }
        })
        const sessions = await searchPeerSessions({
            query: 'hetzner',
            limit: 15,
            apiUrl: 'http://hub.test',
            accessToken: 'tok',
            http: http as never
        })
        expect(captured.url).toBe('http://hub.test/api/sessions/search')
        expect(captured.body).toEqual({ q: 'hetzner', limit: 15 })
        expect(sessions).toHaveLength(1)
        expect(sessions[0]!.id).toMatch(/^08461427/)
    })

    it('rejects empty query', async () => {
        const { searchPeerSessions, PingPeerError } = await import('./pingPeer')
        await expect(searchPeerSessions({
            query: '   ',
            apiUrl: 'http://hub.test',
            accessToken: 'tok'
        })).rejects.toBeInstanceOf(PingPeerError)
    })

    it('maps search HTTP failures without a blanket reauth hint', async () => {
        const { searchPeerSessions, PingPeerError } = await import('./pingPeer')
        const makeHttp = (status: number) => createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                if (url.endsWith('/api/sessions/search')) {
                    return { status, data: { error: `boom-${status}` } }
                }
                throw new Error(`unexpected POST ${url}`)
            }
        })

        await expect(searchPeerSessions({
            query: 'hetzner',
            apiUrl: 'http://hub.test',
            accessToken: 'tok',
            http: makeHttp(401) as never
        })).rejects.toMatchObject({
            code: 'auth_failed',
            message: expect.stringMatching(/credentials|auth login/i)
        })

        await expect(searchPeerSessions({
            query: 'hetzner',
            apiUrl: 'http://hub.test',
            accessToken: 'tok',
            http: makeHttp(503) as never
        })).rejects.toMatchObject({
            code: 'send_failed',
            message: expect.stringMatching(/hub unavailable/i)
        })
        await expect(searchPeerSessions({
            query: 'hetzner',
            apiUrl: 'http://hub.test',
            accessToken: 'tok',
            http: makeHttp(503) as never
        })).rejects.toSatisfy((error: unknown) => !(error instanceof PingPeerError && /auth login|credentials/i.test(error.message)))

        await expect(searchPeerSessions({
            query: 'hetzner',
            apiUrl: 'http://hub.test',
            accessToken: 'tok',
            http: makeHttp(404) as never
        })).rejects.toMatchObject({
            code: 'not_found',
            message: expect.stringMatching(/search endpoint|older hub/i)
        })
        await expect(searchPeerSessions({
            query: 'hetzner',
            apiUrl: 'http://hub.test',
            accessToken: 'tok',
            http: makeHttp(404) as never
        })).rejects.toSatisfy((error: unknown) => !(error instanceof PingPeerError && /auth login|credentials/i.test(error.message)))
    })
})
