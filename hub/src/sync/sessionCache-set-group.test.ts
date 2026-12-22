import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'

/** A member leaves its group, or takes it over (`POST /api/sessions/:id/group`). */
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
    return { store, cache, make, leaderOf }
}

describe('setSessionGroup', () => {
    it('takes one member out and leaves the rest of the group alone', () => {
        const { cache, make, leaderOf } = setup()
        const leader = make('leader')
        const member = make('member', leader.id)
        const sibling = make('sibling', leader.id)

        cache.setSessionGroup(member.id, 'leave')

        expect(leaderOf(member.id)).toBeUndefined()
        expect(cache.getSession(member.id)?.metadata?.groupLeaderId).toBeUndefined()
        expect(leaderOf(sibling.id)).toBe(leader.id)
    })

    it('lets a member take over: the old leader and the other members join it', () => {
        const { cache, make, leaderOf } = setup()
        const oldLeader = make('old-lead')
        const heir = make('new-lead', oldLeader.id)
        const a = make('a', oldLeader.id)
        const b = make('b', oldLeader.id)
        const outsider = make('outsider', 'another-leader')

        cache.setSessionGroup(heir.id, 'lead')

        expect(leaderOf(heir.id)).toBeUndefined()
        expect(leaderOf(a.id)).toBe(heir.id)
        expect(leaderOf(b.id)).toBe(heir.id)
        expect(leaderOf(oldLeader.id)).toBe(heir.id)
        expect(leaderOf(outsider.id)).toBe('another-leader')
        expect(cache.getSession(a.id)?.metadata?.groupLeaderId).toBe(heir.id)
    })

    it('takes over even when the old leader row is gone', () => {
        const { cache, make, leaderOf } = setup()
        const heir = make('heir', 'deleted-leader')
        const sibling = make('sibling', 'deleted-leader')

        cache.setSessionGroup(heir.id, 'lead')

        expect(leaderOf(heir.id)).toBeUndefined()
        expect(leaderOf(sibling.id)).toBe(heir.id)
    })

    it('refuses a session that is not in a group', () => {
        const { cache, make } = setup()
        const loner = make('loner')

        expect(() => cache.setSessionGroup(loner.id, 'leave')).toThrow('Session is not in a group')
        expect(() => cache.setSessionGroup('missing', 'lead')).toThrow('Session not found')
    })

    it('rolls back the entire takeover when a later metadata write fails and allows a clean retry', () => {
        const { store, cache, make, leaderOf } = setup()
        const oldLeader = make('old-lead')
        const heir = make('new-lead', oldLeader.id)
        const sibling = make('sibling', oldLeader.id)

        const db = (store as unknown as { db: { exec: (sql: string) => void } }).db
        // Fail the second write (re-pointing the sibling) after the heir's own row was updated.
        db.exec(`
            CREATE TRIGGER fail_sibling_update
            BEFORE UPDATE ON sessions
            WHEN NEW.id = '${sibling.id}'
            BEGIN
                SELECT RAISE(ABORT, 'simulated write failure');
            END;
        `)

        expect(() => cache.setSessionGroup(heir.id, 'lead')).toThrow('Failed to update group membership')

        // Both SQLite and cache keep the original group intact (no split group, retry still valid).
        expect(leaderOf(heir.id)).toBe(oldLeader.id)
        expect(leaderOf(sibling.id)).toBe(oldLeader.id)
        expect(leaderOf(oldLeader.id)).toBeUndefined()
        expect(cache.getSession(heir.id)?.metadata?.groupLeaderId).toBe(oldLeader.id)
        expect(cache.getSession(sibling.id)?.metadata?.groupLeaderId).toBe(oldLeader.id)
        expect(cache.getSession(oldLeader.id)?.metadata?.groupLeaderId).toBeUndefined()

        db.exec('DROP TRIGGER fail_sibling_update;')
        cache.setSessionGroup(heir.id, 'lead')

        expect(leaderOf(heir.id)).toBeUndefined()
        expect(leaderOf(sibling.id)).toBe(heir.id)
        expect(leaderOf(oldLeader.id)).toBe(heir.id)
        expect(cache.getSession(heir.id)?.metadata?.groupLeaderId).toBeUndefined()
        expect(cache.getSession(sibling.id)?.metadata?.groupLeaderId).toBe(heir.id)
        expect(cache.getSession(oldLeader.id)?.metadata?.groupLeaderId).toBe(heir.id)
    })
})
