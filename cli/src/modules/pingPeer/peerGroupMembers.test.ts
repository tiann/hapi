import type { AxiosInstance } from 'axios'
import { describe, expect, it, vi } from 'vitest'
import {
    formatPeerSessionState,
    formatPeerSessionsList,
    isGroupMemberOf,
    listPeerSessions,
    type PeerSessionListEntry
} from './pingPeer'

const LEADER = 'leader00-1111-1111-1111-111111111111'
const OTHER_LEADER = 'leader99-9999-9999-9999-999999999999'

function row(overrides: Partial<PeerSessionListEntry> = {}): PeerSessionListEntry {
    return {
        id: 'member01-1111-1111-1111-111111111111',
        active: true,
        updatedAt: 1,
        metadata: { name: 'Worker', flavor: 'claude', path: '/repo' },
        ...overrides
    }
}

describe('list_peers group member discovery', () => {
    it('identifies only the caller\'s own members by metadata.groupLeaderId', () => {
        expect(isGroupMemberOf(row({ metadata: { groupLeaderId: LEADER } }), LEADER)).toBe(true)
        expect(isGroupMemberOf(row({ metadata: { groupLeaderId: OTHER_LEADER } }), LEADER)).toBe(false)
        expect(isGroupMemberOf(row({ metadata: {} }), LEADER)).toBe(false)
        expect(isGroupMemberOf(row({ id: LEADER, metadata: { groupLeaderId: LEADER } }), LEADER)).toBe(false)
        expect(isGroupMemberOf(row({ metadata: { groupLeaderId: LEADER } }), undefined)).toBe(false)
        expect(isGroupMemberOf(row({ metadata: { groupLeaderId: LEADER } }), '   ')).toBe(false)
    })

    it('renders [member] before [waiting] and [background] in the state column', () => {
        expect(formatPeerSessionState(row({ thinking: true }), { isMember: true })).toBe('busy [member]')
        expect(formatPeerSessionState(row({ thinking: false, pendingRequestsCount: 1 }), { isMember: true })).toBe('idle [member] [waiting]')
        expect(
            formatPeerSessionState(row({ thinking: true, pendingRequestsCount: 1, backgroundTaskCount: 2 }), { isMember: true })
        ).toBe('busy [member] [waiting] [background]')
        expect(formatPeerSessionState(row({ active: false }), { isMember: true })).toBe('inactive [member]')
        expect(formatPeerSessionState(row({ thinking: false, pendingRequestsCount: 1 }), { isMember: false })).toBe('idle [waiting]')
    })

    it('marks only the caller\'s own members in the shortlist', () => {
        const text = formatPeerSessionsList(
            [
                row({ id: LEADER, updatedAt: 40, metadata: { name: 'Leader', flavor: 'claude', path: '/repo' } }),
                row({
                    id: 'member01-0000-0000-0000-000000000001',
                    updatedAt: 30,
                    thinking: false,
                    pendingRequestsCount: 1,
                    metadata: { name: 'Waiting member', flavor: 'claude', path: '/repo', groupLeaderId: LEADER }
                }),
                row({
                    id: 'member02-0000-0000-0000-000000000002',
                    updatedAt: 20,
                    thinking: true,
                    metadata: { name: 'Other leader\'s member', flavor: 'claude', path: '/repo', groupLeaderId: OTHER_LEADER }
                }),
                row({
                    id: 'peer0003-0000-0000-0000-000000000003',
                    updatedAt: 10,
                    thinking: false,
                    metadata: { name: 'Ungrouped', flavor: 'codex', path: '/other' }
                })
            ],
            { excludeSessionId: LEADER }
        )
        const lines = text.split('\n')
        expect(lines[0]).toContain('idle [member] [waiting]  flavor=claude')
        expect(lines[1]).toContain('busy  flavor=claude')
        expect(lines[1]).not.toContain('[member]')
        expect(lines[2]).toContain('idle  flavor=codex')
        expect(lines[2]).not.toContain('[member]')
    })

    it('uses a group-specific empty message when scoped to groupOnly', () => {
        expect(formatPeerSessionsList([], { excludeSessionId: LEADER, groupOnly: true, includeInactive: false })).toBe(
            'No active group member sessions found on this hub/namespace.'
        )
        expect(formatPeerSessionsList([], { excludeSessionId: LEADER, groupOnly: true, includeInactive: true })).toBe(
            'No group member sessions found on this hub/namespace.'
        )
    })

    function groupHttp(
        seenParams: Array<Record<string, unknown> | undefined>,
        answer: (params: Record<string, unknown> | undefined) => PeerSessionListEntry[],
        callerRow: PeerSessionListEntry | null
    ): AxiosInstance {
        return {
            post: vi.fn(async (url: string) => {
                if (url.endsWith('/api/auth')) return { status: 200, data: { token: 'jwt' } }
                throw new Error(`unexpected POST ${url}`)
            }),
            get: vi.fn(async (url: string, config?: { params?: Record<string, unknown> }) => {
                if (url.endsWith('/api/machines')) return { status: 200, data: { machines: [] } }
                if (url.endsWith(`/api/sessions/${LEADER}`)) {
                    return callerRow ? { status: 200, data: { session: callerRow } } : { status: 404, data: { error: 'not found' } }
                }
                if (url.endsWith('/api/sessions')) {
                    seenParams.push(config?.params)
                    return { status: 200, data: { sessions: answer(config?.params) } }
                }
                throw new Error(`unexpected GET ${url}`)
            })
        } as unknown as AxiosInstance
    }

    it('lists a group whole: no limit is sent, and only the caller\'s members come back with the caller row first', async () => {
        const seenParams: Array<Record<string, unknown> | undefined> = []
        // A hub that knows `groupLeaderId` filters by it and does not return the caller's own row.
        const http = groupHttp(seenParams, (params) => {
            expect(params?.groupLeaderId).toBe(LEADER)
            return [row({ id: 'member-1', metadata: { name: 'Mine', groupLeaderId: LEADER } })]
        }, row({ id: LEADER, metadata: { name: 'Leader', machineId: 'mac-1', path: '/repo' } }))

        const result = await listPeerSessions({ apiUrl: 'http://hub.test', accessToken: 'tok', http, limit: 32, groupLeaderId: LEADER })

        expect(seenParams).toEqual([{ order: 'updatedAt', active: 'true', groupLeaderId: LEADER }])
        expect(result.map((s) => s.id)).toEqual([LEADER, 'member-1'])
    })

    it('still lists every member against a hub that ignores groupLeaderId, however old they are', async () => {
        const seenParams: Array<Record<string, unknown> | undefined> = []
        // An older hub answers with the newest rows it has and drops what it does not know: only because no limit
        // is sent does the answer hold all 40 members behind 200 newer sessions.
        const members = Array.from({ length: 40 }, (_, i) => row({ id: `member-${i}`, updatedAt: i, metadata: { name: `Member ${i}`, groupLeaderId: LEADER } }))
        const noise = Array.from({ length: 200 }, (_, i) => row({ id: `noise-${i}`, updatedAt: 1000 + i, metadata: { name: `Noise ${i}` } }))
        const http = groupHttp(seenParams, () => [row({ id: LEADER, updatedAt: 5000 }), ...noise, ...members], null)

        const result = await listPeerSessions({ apiUrl: 'http://hub.test', accessToken: 'tok', http, limit: 32, groupLeaderId: LEADER })

        expect(seenParams[0]?.limit).toBeUndefined()
        expect(result.filter((s) => s.id !== LEADER)).toHaveLength(40)
        const text = formatPeerSessionsList(result, { excludeSessionId: LEADER, maxRows: 30, hasMore: result.length - 1 > 30, groupOnly: true })
        expect(text.split('\n').filter((line) => line.startsWith('  member-'))).toHaveLength(30)
        expect(text).toContain('… more sessions available')
    })

    it('drops what is not a member when a hub ignores groupLeaderId', async () => {
        const seenParams: Array<Record<string, unknown> | undefined> = []
        const http = groupHttp(seenParams, () => [
            row({ id: LEADER, metadata: { name: 'Leader', machineId: 'mac-1', path: '/repo' } }),
            row({ id: 'member-1', metadata: { name: 'Mine', groupLeaderId: LEADER, machineId: 'mac-1', path: '/repo' } }),
            row({ id: 'stray-1', metadata: { name: 'Not mine', groupLeaderId: OTHER_LEADER } }),
            row({ id: 'stray-2', metadata: { name: 'Ungrouped' } })
        ], null)

        const result = await listPeerSessions({ apiUrl: 'http://hub.test', accessToken: 'tok', http, limit: 32, groupLeaderId: LEADER })

        // The caller's row was in the answer, so it is not asked for again; it is not listed twice.
        expect(result.map((s) => s.id)).toEqual([LEADER, 'member-1'])
        const text = formatPeerSessionsList(result, { excludeSessionId: LEADER, groupOnly: true })
        // Same-machine and same-cwd are marked in a group listing as they are in the plain one.
        expect(text).toContain('[same-machine, same-cwd]')
    })

    it('lists the members without the marks when the caller\'s own row cannot be loaded', async () => {
        const seenParams: Array<Record<string, unknown> | undefined> = []
        const http = groupHttp(seenParams, () => [row({ id: 'member-1', metadata: { name: 'Mine', groupLeaderId: LEADER, machineId: 'mac-1', path: '/repo' } })], null)

        const result = await listPeerSessions({ apiUrl: 'http://hub.test', accessToken: 'tok', http, limit: 32, groupLeaderId: LEADER })

        expect(result.map((s) => s.id)).toEqual(['member-1'])
        expect(formatPeerSessionsList(result, { excludeSessionId: LEADER, groupOnly: true })).not.toContain('same-')
    })
})
