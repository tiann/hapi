import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
    PingPeerError,
    formatInspectPeerReport,
    type InspectPeerResult,
    inspectPeer,
    type PingPeerSessionSummary
} from './pingPeer'

type MockResponse = {
    status: number
    data: unknown
}

function createHttpMock(handlers: {
    post?: (url: string, body?: unknown) => MockResponse | Promise<MockResponse>
    get?: (url: string, config?: { params?: Record<string, unknown> }) => MockResponse | Promise<MockResponse>
}) {
    return {
        post: vi.fn(async (url: string, body?: unknown) => {
            if (!handlers.post) {
                throw new Error(`unexpected POST ${url}`)
            }
            return handlers.post(url, body)
        }),
        get: vi.fn(async (url: string, config?: { params?: Record<string, unknown> }) => {
            if (!handlers.get) {
                throw new Error(`unexpected GET ${url}`)
            }
            return handlers.get(url, config)
        })
    }
}

describe('inspectPeer', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('loads metadata and recent messages without calling resume', async () => {
        const sessionId = '7d55ed21-8a9f-4309-b4f8-30069df36b4b'
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url, config) => {
                if (url.endsWith('/api/sessions')) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{
                                id: sessionId,
                                active: false,
                                updatedAt: 1_700_000_000_000,
                                metadata: {
                                    name: 'hub runner version governance',
                                    flavor: 'cursor',
                                    path: '/home/heavygee/coding/hapi'
                                }
                            } satisfies PingPeerSessionSummary]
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
                                thinking: false,
                                updatedAt: 1_700_000_000_000,
                                metadata: {
                                    name: 'hub runner version governance',
                                    flavor: 'cursor',
                                    path: '/home/heavygee/coding/hapi',
                                    lifecycleState: 'archived'
                                }
                            }
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/messages`)) {
                    expect(config?.params).toEqual({ limit: 100 })
                    return {
                        status: 200,
                        data: {
                            messages: [
                                {
                                    id: 'm1',
                                    createdAt: 1_700_000_000_100,
                                    content: {
                                        role: 'user',
                                        content: { text: 'status on runner versions?' }
                                    }
                                },
                                {
                                    id: 'm2',
                                    createdAt: 1_700_000_000_200,
                                    content: {
                                        role: 'agent',
                                        content: {
                                            type: 'codex',
                                            data: {
                                                type: 'message',
                                                message: 'Looking into it.'
                                            }
                                        }
                                    }
                                }
                            ],
                            page: { hasMore: false }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await inspectPeer({
            sessionIdPrefix: sessionId,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(result.sessionId).toBe(sessionId)
        expect(result.name).toBe('hub runner version governance')
        expect(result.active).toBe(false)
        expect(result.flavor).toBe('cursor')
        expect(result.path).toBe('/home/heavygee/coding/hapi')
        expect(result.messages).toHaveLength(2)
        expect(result.messageTotal).toBeNull()
        expect(result.rowsScanned).toBe(2)
        expect(result.snippetsSkipped).toBe(0)
        expect(result.messages[0]).toMatchObject({
            role: 'user',
            text: 'status on runner versions?'
        })
        expect(result.messages[1]?.text).toContain('Looking into it.')

        // Read-only: never resume
        expect(http.post).toHaveBeenCalledTimes(1)
        expect(http.post.mock.calls[0]![0]).toContain('/api/auth')
        expect(http.post.mock.calls.some((call) => String(call[0]).includes('/resume'))).toBe(false)
    })

    it('respects messageLimit and refuses empty prefix', async () => {
        await expect(inspectPeer({
            sessionIdPrefix: '  ',
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: createHttpMock({}) as never
        })).rejects.toMatchObject({ code: 'bad_args' } satisfies Partial<PingPeerError>)

        const sessionId = 'aaaaaaaa-1111-1111-1111-111111111111'
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url, config) => {
                if (url.endsWith('/api/sessions')) {
                    return {
                        status: 200,
                        data: { sessions: [{ id: sessionId, active: true, metadata: { name: 'A' } }] }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}`)) {
                    return {
                        status: 200,
                        data: { session: { id: sessionId, active: true, metadata: { name: 'A' } } }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/messages`)) {
                    expect(config?.params).toEqual({ limit: 100 })
                    return { status: 200, data: { messages: [], page: {} } }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await inspectPeer({
            sessionIdPrefix: 'aaaaaaaa',
            messageLimit: 5,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })
    })

    it('clamps messageLimit to 1..100', async () => {
        const sessionId = 'bbbbbbbb-3333-3333-3333-333333333333'
        const http = createHttpMock({
            post: (url) => {
                if (url.endsWith('/api/auth')) {
                    return { status: 200, data: { token: 'jwt' } }
                }
                throw new Error(`unexpected POST ${url}`)
            },
            get: (url, config) => {
                if (url.endsWith('/api/sessions')) {
                    return {
                        status: 200,
                        data: { sessions: [{ id: sessionId, active: true, metadata: { name: 'C' } }] }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}`)) {
                    return {
                        status: 200,
                        data: { session: { id: sessionId, active: true, metadata: { name: 'C' } } }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/messages`)) {
                    expect(config?.params).toEqual({ limit: 100 })
                    return { status: 200, data: { messages: [], page: {} } }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        await inspectPeer({
            sessionIdPrefix: sessionId,
            messageLimit: 999,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })
    })

    it('accepts a pasted Copy-reference citation as sessionIdPrefix', async () => {
        const sessionId = '7ee03698-0fe7-4f76-b8a8-d84f4eddbf5c'
        const http = createHttpMock({
            post: async () => ({ status: 200, data: { token: 'jwt' } }),
            get: async (url) => {
                if (url.endsWith('/api/sessions')) {
                    return {
                        status: 200,
                        data: {
                            sessions: [
                                {
                                    id: sessionId,
                                    active: true,
                                    thinking: false,
                                    updatedAt: 1,
                                    metadata: { name: 'Coding', flavor: 'codex' }
                                }
                            ]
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
                                thinking: false,
                                updatedAt: 1,
                                metadata: { name: 'Coding', flavor: 'codex' }
                            }
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/messages`)) {
                    return {
                        status: 200,
                        data: { messages: [], page: { hasMore: false } }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await inspectPeer({
            sessionIdPrefix: `See session "Coding" (/sessions/${sessionId}) for context`,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(result.sessionId).toBe(sessionId)
        expect(result.name).toBe('Coding')
    })
})

describe('formatInspectPeerReport', () => {
    it('includes session id and message snippets for agent consumption', () => {
        const result: InspectPeerResult = {
            sessionId: '7d55ed21-8a9f-4309-b4f8-30069df36b4b',
            name: 'hub runner version governance',
            active: true,
            thinking: false,
            flavor: 'cursor',
            path: '/tmp/x',
            machine: 'studio',
            lifecycleState: null,
            pendingRequests: [{ id: 'r1', tool: 'Ba\nsh\u001b[2K', arguments: '{"command":"ls"}' }],
            updatedAt: 1_700_000_000_000,
            messages: [
                { id: '1', role: 'user', text: 'hello', createdAt: 1 },
                { id: '2', role: 'agent', text: 'world', createdAt: 2 }
            ],
            messageTotal: 649,
            snapshotHeadSeq: 649,
            rowsScanned: 40,
            snippetsSkipped: 38,
            hasMore: true
        }
        const report = formatInspectPeerReport(result, { requestArguments: true })
        expect(formatInspectPeerReport(result)).toMatch(/pending request r1: Ba sh$/m)
        expect(report).toContain('7d55ed21-8a9f-4309-b4f8-30069df36b4b')
        expect(report).toContain('hub runner version governance')
        expect(report).toContain('pending request r1: Ba sh {"command":"ls"}')
        expect(report).toContain('[user] hello')
        expect(report).toContain('[agent] world')
        expect(report).toContain('/sessions/7d55ed21-8a9f-4309-b4f8-30069df36b4b')
        expect(report).toContain('messageTotal: 649')
        expect(report).toContain('snippetsSkipped: 38')
        expect(report).toContain('rowsScanned: 40')
    })

    it('scans past non-text rows to fill text snippets and reports skips', async () => {
        const sessionId = 'cccccccc-4444-4444-4444-444444444444'
        const http = createHttpMock({
            post: async () => ({ status: 200, data: { token: 'jwt' } }),
            get: async (url) => {
                if (url.endsWith('/api/sessions')) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{
                                id: sessionId,
                                active: true,
                                metadata: { name: 'Deep', flavor: 'claude' }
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
                                metadata: { name: 'Deep', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/messages`)) {
                    return {
                        status: 200,
                        data: {
                            messages: [
                                {
                                    id: 'tool-1',
                                    createdAt: 1,
                                    content: {
                                        role: 'agent',
                                        content: { type: 'event', data: { type: 'tool_call' } }
                                    }
                                },
                                {
                                    id: 'ready-1',
                                    createdAt: 2,
                                    content: {
                                        role: 'agent',
                                        content: { type: 'event', data: { type: 'ready' } }
                                    }
                                },
                                {
                                    id: 'user-1',
                                    createdAt: 3,
                                    content: {
                                        role: 'user',
                                        content: { text: 'what is the plan?' }
                                    }
                                }
                            ],
                            page: {
                                hasMore: false,
                                totalCount: 649,
                                snapshotHeadSeq: 649
                            }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await inspectPeer({
            sessionIdPrefix: sessionId,
            messageLimit: 5,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(result.messageTotal).toBe(649)
        expect(result.rowsScanned).toBe(3)
        expect(result.snippetsSkipped).toBe(2)
        expect(result.messages).toHaveLength(1)
        expect(result.messages[0]?.text).toBe('what is the plan?')
    })

    it('deduplicates a queued message that reappears on an older page', async () => {
        const sessionId = 'dddddddd-5555-4555-8555-555555555555'
        let messageCalls = 0
        const http = createHttpMock({
            post: async () => ({ status: 200, data: { token: 'jwt' } }),
            get: async (url) => {
                if (url.endsWith('/api/sessions')) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{
                                id: sessionId,
                                active: true,
                                metadata: { name: 'Queued', flavor: 'claude' }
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
                                metadata: { name: 'Queued', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/messages`)) {
                    messageCalls += 1
                    if (messageCalls === 1) {
                        return {
                            status: 200,
                            data: {
                                messages: [
                                    {
                                        id: 'old-1',
                                        createdAt: 1,
                                        content: { role: 'user', content: { text: 'older prompt' } }
                                    },
                                    {
                                        id: 'queued-1',
                                        createdAt: 99,
                                        content: { role: 'user', content: { text: 'queued prompt' } }
                                    }
                                ],
                                page: {
                                    hasMore: true,
                                    nextBeforeAt: 1,
                                    nextBeforeSeq: 1,
                                    totalCount: 3,
                                    snapshotHeadSeq: 3
                                }
                            }
                        }
                    }
                    return {
                        status: 200,
                        data: {
                            messages: [
                                {
                                    id: 'queued-1',
                                    createdAt: 99,
                                    content: { role: 'user', content: { text: 'queued prompt' } }
                                },
                                {
                                    id: 'older-2',
                                    createdAt: 0,
                                    content: { role: 'user', content: { text: 'even older' } }
                                }
                            ],
                            page: {
                                hasMore: false,
                                totalCount: 3,
                                snapshotHeadSeq: 3
                            }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await inspectPeer({
            sessionIdPrefix: sessionId,
            messageLimit: 5,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(messageCalls).toBe(2)
        expect(result.messages.filter((m) => m.id === 'queued-1')).toHaveLength(1)
        expect(result.messages.map((m) => m.id).sort()).toEqual(['old-1', 'older-2', 'queued-1'])
    })

    it('counts a repeated attachment-only queued row once', async () => {
        const sessionId = 'ffffffff-7777-4777-8777-777777777777'
        let messageCalls = 0
        const http = createHttpMock({
            post: async () => ({ status: 200, data: { token: 'jwt' } }),
            get: async (url) => {
                if (url.endsWith('/api/sessions')) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{
                                id: sessionId,
                                active: true,
                                metadata: { name: 'Queued attach', flavor: 'claude' }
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
                                metadata: { name: 'Queued attach', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/messages`)) {
                    messageCalls += 1
                    const queued = {
                        id: 'queued-attach',
                        createdAt: 99,
                        seq: 99,
                        content: { role: 'user', content: { type: 'attachment', name: 'notes.txt' } }
                    }
                    if (messageCalls === 1) {
                        return {
                            status: 200,
                            data: {
                                messages: [
                                    {
                                        id: 'text-1',
                                        createdAt: 2,
                                        seq: 2,
                                        content: { role: 'user', content: { text: 'hello' } }
                                    },
                                    queued
                                ],
                                page: {
                                    hasMore: true,
                                    nextBeforeAt: 2,
                                    nextBeforeSeq: 2,
                                    totalCount: 3,
                                    snapshotHeadSeq: 3
                                }
                            }
                        }
                    }
                    return {
                        status: 200,
                        data: {
                            messages: [
                                queued,
                                {
                                    id: 'older-2',
                                    createdAt: 1,
                                    seq: 1,
                                    content: { role: 'user', content: { text: 'older' } }
                                }
                            ],
                            page: {
                                hasMore: false,
                                totalCount: 3,
                                snapshotHeadSeq: 3
                            }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await inspectPeer({
            sessionIdPrefix: sessionId,
            messageLimit: 5,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(messageCalls).toBe(2)
        expect(result.rowsScanned).toBe(3)
        expect(result.snippetsSkipped).toBe(1)
        expect(result.messages.map((m) => m.id).sort()).toEqual(['older-2', 'text-1'])
    })

    it('does not let an older queued prompt displace newer text snippets', async () => {
        const sessionId = 'eeeeeeee-6666-4666-8666-666666666666'
        let messageCalls = 0
        const http = createHttpMock({
            post: async () => ({ status: 200, data: { token: 'jwt' } }),
            get: async (url) => {
                if (url.endsWith('/api/sessions')) {
                    return {
                        status: 200,
                        data: {
                            sessions: [{
                                id: sessionId,
                                active: true,
                                metadata: { name: 'Queued order', flavor: 'claude' }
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
                                metadata: { name: 'Queued order', flavor: 'claude' }
                            }
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/messages`)) {
                    messageCalls += 1
                    if (messageCalls === 1) {
                        return {
                            status: 200,
                            data: {
                                messages: [
                                    {
                                        id: 'queued-old',
                                        createdAt: 1,
                                        seq: 1,
                                        content: { role: 'user', content: { text: 'old queued prompt' } }
                                    },
                                    {
                                        id: 'tool-new',
                                        createdAt: 10,
                                        seq: 10,
                                        content: {
                                            role: 'agent',
                                            content: { type: 'event', data: { type: 'tool_call' } }
                                        }
                                    },
                                    {
                                        id: 'tool-newer',
                                        createdAt: 11,
                                        seq: 11,
                                        content: {
                                            role: 'agent',
                                            content: { type: 'event', data: { type: 'tool_call' } }
                                        }
                                    }
                                ],
                                page: {
                                    hasMore: true,
                                    nextBeforeAt: 10,
                                    nextBeforeSeq: 10,
                                    totalCount: 5,
                                    snapshotHeadSeq: 11
                                }
                            }
                        }
                    }
                    return {
                        status: 200,
                        data: {
                            messages: [
                                {
                                    id: 'text-a',
                                    createdAt: 8,
                                    seq: 8,
                                    content: { role: 'user', content: { text: 'newer text a' } }
                                },
                                {
                                    id: 'text-b',
                                    createdAt: 9,
                                    seq: 9,
                                    content: { role: 'user', content: { text: 'newer text b' } }
                                }
                            ],
                            page: {
                                hasMore: false,
                                totalCount: 5,
                                snapshotHeadSeq: 11
                            }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await inspectPeer({
            sessionIdPrefix: sessionId,
            messageLimit: 2,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(result.messages.map((m) => m.id)).toEqual(['text-a', 'text-b'])
        expect(result.messages.map((m) => m.text)).toEqual(['newer text a', 'newer text b'])
    })

    it('uses a deferred queued prompt when the scan fills no newer text', async () => {
        const sessionId = 'ffffffff-7777-4777-8777-777777777777'
        const toolRows = Array.from({ length: 8 }, (_, index) => ({
            id: `tool-${index}`,
            createdAt: 20 + index,
            seq: 20 + index,
            content: { role: 'agent', content: { type: 'event', data: { type: 'tool_call' } } }
        }))
        const http = createHttpMock({
            post: async () => ({ status: 200, data: { token: 'jwt' } }),
            get: async (url, config) => {
                if (url.endsWith('/api/sessions')) {
                    return {
                        status: 200,
                        data: { sessions: [{ id: sessionId, active: true, metadata: { name: 'Queued fill', flavor: 'claude' } }] }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}`)) {
                    return {
                        status: 200,
                        data: { session: { id: sessionId, active: true, metadata: { name: 'Queued fill', flavor: 'claude' } } }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/messages`)) {
                    const beforeAt = config?.params?.beforeAt
                    if (beforeAt === undefined) {
                        return {
                            status: 200,
                            data: {
                                messages: [
                                    {
                                        id: 'queued-old',
                                        createdAt: 1,
                                        seq: 1,
                                        content: { role: 'user', content: { text: 'old queued prompt' } }
                                    },
                                    ...toolRows
                                ],
                                page: {
                                    hasMore: true,
                                    nextBeforeAt: 20,
                                    nextBeforeSeq: 20,
                                    totalCount: 80,
                                    snapshotHeadSeq: 27
                                }
                            }
                        }
                    }
                    return {
                        status: 200,
                        data: {
                            messages: toolRows,
                            page: {
                                hasMore: true,
                                nextBeforeAt: Number(beforeAt) - 8,
                                nextBeforeSeq: Number(config?.params?.beforeSeq) - 8,
                                totalCount: 80,
                                snapshotHeadSeq: 27
                            }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await inspectPeer({
            sessionIdPrefix: sessionId,
            messageLimit: 1,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(result.messages.map((m) => m.id)).toEqual(['queued-old'])
        expect(result.messages[0]?.text).toBe('old queued prompt')
    })

    it('finds a nearby text snippet when --limit 1 and newer rows are non-text', async () => {
        const sessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
        const rows = [
            {
                id: 'text-near-head',
                createdAt: 1,
                seq: 1,
                content: { role: 'user', content: { text: 'kept nearby text' } }
            },
            ...Array.from({ length: 8 }, (_, index) => ({
                id: `tool-${index}`,
                createdAt: 2 + index,
                seq: 2 + index,
                content: { role: 'agent', content: { type: 'event', data: { type: 'tool_call' } } }
            }))
        ]
        const http = createHttpMock({
            post: async () => ({ status: 200, data: { token: 'jwt' } }),
            get: async (url, config) => {
                if (url.endsWith('/api/sessions')) {
                    return {
                        status: 200,
                        data: { sessions: [{ id: sessionId, active: true, metadata: { name: 'Limit one', flavor: 'claude' } }] }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}`)) {
                    return {
                        status: 200,
                        data: { session: { id: sessionId, active: true, metadata: { name: 'Limit one', flavor: 'claude' } } }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/messages`)) {
                    const limit = typeof config?.params?.limit === 'number' ? config.params.limit : 50
                    const beforeSeq = typeof config?.params?.beforeSeq === 'number' ? config.params.beforeSeq : null
                    const eligible = beforeSeq === null ? rows : rows.filter((row) => row.seq < beforeSeq)
                    const pageRows = eligible.slice(-limit)
                    const oldest = pageRows[0]
                    return {
                        status: 200,
                        data: {
                            messages: pageRows,
                            page: {
                                hasMore: oldest ? oldest.seq > 1 : false,
                                nextBeforeAt: oldest?.createdAt ?? null,
                                nextBeforeSeq: oldest?.seq ?? null,
                                totalCount: rows.length,
                                snapshotHeadSeq: 9
                            }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await inspectPeer({
            sessionIdPrefix: sessionId,
            messageLimit: 1,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(result.messages.map((m) => m.id)).toEqual(['text-near-head'])
        expect(result.messages[0]?.text).toBe('kept nearby text')
    })

    it('restarts inspection when a later page reports a new epoch', async () => {
        const sessionId = '99999999-8888-4888-8888-888888888888'
        let messageCalls = 0
        const http = createHttpMock({
            post: async () => ({ status: 200, data: { token: 'jwt' } }),
            get: async (url, config) => {
                if (url.endsWith('/api/sessions')) {
                    return {
                        status: 200,
                        data: { sessions: [{ id: sessionId, active: true, metadata: { name: 'Epoch', flavor: 'claude' } }] }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}`)) {
                    return {
                        status: 200,
                        data: { session: { id: sessionId, active: true, metadata: { name: 'Epoch', flavor: 'claude' } } }
                    }
                }
                if (url.endsWith(`/api/sessions/${sessionId}/messages`)) {
                    messageCalls += 1
                    if (config?.params?.beforeAt !== undefined && messageCalls === 2) {
                        return {
                            status: 200,
                            data: {
                                messages: [
                                    {
                                        id: 'deleted-by-rewind',
                                        createdAt: 4,
                                        seq: 4,
                                        content: { role: 'user', content: { text: 'should not survive rewind' } }
                                    }
                                ],
                                page: { epoch: 2, hasMore: false, totalCount: 1, snapshotHeadSeq: 5 }
                            }
                        }
                    }
                    if (messageCalls >= 3) {
                        return {
                            status: 200,
                            data: {
                                messages: [
                                    {
                                        id: 'after-rewind',
                                        createdAt: 5,
                                        seq: 5,
                                        content: { role: 'user', content: { text: 'kept after rewind' } }
                                    }
                                ],
                                page: { epoch: 2, hasMore: false, totalCount: 1, snapshotHeadSeq: 5 }
                            }
                        }
                    }
                    return {
                        status: 200,
                        data: {
                            messages: [
                                {
                                    id: 'tool-before-rewind',
                                    createdAt: 3,
                                    seq: 3,
                                    content: { role: 'agent', content: { type: 'event', data: { type: 'tool_call' } } }
                                }
                            ],
                            page: {
                                epoch: 1,
                                hasMore: true,
                                nextBeforeAt: 3,
                                nextBeforeSeq: 3,
                                totalCount: 2,
                                snapshotHeadSeq: 3
                            }
                        }
                    }
                }
                throw new Error(`unexpected GET ${url}`)
            }
        })

        const result = await inspectPeer({
            sessionIdPrefix: sessionId,
            messageLimit: 1,
            accessToken: 'tok',
            apiUrl: 'http://hub.test',
            http: http as never
        })

        expect(result.messages.map((m) => m.id)).toEqual(['after-rewind'])
        expect(result.messages.map((m) => m.text)).toEqual(['kept after rewind'])
        expect(result.messageTotal).toBe(1)
    })
})
