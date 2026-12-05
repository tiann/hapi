import { describe, expect, it, vi } from 'vitest'
import {
    formatInspectPeerReport,
    formatPeerSessionState,
    formatPeerSessionsList,
    hasBackgroundTasks,
    hasPendingRequests,
    inspectPeer,
    type PeerSessionListEntry
} from './pingPeer'

const SESSION = 'worker-1111-1111-1111-111111111111'

function row(overrides: Partial<PeerSessionListEntry> = {}): PeerSessionListEntry {
    return { id: 'aaaaaaaa-1111-1111-1111-111111111111', active: true, updatedAt: 1, metadata: { name: 'A', flavor: 'claude' }, ...overrides }
}

describe('list_peers status marks', () => {
    it('detects pending requests from the list summary or the full row, and background tasks', () => {
        expect(hasPendingRequests({ pendingRequestsCount: 0 })).toBe(false)
        expect(hasPendingRequests({ pendingRequestsCount: 2 })).toBe(true)
        expect(hasPendingRequests({ pendingRequests: [{ id: 'r', kind: 'permission', tool: 'Bash', since: 1 }] })).toBe(true)
        expect(hasPendingRequests({ agentState: { requests: { r1: { tool: 'Bash', arguments: {} } } } })).toBe(true)
        expect(hasPendingRequests({ agentState: { requests: {} } })).toBe(false)
        expect(hasPendingRequests({ agentState: null })).toBe(false)
        expect(hasBackgroundTasks({ backgroundTaskCount: 0 })).toBe(false)
        expect(hasBackgroundTasks({ backgroundTaskCount: 1 })).toBe(true)
        expect(hasBackgroundTasks({})).toBe(false)
    })

    it('renders the marks right after busy / idle / inactive', () => {
        expect(formatPeerSessionState(row({ thinking: true }))).toBe('busy')
        expect(formatPeerSessionState(row({ thinking: true, pendingRequestsCount: 1 }))).toBe('busy [waiting]')
        expect(formatPeerSessionState(row({ thinking: true, backgroundTaskCount: 2 }))).toBe('busy [background]')
        expect(formatPeerSessionState(row({ thinking: false, pendingRequestsCount: 1, backgroundTaskCount: 2 }))).toBe('idle [waiting] [background]')
        expect(formatPeerSessionState(row({ active: false, pendingRequestsCount: 1 }))).toBe('inactive [waiting]')
    })

    it('marks the rows in the shortlist and keeps unmarked rows as before', () => {
        const text = formatPeerSessionsList([
            row({ id: 'aaaaaaaa-0000-0000-0000-000000000001', updatedAt: 3, thinking: true, pendingRequestsCount: 1 }),
            row({
                id: 'aaaaaaaa-0000-0000-0000-000000000002', updatedAt: 2, thinking: true, backgroundTaskCount: 1,
                agentState: { requests: { r: { tool: 'Write', arguments: {} } } }
            }),
            row({ id: 'aaaaaaaa-0000-0000-0000-000000000003', updatedAt: 1, machineLabel: 'studio' })
        ])
        const lines = text.split('\n')
        expect(lines[0]).toContain('busy [waiting]  flavor=claude')
        expect(lines[1]).toContain('busy [waiting] [background]  flavor=claude')
        expect(lines[2]).toMatch(/^  aaaaaaaa-0000-0000-0000-000000000003  idle  flavor=claude  machine=studio/)
    })
})

describe('inspect_peer pending requests', () => {
    it('reads every request from the session row, oldest first, and says whether each asks for a permission or an answer', async () => {
        const http = {
            post: vi.fn(async (url: string) => {
                if (url.endsWith('/api/auth')) return { status: 200, data: { token: 'jwt' } }
                throw new Error(`unexpected POST ${url}`)
            }),
            get: vi.fn(async (url: string) => {
                if (url.endsWith('/api/sessions')) return { status: 200, data: { sessions: [{ id: SESSION, active: true }] } }
                if (url.endsWith(`/api/sessions/${SESSION}`)) {
                    return {
                        status: 200,
                        data: {
                            session: {
                                id: SESSION, active: true, thinking: false, updatedAt: 900,
                                metadata: { name: 'Coding', flavor: 'codex' },
                                agentState: {
                                    requests: {
                                        'req-late': { tool: 'Write', arguments: {}, createdAt: 500 },
                                        'req-early': { tool: 'Bash', arguments: {}, createdAt: 100 },
                                        'req-question': { tool: 'request_user_input', arguments: {}, createdAt: 300 },
                                        'req-untimed': { tool: 'Read', arguments: {} }
                                    }
                                }
                            }
                        }
                    }
                }
                if (url.endsWith(`/api/sessions/${SESSION}/messages`)) return { status: 200, data: { messages: [], page: { hasMore: false } } }
                if (url.endsWith('/api/machines')) return { status: 200, data: { machines: [] } }
                throw new Error(`unexpected GET ${url}`)
            })
        }
        const result = await inspectPeer({ sessionIdPrefix: SESSION, accessToken: 'tok', apiUrl: 'http://hub.test', http: http as never })
        // More than the five the list summary carries, and a request stored without a time counts from the row's own update.
        expect(result.pendingRequests).toEqual([
            { id: 'req-early', kind: 'permission', tool: 'Bash', since: 100 },
            { id: 'req-question', kind: 'input', tool: 'request_user_input', since: 300 },
            { id: 'req-late', kind: 'permission', tool: 'Write', since: 500 },
            { id: 'req-untimed', kind: 'permission', tool: 'Read', since: 900 }
        ])
    })

    it('lists them in the report as something that session is waiting on, with no way to answer them from here', () => {
        const report = formatInspectPeerReport({
            sessionId: SESSION,
            name: 'Worker',
            active: true,
            thinking: false,
            flavor: 'claude',
            path: '/tmp/x',
            machine: 'studio',
            lifecycleState: null,
            updatedAt: 1_700_000_000_000,
            pendingRequests: [
                { id: 'req-1', kind: 'permission', tool: 'Bash', since: 1_700_000_000_000 },
                { id: 'req-2', kind: 'input', tool: 'AskUserQuestion', since: 0 }
            ],
            messages: []
        })
        expect(report).toContain('pending requests (waiting on an answer): 2')
        expect(report).toContain('  - id req-1  Bash (permission) since 2023-11-14T22:13:20.000Z')
        // No time on record: none is made up.
        expect(report).toContain('  - id req-2  AskUserQuestion (question)')
        expect(report).not.toContain('peer-answer')
        expect(report).not.toContain('approve')

        const quiet = formatInspectPeerReport({
            sessionId: SESSION, name: 'Worker', active: true, thinking: false, flavor: 'claude', path: null,
            machine: null, lifecycleState: null, updatedAt: null, pendingRequests: [], messages: []
        })
        expect(quiet).toContain('pending requests (waiting on an answer): 0')
    })

    it('reports none when the session has no requests and no agent state at all', async () => {
        const http = {
            post: vi.fn(async (url: string) => {
                if (url.endsWith('/api/auth')) return { status: 200, data: { token: 'jwt' } }
                throw new Error(`unexpected POST ${url}`)
            }),
            get: vi.fn(async (url: string) => {
                if (url.endsWith('/api/sessions')) return { status: 200, data: { sessions: [{ id: SESSION, active: true }] } }
                if (url.endsWith(`/api/sessions/${SESSION}`)) {
                    return { status: 200, data: { session: { id: SESSION, active: true, thinking: false, metadata: { flavor: 'claude' }, agentState: null } } }
                }
                if (url.endsWith(`/api/sessions/${SESSION}/messages`)) return { status: 200, data: { messages: [], page: { hasMore: false } } }
                if (url.endsWith('/api/machines')) return { status: 200, data: { machines: [] } }
                throw new Error(`unexpected GET ${url}`)
            })
        }
        const result = await inspectPeer({ sessionIdPrefix: SESSION, accessToken: 'tok', apiUrl: 'http://hub.test', http: http as never })
        expect(result.pendingRequests).toEqual([])
    })
})
