import { describe, expect, it, spyOn } from 'bun:test'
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
    return { store, cache, make, leaderOf }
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

    /** Runs `during` while the merge of `oldId` into `newId` is waiting for a scratchlist attachment to move. */
    async function mergeWith(store: Store, cache: SessionCache, oldId: string, newId: string, during: () => void | Promise<unknown>) {
        store.scratchlist.create(oldId, 'note', {
            entryId: 'note-1',
            attachments: [{ id: 'att-1', filename: 'a.png', mimeType: 'image/png', size: 4, path: `hub://scratchlist/${oldId}/att-1-a.png` }]
        })
        const storage = await import('../scratchlistAttachments/storage')
        let release!: () => void
        const gate = new Promise<void>((resolve) => { release = resolve })
        const move = spyOn(storage, 'moveScratchlistAttachmentFilesForSession').mockImplementation(async (_home, _ns, _from, _to, attachments) => {
            await gate
            return attachments
        })
        const remove = spyOn(storage, 'deleteScratchlistSessionAttachmentDir').mockResolvedValue(undefined)
        try {
            const merge = cache.mergeSessions(oldId, newId, 'default')
            for (let i = 0; i < 50 && move.mock.calls.length === 0; i += 1) await Bun.sleep(1)
            expect(move).toHaveBeenCalled()
            await during()
            release()
            await merge
        } finally {
            move.mockRestore()
            remove.mockRestore()
        }
    }

    it.each(['leave', 'move', 'join under it'] as const)('carries over a group change made during the merge: %s', async (change) => {
        const { store, cache, make, leaderOf } = setup()
        const leader = make('leader')
        const other = make('other')
        const old = make('old', change === 'join under it' ? undefined : leader.id)
        const resumed = make('resumed')

        await mergeWith(store, cache, old.id, resumed.id, () => {
            const result = change === 'leave' ? cache.changeGroup(old.id, { action: 'leave' }, 'default')
                : change === 'move' ? cache.changeGroup(old.id, { action: 'join', leaderId: other.id }, 'default')
                    : cache.changeGroup(other.id, { action: 'join', leaderId: old.id }, 'default')
            expect(result.ok).toBe(true)
        })

        if (change === 'join under it') {
            expect(leaderOf(other.id)).toBe(resumed.id)
            expect(cache.getSession(other.id)?.metadata?.groupLeaderId).toBe(resumed.id)
        } else {
            expect(leaderOf(resumed.id)).toBe(change === 'leave' ? undefined : other.id)
        }
    })

    it('keeps the resumed session and a peer it spawns during the merge in the group', async () => {
        const { store, cache, make, leaderOf } = setup()
        const leader = make('leader')
        const old = make('old', leader.id)
        const resumed = make('resumed')
        let peerId = ''

        await mergeWith(store, cache, old.id, resumed.id, () => {
            peerId = make('peer', cache.resolveSpawnGroupLeader(resumed.id, 'default')).id
        })

        expect(leaderOf(resumed.id)).toBe(leader.id)
        expect(leaderOf(peerId)).toBe(leader.id)
    })

    it.each(['leave', 'move'] as const)('keeps a group change made on the resumed session during the merge: %s', async (change) => {
        const { store, cache, make, leaderOf } = setup()
        const leader = make('leader')
        const other = make('other')
        const old = make('old', leader.id)
        const resumed = make('resumed')

        await mergeWith(store, cache, old.id, resumed.id, () => {
            const result = cache.changeGroup(
                resumed.id,
                change === 'leave' ? { action: 'leave' } : { action: 'join', leaderId: other.id },
                'default'
            )
            expect(result.ok).toBe(true)
        })

        expect(leaderOf(resumed.id)).toBe(change === 'leave' ? undefined : other.id)
    })

    it.each(['leave', 'ungroup'] as const)('does not put a survivor that gave up its own group during the merge into the group of the source: %s', async (action) => {
        const { store, cache, make, leaderOf } = setup()
        const leader = make('leader')
        const old = make('old', leader.id)
        const survivor = make('survivor', action === 'leave' ? make('other').id : undefined)
        if (action === 'ungroup') make('member', survivor.id)

        await mergeWith(store, cache, old.id, survivor.id, () => {
            expect(cache.changeGroup(survivor.id, { action }, 'default').ok).toBe(true)
        })

        expect(leaderOf(survivor.id)).toBeUndefined()
    })

    it.each(['deleted', 'merged by another call'] as const)('keeps the group when the source is %s during the merge', async (how) => {
        const { store, cache, make, leaderOf } = setup()
        const leader = make('leader')
        const old = make('old', leader.id)
        const resumed = make('resumed')

        const merge = mergeWith(store, cache, old.id, resumed.id, () => how === 'deleted'
            ? cache.deleteSession(old.id)
            : cache.mergeSessions(old.id, resumed.id, 'default'))

        await expect(merge).rejects.toThrow('Failed to delete old session during merge')
        expect(leaderOf(resumed.id)).toBe(leader.id)
    })

    it('keeps the members of a leader that is deleted during the merge', async () => {
        const { store, cache, make, leaderOf } = setup()
        const old = make('old')
        const member = make('member', old.id)
        const resumed = make('resumed')

        await expect(mergeWith(store, cache, old.id, resumed.id, () => cache.deleteSession(old.id))).rejects.toThrow()

        expect(leaderOf(member.id)).toBe(resumed.id)
    })

    it('updates the cached row of a member whose leader is deleted while merging into it', async () => {
        const { store, cache, make } = setup()
        const leader = make('leader')
        const heir = make('heir', leader.id)

        await expect(mergeWith(store, cache, leader.id, heir.id, () => cache.deleteSession(leader.id))).rejects.toThrow()

        expect(cache.getSession(heir.id)?.metadata?.groupLeaderId).toBeUndefined()
    })
})
