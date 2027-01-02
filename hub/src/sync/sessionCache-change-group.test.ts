import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'
import { RpcRegistry } from '../socket/rpcRegistry'
import { registerSessionHandlers } from '../socket/handlers/cli/sessionHandlers'
import type { CliSocketWithData } from '../socket/socketTypes'

function setup() {
    const store = new Store(':memory:')
    const cache = new SessionCache(store, { emit() {} } as unknown as EventPublisher)
    const make = (tag: string, opts?: { groupLeaderId?: string; namespace?: string; active?: boolean; archived?: boolean }) => {
        const namespace = opts?.namespace ?? 'default'
        const session = cache.getOrCreateSession(
            tag,
            { path: '/tmp/project', host: 'localhost', flavor: 'claude', ...(opts?.groupLeaderId ? { groupLeaderId: opts.groupLeaderId } : {}) },
            null,
            namespace
        )
        if (opts?.active === false) {
            store.sessions.updateSessionMetadata(session.id, {
                ...(store.sessions.getSessionByNamespace(session.id, namespace)?.metadata as object ?? {}),
                lifecycleState: opts?.archived ? 'archived' : 'complete',
                archivedBy: opts?.archived ? 'hub' : undefined,
                lifecycleStateSince: Date.now(),
            }, store.sessions.getSessionByNamespace(session.id, namespace)!.metadataVersion, namespace, { touchUpdatedAt: false, allowUnarchive: true })
            store.sessions.setSessionActive(session.id, false, Date.now(), namespace)
            cache.refreshSession(session.id)
        } else if (opts?.archived) {
            store.sessions.updateSessionMetadata(session.id, {
                ...(store.sessions.getSessionByNamespace(session.id, namespace)?.metadata as object ?? {}),
                lifecycleState: 'archived',
                archivedBy: 'hub',
                lifecycleStateSince: Date.now(),
            }, store.sessions.getSessionByNamespace(session.id, namespace)!.metadataVersion, namespace, { touchUpdatedAt: false, allowUnarchive: true })
            cache.refreshSession(session.id)
        }
        return cache.getSession(session.id)!
    }
    const leaderOf = (sessionId: string, namespace = 'default') =>
        (store.sessions.getSessionByNamespace(sessionId, namespace)?.metadata as { groupLeaderId?: string } | null)
            ?.groupLeaderId
    const versionOf = (sessionId: string, namespace = 'default') =>
        store.sessions.getSessionByNamespace(sessionId, namespace)!.metadataVersion
    return { store, cache, make, leaderOf, versionOf }
}

describe('session group changes', () => {
    it('standalone joins; member switches and its former siblings stay; member leaves; a leader whose last member left can join', () => {
        const { cache, make, leaderOf } = setup()
        const a = make('a')
        const b = make('b')
        const c = make('c')
        const d = make('d')

        expect(cache.changeGroup(b.id, { action: 'join', leaderId: a.id }, 'default')).toEqual({ ok: true, groupLeaderId: a.id })
        expect(leaderOf(b.id)).toBe(a.id)

        expect(cache.changeGroup(c.id, { action: 'join', leaderId: a.id }, 'default')).toEqual({ ok: true, groupLeaderId: a.id })
        expect(cache.changeGroup(b.id, { action: 'join', leaderId: d.id }, 'default')).toEqual({ ok: true, groupLeaderId: d.id })
        expect(leaderOf(b.id)).toBe(d.id)
        expect(leaderOf(c.id)).toBe(a.id)

        expect(cache.changeGroup(c.id, { action: 'leave' }, 'default')).toEqual({ ok: true, groupLeaderId: null })
        expect(leaderOf(c.id)).toBeUndefined()

        expect(cache.changeGroup(a.id, { action: 'join', leaderId: d.id }, 'default')).toEqual({ ok: true, groupLeaderId: d.id })
        expect(leaderOf(a.id)).toBe(d.id)
    })

    it('a leader with only archived members is refused and nothing changes', () => {
        const { cache, make, leaderOf } = setup()
        const leader = make('leader')
        const archived = make('archived', { groupLeaderId: leader.id, active: false, archived: true })
        const target = make('target')

        const before = leaderOf(archived.id)
        expect(cache.changeGroup(leader.id, { action: 'join', leaderId: target.id }, 'default')).toEqual({ ok: false, code: 'group_has_members' })
        expect(leaderOf(leader.id)).toBeUndefined()
        expect(leaderOf(archived.id)).toBe(before)
    })

    it('refused: itself, a member as target, unknown id, other namespace', () => {
        const { cache, make } = setup()
        const a = make('a')
        const b = make('b')
        const c = make('c')
        cache.changeGroup(b.id, { action: 'join', leaderId: a.id }, 'default')
        const other = make('other', { namespace: 'other' })

        expect(cache.changeGroup(a.id, { action: 'join', leaderId: a.id }, 'default')).toEqual({ ok: false, code: 'group_leader_invalid' })
        expect(cache.changeGroup(c.id, { action: 'join', leaderId: b.id }, 'default')).toEqual({ ok: false, code: 'group_leader_invalid' })
        expect(cache.changeGroup(c.id, { action: 'join', leaderId: 'missing' }, 'default')).toEqual({ ok: false, code: 'group_leader_not_found' })
        expect(cache.changeGroup(c.id, { action: 'join', leaderId: other.id }, 'default')).toEqual({ ok: false, code: 'group_leader_not_found' })
    })

    it('no-op join and leave write nothing (metadataVersion unchanged)', () => {
        const { cache, make, versionOf, leaderOf } = setup()
        const a = make('a')
        const b = make('b')
        cache.changeGroup(b.id, { action: 'join', leaderId: a.id }, 'default')
        const joinedVersion = versionOf(b.id)
        const leaderVersion = versionOf(a.id)

        expect(cache.changeGroup(b.id, { action: 'join', leaderId: a.id }, 'default')).toEqual({ ok: true, groupLeaderId: a.id })
        expect(versionOf(b.id)).toBe(joinedVersion)

        expect(cache.changeGroup(a.id, { action: 'leave' }, 'default')).toEqual({ ok: true, groupLeaderId: null })
        expect(versionOf(a.id)).toBe(leaderVersion)
        expect(leaderOf(b.id)).toBe(a.id)
    })

    it('a metadata update from the CLI after leave does not bring the id back', () => {
        const { store, cache, make, leaderOf } = setup()
        const leader = make('leader')
        const member = make('member')
        cache.changeGroup(member.id, { action: 'join', leaderId: leader.id }, 'default')
        expect(leaderOf(member.id)).toBe(leader.id)
        cache.changeGroup(member.id, { action: 'leave' }, 'default')
        expect(leaderOf(member.id)).toBeUndefined()

        const handlers = new Map<string, (data: unknown, ack: (result: unknown) => void) => void>()
        const socket = {
            on: (name: string, handler: (data: unknown, ack: (result: unknown) => void) => void) => handlers.set(name, handler),
            to: () => ({ emit() {} })
        }
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: store.sessions.getSession(member.id)! }),
            emitAccessError() {}
        } as any)

        const stored = store.sessions.getSession(member.id)!
        let acknowledgement: any
        handlers.get('update-metadata')!({
            sid: member.id,
            expectedVersion: stored.metadataVersion,
            metadata: { ...(stored.metadata as object), groupLeaderId: leader.id }
        }, (result: unknown) => { acknowledgement = result })

        expect(acknowledgement?.result).toBe('success')
        cache.refreshSession(member.id)
        expect(leaderOf(member.id)).toBeUndefined()
        expect(cache.getSession(member.id)?.metadata?.groupLeaderId).toBeUndefined()
    })

    it('joining a session whose own leader was deleted clears that id, so clients nest the new member', () => {
        const { store, cache, make, leaderOf } = setup()
        const gone = make('gone')
        const target = make('target', { groupLeaderId: gone.id })
        const joining = make('joining')
        store.sessions.deleteSession(gone.id, 'default')
        cache.refreshSession(gone.id)

        expect(cache.changeGroup(joining.id, { action: 'join', leaderId: target.id }, 'default')).toEqual({ ok: true, groupLeaderId: target.id })
        expect(leaderOf(joining.id)).toBe(target.id)
        expect(leaderOf(target.id)).toBeUndefined()
        expect(cache.getSession(target.id)?.metadata?.groupLeaderId).toBeUndefined()
    })

    it('leaving after the leader was deleted clears the id', () => {
        const { store, cache, make, leaderOf } = setup()
        const gone = make('gone')
        const member = make('member', { groupLeaderId: gone.id })
        store.sessions.deleteSession(gone.id, 'default')
        cache.refreshSession(gone.id)

        expect(cache.changeGroup(member.id, { action: 'leave' }, 'default')).toEqual({ ok: true, groupLeaderId: null })
        expect(leaderOf(member.id)).toBeUndefined()
    })

    it('a spawning session joins its child to its own leader, or leads once that leader was deleted', () => {
        const { store, cache, make, leaderOf } = setup()
        const leader = make('leader')
        const parent = make('parent', { groupLeaderId: leader.id })
        expect(cache.resolveSpawnGroupLeader(parent.id, 'default')).toBe(leader.id)
        store.sessions.deleteSession(leader.id, 'default')
        cache.refreshSession(leader.id)

        expect(cache.resolveSpawnGroupLeader(parent.id, 'default')).toBe(parent.id)
        expect(leaderOf(parent.id)).toBeUndefined()
    })

    it('ungroup releases running and archived members, leaves other groups alone, then the leader can join another group', () => {
        const { cache, make, leaderOf } = setup()
        const leader = make('leader')
        const running = make('running', { groupLeaderId: leader.id })
        const archived = make('archived', { groupLeaderId: leader.id, active: false, archived: true })
        const otherLeader = make('otherLeader')
        const otherMember = make('otherMember', { groupLeaderId: otherLeader.id })
        const outsider = make('outsider')

        expect(cache.changeGroup(leader.id, { action: 'ungroup' }, 'default')).toEqual({ ok: true, released: 2 })
        expect(leaderOf(running.id)).toBeUndefined()
        expect(leaderOf(archived.id)).toBeUndefined()
        expect(leaderOf(otherMember.id)).toBe(otherLeader.id)

        expect(cache.changeGroup(leader.id, { action: 'join', leaderId: outsider.id }, 'default')).toEqual({ ok: true, groupLeaderId: outsider.id })
        expect(leaderOf(leader.id)).toBe(outsider.id)
    })

    it('ungroup with one failing write changes nothing', () => {
        const { store, cache, make, leaderOf } = setup()
        const leader = make('leader')
        const a = make('a', { groupLeaderId: leader.id })
        const b = make('b', { groupLeaderId: leader.id })
        const original = store.sessions.updateSessionMetadata.bind(store.sessions)
        store.sessions.updateSessionMetadata = ((id: string, ...args: any[]) => {
            if (id === b.id) {
                return { result: 'error', version: 0, value: null }
            }
            return (original as any)(id, ...args)
        }) as typeof store.sessions.updateSessionMetadata

        expect(cache.changeGroup(leader.id, { action: 'ungroup' }, 'default')).toEqual({ ok: false, code: 'group_update_failed' })
        expect(leaderOf(a.id)).toBe(leader.id)
        expect(leaderOf(b.id)).toBe(leader.id)
    })

    it('a member merged into another leader: the survivor still leads its members and has no leader', async () => {
        const { cache, make, leaderOf } = setup()
        const leaderA = make('leaderA')
        const memberA = make('memberA', { groupLeaderId: leaderA.id })
        const leaderB = make('leaderB')
        const memberB = make('memberB', { groupLeaderId: leaderB.id })

        await cache.mergeSessions(memberA.id, leaderB.id, 'default')

        expect(leaderOf(leaderB.id)).toBeUndefined()
        expect(leaderOf(memberB.id)).toBe(leaderB.id)
    })

    it('after leave, merging into a new id keeps it standalone; after join, merging the leader keeps the member with the survivor', async () => {
        const { cache, make, leaderOf } = setup()
        const leader = make('leader')
        const member = make('member', { groupLeaderId: leader.id })
        cache.changeGroup(member.id, { action: 'leave' }, 'default')
        const resumedStandalone = make('resumedStandalone')
        await cache.mergeSessions(member.id, resumedStandalone.id, 'default')
        expect(leaderOf(resumedStandalone.id)).toBeUndefined()

        const leader2 = make('leader2')
        const member2 = make('member2')
        cache.changeGroup(member2.id, { action: 'join', leaderId: leader2.id }, 'default')
        const resumedLeader = make('resumedLeader')
        await cache.mergeSessions(leader2.id, resumedLeader.id, 'default')
        expect(leaderOf(member2.id)).toBe(resumedLeader.id)
        expect(leaderOf(resumedLeader.id)).toBeUndefined()

        // A list that is not up to date yet still offers the id the leader had.
        const late = make('late')
        expect(cache.changeGroup(late.id, { action: 'join', leaderId: leader2.id }, 'default'))
            .toEqual({ ok: true, groupLeaderId: resumedLeader.id })
    })

    it('archive check: a member matches its leader, also by the id from before a merge', async () => {
        const { cache, make } = setup()
        const a = make('a')
        const b = make('b')
        const m = make('m', { groupLeaderId: a.id })
        expect(cache.checkArchiveGroup(m.id, a.id, 'default')).toBeNull()
        expect(cache.checkArchiveGroup(m.id, b.id, 'default')).toBe('group_changed')
        expect(cache.checkArchiveGroup(m.id, null, 'default')).toBe('group_changed')

        const resumed = make('a-resumed')
        await cache.mergeSessions(a.id, resumed.id, 'default')
        expect(cache.checkArchiveGroup(m.id, a.id, 'default')).toBeNull()

        cache.changeGroup(m.id, { action: 'leave' }, 'default')
        expect(cache.checkArchiveGroup(m.id, a.id, 'default')).toBe('group_changed')
    })

    it('archive check: the members of a deleted leader are in no group', async () => {
        const { cache, make, leaderOf } = setup()
        const a = make('a', { active: false, archived: true })
        const m = make('m', { groupLeaderId: a.id })
        await cache.deleteSession(a.id)
        expect(leaderOf(m.id)).toBe(a.id)
        expect(cache.checkArchiveGroup(m.id, a.id, 'default')).toBe('group_changed')
        expect(cache.checkArchiveGroup(m.id, null, 'default')).toBeNull()
    })

    it('archive check: a leader with a running or starting member is not archived', () => {
        const { store, cache, make } = setup()
        const a = make('a')
        make('done', { groupLeaderId: a.id, active: false, archived: true })
        expect(cache.checkArchiveGroup(a.id, null, 'default')).toBeNull()

        // Created by the hub, its agent has not connected yet.
        const m = make('m', { groupLeaderId: a.id })
        expect(m.active).toBe(false)
        expect(cache.checkArchiveGroup(a.id, null, 'default')).toBe('group_members_running')

        store.sessions.updateSessionMetadata(m.id, { ...m.metadata!, lifecycleState: 'running' }, m.metadataVersion, 'default')
        cache.refreshSession(m.id)
        expect(cache.checkArchiveGroup(a.id, null, 'default')).toBe('group_members_running')

        cache.changeGroup(m.id, { action: 'leave' }, 'default')
        expect(cache.checkArchiveGroup(a.id, null, 'default')).toBeNull()
    })

    it('random sequence keeps group invariants', async () => {
        const { store, cache, make, leaderOf } = setup()
        const ids: string[] = []
        for (let i = 0; i < 6; i++) ids.push(make(`s${i}`).id)

        const rand = (n: number) => {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0
            return state % n
        }
        let state = 123456789

        const exists = (id: string) => cache.getSession(id) !== undefined
        const liveLeaderId = (id: string) => {
            const lid = leaderOf(id)
            return lid && exists(lid) ? lid : undefined
        }
        const hasMembers = (id: string) => ids.some((other) => other !== id && exists(other) && liveLeaderId(other) === id)

        for (let step = 0; step < 200; step++) {
            const a = ids[rand(ids.length)]
            const b = ids[rand(ids.length)]
            const op = rand(7)
            if (op === 0) {
                // create
                ids.push(make(`s-extra-${step}`).id)
            } else if (op === 1) {
                // spawn rule
                if (exists(a)) {
                    const stateA = {
                        liveLeaderId: liveLeaderId(a),
                        hasStaleLeaderId: Boolean(leaderOf(a)) && !liveLeaderId(a)
                    }
                    const resolved = cache.resolveSpawnGroupLeader(a, 'default')
                    if (stateA.liveLeaderId) {
                        expect(resolved).toBe(stateA.liveLeaderId)
                    } else {
                        expect(resolved).toBe(a)
                    }
                    ids.push(make(`child-${step}`, { groupLeaderId: resolved }).id)
                }
            } else if (op === 2) {
                // join
                if (exists(a) && exists(b)) cache.changeGroup(a, { action: 'join', leaderId: b }, 'default')
            } else if (op === 3) {
                // leave
                if (exists(a)) cache.changeGroup(a, { action: 'leave' }, 'default')
            } else if (op === 4) {
                // ungroup
                if (exists(a)) cache.changeGroup(a, { action: 'ungroup' }, 'default')
            } else if (op === 5) {
                // delete
                if (exists(a)) {
                    store.sessions.deleteSession(a, 'default')
                    cache.refreshSession(a)
                }
            } else {
                // merge
                if (exists(a) && exists(b) && a !== b) {
                    await cache.mergeSessions(a, b, 'default')
                }
            }

            for (const id of ids) {
                if (!exists(id)) continue
                // Not even the id of a deleted leader may stay on a leader.
                if (hasMembers(id)) expect(leaderOf(id)).toBeUndefined()
            }
        }
    })
})
