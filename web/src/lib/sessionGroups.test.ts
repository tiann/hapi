import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@/types/api'
import { layoutSessionGroups, listGroupTargets, summarizeGroupMembers } from './sessionGroups'

function makeSession(id: string, overrides: Partial<SessionSummary> & { groupLeaderId?: string } = {}): SessionSummary {
    const { groupLeaderId, ...rest } = overrides
    return {
        id,
        active: false,
        thinking: false,
        activeAt: 0,
        updatedAt: 0,
        createdAt: 0,
        pinned: false,
        globalPinned: false,
        metadata: { path: '/repo', groupLeaderId },
        backgroundTaskCount: 0,
        pendingRequestsCount: 0,
        attachedJob: null,
        attachedJobUpdatedAt: 0,
        ...rest,
    } as SessionSummary
}

const ids = (sessions: SessionSummary[] | undefined) => sessions?.map(session => session.id)

describe('layoutSessionGroups', () => {
    it('nests members under their leader and leaves other sessions at the top level', () => {
        const sessions = [
            makeSession('leader'),
            makeSession('m1', { groupLeaderId: 'leader' }),
            makeSession('solo'),
            makeSession('m2', { groupLeaderId: 'leader' }),
        ]

        const layout = layoutSessionGroups(sessions, sessions)

        expect(ids(layout.topLevel)).toEqual(['leader', 'solo'])
        expect(ids(layout.membersByLeader.get('leader'))).toEqual(['m1', 'm2'])
        expect(layout.leaderIdByMember.get('m2')).toBe('leader')
    })

    it('nests a member that lives in another directory or machine', () => {
        const sessions = [
            makeSession('leader'),
            makeSession('m1', { metadata: { path: '/elsewhere', machineId: 'other', groupLeaderId: 'leader' } }),
        ]

        expect(ids(layoutSessionGroups(sessions, sessions).topLevel)).toEqual(['leader'])
    })

    it('keeps a member as an ordinary row when its leader is not in the list', () => {
        const sessions = [makeSession('m1', { groupLeaderId: 'deleted' })]

        const layout = layoutSessionGroups(sessions, sessions)

        expect(ids(layout.topLevel)).toEqual(['m1'])
        expect(layout.membersByLeader.size).toBe(0)
    })

    it('brings back a filtered-out leader as the container of a matching member', () => {
        const leader = makeSession('leader')
        const member = makeSession('m1', { groupLeaderId: 'leader' })
        const solo = makeSession('solo')

        const layout = layoutSessionGroups([leader, member, solo], [member])

        expect(ids(layout.topLevel)).toEqual(['leader'])
        expect(ids(layout.membersByLeader.get('leader'))).toEqual(['m1'])
    })

    it('retains group membership without restoring an empty container for separate rows', () => {
        const leader = makeSession('leader', { globalPinned: true })
        const members = ['m1', 'm2'].map(id => makeSession(id, { groupLeaderId: leader.id }))
        const sessions = [leader, ...members]
        const separate = new Set(['m1', 'm2'])

        const layout = layoutSessionGroups(sessions, members, separate)

        expect(layout.topLevel).toEqual([])
        expect(layout.membersByLeader.get(leader.id)).toEqual(members)
        expect(layout.leaderIdByMember.get('m1')).toBe(leader.id)
        expect(layoutSessionGroups(sessions, sessions, separate).topLevel).toEqual([leader])
    })

    it('shows only the members that passed the filter', () => {
        const leader = makeSession('leader')
        const m1 = makeSession('m1', { groupLeaderId: 'leader' })
        const m2 = makeSession('m2', { groupLeaderId: 'leader' })

        const layout = layoutSessionGroups([leader, m1, m2], [leader, m2])

        expect(ids(layout.membersByLeader.get('leader'))).toEqual(['m2'])
    })

    it('leaves a globally pinned member in the pinned section', () => {
        const sessions = [makeSession('leader'), makeSession('m1', { groupLeaderId: 'leader', globalPinned: true })]

        const layout = layoutSessionGroups(sessions, sessions)

        expect(ids(layout.topLevel)).toEqual(['leader', 'm1'])
        expect(layout.membersByLeader.size).toBe(0)
    })

    it('does not nest under a session that is itself a member', () => {
        const sessions = [
            makeSession('leader'),
            makeSession('m1', { groupLeaderId: 'leader' }),
            makeSession('stray', { groupLeaderId: 'm1' }),
        ]

        const layout = layoutSessionGroups(sessions, sessions)

        expect(ids(layout.topLevel)).toEqual(['leader', 'stray'])
        expect(ids(layout.membersByLeader.get('leader'))).toEqual(['m1'])
    })
})

describe('summarizeGroupMembers', () => {
    it('counts members waiting on the operator, working, and unread', () => {
        const members = [
            makeSession('waiting', { active: true, pendingRequestsCount: 1, thinking: true }),
            makeSession('working', { active: true, thinking: true }),
            // Between turns with open tool calls.
            makeSession('tools', { active: true, derivedToolWork: true }),
            makeSession('unread'),
            makeSession('quiet'),
            // Requests left on a stopped session cannot be answered.
            makeSession('stopped', { pendingRequestsCount: 2 }),
        ]

        expect(summarizeGroupMembers(members, session => session.id === 'unread' || session.id === 'waiting'))
            .toEqual({ waiting: 1, working: 2, unread: 2 })
    })
})

describe('listGroupTargets', () => {
    it('excludes itself, its leader, group members and archived sessions, and orders leaders first', () => {
        const sessions = [
            makeSession('me', { createdAt: 50, groupLeaderId: 'current' }),
            makeSession('current', { createdAt: 90 }),
            makeSession('sibling', { createdAt: 600, groupLeaderId: 'current' }),
            makeSession('new-leader', { createdAt: 800 }),
            makeSession('new-leader-member', { createdAt: 10, groupLeaderId: 'new-leader' }),
            makeSession('old-leader', { createdAt: 100 }),
            makeSession('old-leader-member', { createdAt: 900, groupLeaderId: 'old-leader' }),
            makeSession('old-leader-archived', {
                createdAt: 700,
                metadata: { path: '/repo', groupLeaderId: 'old-leader', lifecycleState: 'archived' },
            }),
            makeSession('archived-leader', {
                createdAt: 850,
                metadata: { path: '/repo', lifecycleState: 'archived' },
            }),
            makeSession('solo-new', { createdAt: 300 }),
            makeSession('solo-old', { createdAt: 200 }),
        ]

        const targets = listGroupTargets(sessions, sessions[0]!)

        expect(targets.map(target => [target.session.id, target.memberCount])).toEqual([
            ['new-leader', 1],
            ['old-leader', 2],
            ['solo-new', 0],
            ['solo-old', 0],
        ])
    })
})
