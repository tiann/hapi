import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'

/**
 * Session groups name their leader by row id. `mergeSessions` deletes the
 * source row (resume of an inactive session, agent-id dedup), so the group
 * must follow the surviving row.
 */
function setup() {
    const store = new Store(':memory:')
    const cache = new SessionCache(store, { emit() {} } as unknown as EventPublisher)
    const make = (tag: string, groupLeaderId?: string) => cache.getOrCreateSession(
        tag,
        { path: '/tmp/project', host: 'localhost', flavor: 'claude', ...(groupLeaderId ? { groupLeaderId } : {}) },
        null,
        'default'
    )
    const leaderOf = (sessionId: string) =>
        (store.sessions.getSessionByNamespace(sessionId, 'default')?.metadata as { groupLeaderId?: string } | null)
            ?.groupLeaderId
    return { cache, make, leaderOf }
}

describe('mergeSessions keeps session groups together', () => {
    it('keeps a replaced member in its group', async () => {
        const { cache, make, leaderOf } = setup()
        const leader = make('leader')
        const member = make('member', leader.id)
        const resumed = make('member-resumed')

        await cache.mergeSessions(member.id, resumed.id, 'default')

        expect(leaderOf(resumed.id)).toBe(leader.id)
        expect(cache.getSession(resumed.id)?.metadata?.groupLeaderId).toBe(leader.id)
    })

    it('moves the members of a replaced leader to the surviving row', async () => {
        const { cache, make, leaderOf } = setup()
        const leader = make('leader')
        const memberA = make('member-a', leader.id)
        const memberB = make('member-b', leader.id)
        const outsider = make('outsider', 'another-leader')
        const resumed = make('leader-resumed')

        await cache.mergeSessions(leader.id, resumed.id, 'default')

        expect(leaderOf(memberA.id)).toBe(resumed.id)
        expect(leaderOf(memberB.id)).toBe(resumed.id)
        expect(leaderOf(resumed.id)).toBeUndefined()
        expect(leaderOf(outsider.id)).toBe('another-leader')
    })

    it('makes a member that replaces its own leader the leader', async () => {
        const { cache, make, leaderOf } = setup()
        const leader = make('leader')
        const heir = make('heir', leader.id)
        const sibling = make('sibling', leader.id)

        await cache.mergeSessions(leader.id, heir.id, 'default')

        expect(leaderOf(heir.id)).toBeUndefined()
        expect(leaderOf(sibling.id)).toBe(heir.id)
    })

    it('does not hand members to a survivor that is a member of another group', async () => {
        const { cache, make, leaderOf } = setup()
        const leader = make('leader')
        const member = make('member', leader.id)
        const otherLeader = make('other-leader')
        const survivor = make('survivor', otherLeader.id)

        await cache.mergeSessions(leader.id, survivor.id, 'default')

        expect(leaderOf(survivor.id)).toBe(otherLeader.id)
        expect(leaderOf(member.id)).not.toBe(survivor.id)
    })

    it('leaves the groups alone when the source row is kept', async () => {
        const { cache, make, leaderOf } = setup()
        const leader = make('leader')
        const member = make('member', leader.id)
        const other = make('other')

        await cache.mergeSessionHistory(leader.id, other.id, 'default')

        expect(leaderOf(member.id)).toBe(leader.id)
        expect(leaderOf(other.id)).toBeUndefined()
    })
})
