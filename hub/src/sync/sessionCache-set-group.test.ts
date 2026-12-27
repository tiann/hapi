import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { SessionGroupMembershipConflictError, SessionGroupStartingConflictError } from '../store/sessions'
import { RpcRegistry } from '../socket/rpcRegistry'
import type { EventPublisher } from './eventPublisher'
import type { RpcGateway } from './rpcGateway'
import { SessionCache } from './sessionCache'
import { SessionGroupArchiveConflictError, SyncEngine } from './syncEngine'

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

    it('rejects regrouping while an archive is already in flight for the promoted member or group', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        const oldLeader = engine.getOrCreateSession(
            'old-lead',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            null,
            'default'
        )
        const heir = engine.getOrCreateSession(
            'heir',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude', groupLeaderId: oldLeader.id },
            null,
            'default'
        )
        const sibling = engine.getOrCreateSession(
            'sibling',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude', groupLeaderId: oldLeader.id },
            null,
            'default'
        )

        let killEntered!: () => void
        const killStarted = new Promise<void>(resolve => { killEntered = resolve })
        let finishKill!: () => void
        const killGate = new Promise<void>(resolve => { finishKill = resolve })

        const rpc = (engine as unknown as { rpcGateway: RpcGateway }).rpcGateway
        rpc.killSession = async () => {
            killEntered()
            await killGate
            return {}
        }

        // Archive starts first (accepted by dissolve membership check) and waits on stop RPC.
        const archivePromise = engine.archiveSession(heir.id)
        await killStarted

        // Promoting or detaching the archiving member while its stop RPC is in flight must fail.
        expect(() => engine.setSessionGroup(heir.id, 'lead')).toThrow(SessionGroupArchiveConflictError)
        expect(() => engine.setSessionGroup(heir.id, 'leave')).toThrow(SessionGroupArchiveConflictError)
        // Promoting a sibling whose takeover would re-point the archiving member must also fail.
        expect(() => engine.setSessionGroup(sibling.id, 'lead')).toThrow(SessionGroupArchiveConflictError)

        // Group membership remains unchanged while archive completes.
        expect(engine.getSession(heir.id)?.metadata?.groupLeaderId).toBe(oldLeader.id)
        expect(engine.getSession(sibling.id)?.metadata?.groupLeaderId).toBe(oldLeader.id)
        expect(engine.getSession(oldLeader.id)?.metadata?.groupLeaderId).toBeUndefined()

        finishKill()
        await archivePromise
        // After archive finishes, sibling can still leave cleanly.
        engine.setSessionGroup(sibling.id, 'leave')
        expect(engine.getSession(sibling.id)?.metadata?.groupLeaderId).toBeUndefined()
    })

    it('rejects promoting a still-starting preallocated peer until the agent adopts it', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        const oldLeader = engine.getOrCreateSession(
            'old-lead',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            null,
            'default'
        )
        const sibling = engine.getOrCreateSession(
            'sibling',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude', groupLeaderId: oldLeader.id },
            null,
            'default'
        )

        let spawnEntered!: () => void
        const spawnStarted = new Promise<void>(resolve => { spawnEntered = resolve })
        let finishSpawn!: (result: { type: 'error'; message: string; childStarted: false }) => void
        const spawnGate = new Promise<{ type: 'error'; message: string; childStarted: false }>(resolve => {
            finishSpawn = resolve
        })

        const rpc = (engine as unknown as { rpcGateway: RpcGateway }).rpcGateway
        rpc.spawnSession = async () => {
            spawnEntered()
            return await spawnGate
        }

        // Start a peer spawn; hub preallocates a stub row before the Runner replies.
        const spawnPromise = engine.spawnSession(
            'machine-1',
            '/tmp/project',
            'claude',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'default',
            undefined,
            oldLeader.id
        )
        await spawnStarted

        const pendingPeer = engine.getSessions().find(
            s => s.metadata?.groupLeaderId === oldLeader.id && s.id !== sibling.id
        )
        expect(pendingPeer).toBeDefined()

        // Promoting the preallocated stub while the Runner response is pending must fail.
        expect(() => engine.setSessionGroup(pendingPeer!.id, 'lead')).toThrow(SessionGroupStartingConflictError)
        expect(engine.getSession(oldLeader.id)?.metadata?.groupLeaderId).toBeUndefined()
        expect(engine.getSession(sibling.id)?.metadata?.groupLeaderId).toBe(oldLeader.id)

        // When the Runner rejects before starting a child, the hub deletes the stub
        // without orphaning the leader or sibling.
        finishSpawn({ type: 'error', message: 'runner refused', childStarted: false })
        await spawnPromise
        expect(engine.getSession(pendingPeer!.id)).toBeUndefined()
        expect(engine.getSession(oldLeader.id)?.metadata?.groupLeaderId).toBeUndefined()
        expect(engine.getSession(sibling.id)?.metadata?.groupLeaderId).toBe(oldLeader.id)

        // Once another preallocated peer is adopted by its CLI, promotion succeeds cleanly.
        const adoptedId = 'peer-adopted'
        engine.getOrCreateSession(
            `machine-spawn:${adoptedId}`,
            { path: '/tmp/project', host: 'localhost', flavor: 'claude', groupLeaderId: oldLeader.id },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            adoptedId
        )
        expect(() => engine.setSessionGroup(adoptedId, 'lead')).toThrow(SessionGroupStartingConflictError)
        store.sessions.adoptPreallocatedSession(
            adoptedId,
            'live-peer-tag',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude', groupLeaderId: oldLeader.id },
            null,
            'default'
        )
        engine.setSessionGroup(adoptedId, 'lead')
        expect(engine.getSession(adoptedId)?.metadata?.groupLeaderId).toBeUndefined()
        expect(engine.getSession(oldLeader.id)?.metadata?.groupLeaderId).toBe(adoptedId)
        expect(engine.getSession(sibling.id)?.metadata?.groupLeaderId).toBe(adoptedId)
    })

    it('rejects a stale promotion when the member moved under another leader without changing its own ID', () => {
        const { cache, make, leaderOf } = setup()
        const leaderA = make('leader-a')
        const leaderB = make('leader-b')
        const memberFromA = make('member-a', leaderA.id)
        const siblingOfB = make('sibling-b', leaderB.id)

        // Simulate leader A merging into leader B: member-a keeps its own ID but now points to leader B.
        cache.setSessionGroup(memberFromA.id, 'leave')
        const store = (cache as unknown as { store: Store }).store
        const stored = store.sessions.getSessionByNamespace(memberFromA.id, 'default')!
        store.sessions.updateSessionMetadata(
            memberFromA.id,
            { ...(stored.metadata as Record<string, unknown>), groupLeaderId: leaderB.id },
            stored.metadataVersion,
            'default',
            { touchUpdatedAt: false }
        )
        cache.refreshSession(memberFromA.id)

        // A stale menu action carrying leader A as expectedGroupLeaderId must not take over leader B's group.
        expect(() => cache.setSessionGroup(memberFromA.id, 'lead', { expectedGroupLeaderId: leaderA.id }))
            .toThrow(SessionGroupMembershipConflictError)
        expect(leaderOf(memberFromA.id)).toBe(leaderB.id)
        expect(leaderOf(leaderB.id)).toBeUndefined()
        expect(leaderOf(siblingOfB.id)).toBe(leaderB.id)

        // Sending the current leader ID succeeds.
        cache.setSessionGroup(memberFromA.id, 'lead', { expectedGroupLeaderId: leaderB.id })
        expect(leaderOf(memberFromA.id)).toBeUndefined()
        expect(leaderOf(leaderB.id)).toBe(memberFromA.id)
        expect(leaderOf(siblingOfB.id)).toBe(memberFromA.id)
    })

    it('throws SessionGroupMembershipConflictError when expectedGroupLeaderId is supplied after the member already left', () => {
        const { cache, make } = setup()
        const leader = make('leader')
        const member = make('member', leader.id)

        cache.setSessionGroup(member.id, 'leave')

        // Stale regroup carrying the former leader ID reports membership conflict (409 group-membership-changed)
        // rather than generic ungrouped error.
        expect(() => cache.setSessionGroup(member.id, 'lead', { expectedGroupLeaderId: leader.id }))
            .toThrow(SessionGroupMembershipConflictError)
        expect(() => cache.setSessionGroup(member.id, 'leave', { expectedGroupLeaderId: leader.id }))
            .toThrow(SessionGroupMembershipConflictError)
        // Without an expectation, an ungrouped session still reports the generic error.
        expect(() => cache.setSessionGroup(member.id, 'leave'))
            .toThrow('Session is not in a group')
    })
})
