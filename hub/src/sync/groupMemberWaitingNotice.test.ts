import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import {
    buildGroupMemberWaitingLocalId,
    formatGroupMemberWaitingMessage,
    GroupMemberWaitingNoticeService,
    isGroupMemberWaitingLocalId,
    MEMBER_WAITING_NOTICE_DELAY_MS,
    type MemberWaitingSessionView
} from './groupMemberWaitingNotice'

type Harness = {
    store: Store
    sessions: Map<string, MemberWaitingSessionView>
    sent: Array<{ sessionId: string; text: string; localId: string }>
    /** Every send the service asked for, counted before the store's own idempotency. */
    readonly attempts: number
    wakes: string[]
    wakeImpl: (sessionId: string) => boolean | Promise<boolean>
    service: GroupMemberWaitingNoticeService
    /** A hub restart: a new service over the same store, with nothing remembered in memory. */
    restart(): void
    advance(ms: number): void
    now(): number
    addSession(id: string, overrides?: Partial<MemberWaitingSessionView>): MemberWaitingSessionView
}

function makeHarness(options: {
    delayMs?: number
    wake?: (sessionId: string) => boolean | Promise<boolean>
    dbPath?: string
} = {}): Harness {
    const store = new Store(options.dbPath ?? ':memory:')
    const sessions = new Map<string, MemberWaitingSessionView>()
    const sent: Harness['sent'] = []
    const attempts = { count: 0 }
    const wakes: string[] = []
    let now = 1_000_000
    const harness: Harness = {
        store,
        sessions,
        sent,
        get attempts() { return attempts.count },
        wakes,
        wakeImpl: options.wake ?? (() => true),
        service: null as unknown as GroupMemberWaitingNoticeService,
    restart: () => undefined,
        advance(ms: number) {
            now += ms
        },
        now() {
            return now
        },
        addSession(id: string, overrides: Partial<MemberWaitingSessionView> = {}) {
            store.sessions.getOrCreateSession(
                id,
                { path: '/repo', flavor: 'claude', name: overrides.metadata?.name ?? id },
                null,
                overrides.namespace ?? 'default',
                undefined,
                undefined,
                undefined,
                id
            )
            const view: MemberWaitingSessionView = {
                id,
                namespace: 'default',
                active: true,
                updatedAt: now,
                metadata: { name: id },
                agentState: null,
                ...overrides
            }
            sessions.set(id, view)
            return view
        }
    }
    const deps = {
        store,
        getSession: (id: string) => sessions.get(id) ?? null,
        getSessions: () => [...sessions.values()],
        wake: async (id: string) => {
            wakes.push(id)
            return harness.wakeImpl(id)
        },
        sendMessage: async (sessionId: string, payload: { text: string; localId: string }) => {
            attempts.count++
            if (store.messages.lookupQueuedMessage(sessionId, payload.localId).status !== 'absent') return
            store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: payload.text } }, payload.localId)
            sent.push({ sessionId, text: payload.text, localId: payload.localId })
        },
        delayMs: options.delayMs ?? MEMBER_WAITING_NOTICE_DELAY_MS,
        now: () => now
    }
    harness.service = new GroupMemberWaitingNoticeService(deps)
    harness.restart = () => { harness.service = new GroupMemberWaitingNoticeService(deps) }
    return harness
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 10))

describe('GroupMemberWaitingNoticeService', () => {
    it('formats permission and input notices with member link, request id, and approval boundary', () => {
        const perm = formatGroupMemberWaitingMessage({
            memberSessionId: 'm-1',
            memberName: 'api worker',
            request: { id: 'perm-1', kind: 'permission', tool: 'Bash' }
        })
        expect(perm).toContain('[hapi notice]')
        expect(perm).toContain('"[api worker](/sessions/m-1)"')
        expect(perm).toContain('permission for Bash')
        expect(perm).toContain('perm-1')
        expect(perm).toContain('cannot answer it here')
        // It can be read after the request was answered, so it does not state it as fact.
        expect(perm).toContain('Check with inspect_peer whether it still is')

        const ask = formatGroupMemberWaitingMessage({
            memberSessionId: 'm-2',
            memberName: 'ui worker',
            request: { id: 'ask-9', kind: 'input', tool: 'AskUserQuestion' }
        })
        expect(ask).toContain('an answer (AskUserQuestion)')
        expect(ask).toContain('ask-9')

        const localId = buildGroupMemberWaitingLocalId('m-1', 'perm-1')
        expect(isGroupMemberWaitingLocalId(localId)).toBe(true)
        expect(isGroupMemberWaitingLocalId('ping-peer-1')).toBe(false)
    })

    it('posts one notice into the leader once a member has waited past the delay, and never duplicates', async () => {
        const h = makeHarness({ delayMs: 60_000 })
        h.addSession('leader-1', { metadata: { name: 'Release leader' } })
        h.addSession('member-1', {
            metadata: { name: 'Fix auth', groupLeaderId: 'leader-1' },
            agentState: { requests: { 'perm-1': { tool: 'Bash', arguments: { command: 'rm' }, createdAt: h.now() } } }
        })

        // Before the delay elapses: nothing sent.
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(0)

        h.advance(59_999)
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(0)

        // At delay: one notice lands in the leader.
        h.advance(1)
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0]).toMatchObject({
            sessionId: 'leader-1',
            localId: buildGroupMemberWaitingLocalId('member-1', 'perm-1')
        })
        expect(h.sent[0]!.text).toContain('"[Fix auth](/sessions/member-1)"')
        expect(h.sent[0]!.text).toContain('Bash')
        expect(h.sent[0]!.text).toContain('perm-1')

        // Subsequent sweeps (and even a brand-new service instance simulating hub restart) do not duplicate.
        h.advance(120_000)
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)

        h.restart()
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)
    })

    it('does not notify when the request is answered before the delay elapses', async () => {
        const h = makeHarness({ delayMs: 60_000 })
        h.addSession('leader-1')
        const member = h.addSession('member-1', {
            metadata: { name: 'Worker', groupLeaderId: 'leader-1' },
            agentState: { requests: { 'perm-1': { tool: 'Write', arguments: {}, createdAt: h.now() } } }
        })
        h.service.observe('member-1')
        h.advance(20_000)
        member.agentState = { requests: {} }
        h.service.observe('member-1')
        h.advance(60_000)
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(0)
    })

    it('re-checks after waking an inactive leader: skips if the request was answered mid-wake, and follows a resumed leader id', async () => {
        // Case A: request cleared while wake is in flight → must NOT post a stale notice.
        let resolveWake!: (v: boolean) => void
        const h1 = makeHarness({
            delayMs: 1_000,
            wake: () => new Promise<boolean>((resolve) => { resolveWake = resolve })
        })
        h1.addSession('leader-1', { active: false })
        const m1 = h1.addSession('member-1', {
            metadata: { name: 'Worker', groupLeaderId: 'leader-1' },
            agentState: { requests: { 'perm-1': { tool: 'Bash', arguments: {}, createdAt: h1.now() - 5_000 } } }
        })
        h1.service.sweep()
        expect(h1.wakes).toEqual(['leader-1'])
        m1.agentState = { requests: {} }
        resolveWake(true)
        await flush()
        expect(h1.sent).toHaveLength(0)

        // Case B: wake resumes leader under a new id (`leader-2`) and updates member.groupLeaderId → posts to leader-2.
        const h2 = makeHarness({ delayMs: 1_000 })
        h2.addSession('leader-1', { active: false })
        const m2 = h2.addSession('member-1', {
            metadata: { name: 'Worker', groupLeaderId: 'leader-1' },
            agentState: { requests: { 'perm-2': { tool: 'Bash', arguments: {}, createdAt: h2.now() - 5_000 } } }
        })
        h2.wakeImpl = async () => {
            h2.addSession('leader-2', { active: true })
            h2.sessions.delete('leader-1')
            m2.metadata = { ...m2.metadata, groupLeaderId: 'leader-2' }
            return true
        }
        h2.service.sweep()
        await flush()
        expect(h2.wakes).toEqual(['leader-1'])
        expect(h2.sent).toHaveLength(1)
        expect(h2.sent[0]!.sessionId).toBe('leader-2')
    })

    it('backs off when waking the leader fails and retries immediately when a machine comes back', async () => {
        let canWake = false
        const h = makeHarness({ delayMs: 1_000, wake: () => canWake })
        h.addSession('leader-1', { active: false })
        h.addSession('member-1', {
            metadata: { name: 'Worker', groupLeaderId: 'leader-1' },
            agentState: { requests: { 'perm-1': { tool: 'Bash', arguments: {}, createdAt: h.now() - 5_000 } } }
        })

        h.service.sweep()
        await flush()
        expect(h.wakes).toEqual(['leader-1'])
        expect(h.sent).toHaveLength(0)

        // 5 s later: still backed off, does not hammer wake.
        h.advance(5_000)
        h.service.sweep()
        await flush()
        expect(h.wakes).toEqual(['leader-1'])

        // Machine reconnects → retryDeferred clears backoff and succeeds.
        canWake = true
        h.service.retryDeferred()
        await flush()
        expect(h.wakes).toEqual(['leader-1', 'leader-1'])
        expect(h.sent).toHaveLength(1)
    })

    it('ignores ungrouped sessions, inactive members, archived leaders, and cross-namespace leaders', async () => {
        const h = makeHarness({ delayMs: 1_000 })
        const old = h.now() - 5_000
        h.addSession('archived-leader', { active: false, metadata: { name: 'Archived', lifecycleState: 'archived' } })
        h.addSession('other-ns-leader', { namespace: 'other', metadata: { name: 'Other NS' } })
        h.addSession('ungrouped', { agentState: { requests: { r1: { tool: 'Bash', arguments: {}, createdAt: old } } } })
        h.addSession('inactive-member', {
            active: false,
            metadata: { name: 'Dead', groupLeaderId: 'archived-leader' },
            agentState: { requests: { r2: { tool: 'Bash', arguments: {}, createdAt: old } } }
        })
        h.addSession('member-of-archived', {
            metadata: { name: 'Orphan', groupLeaderId: 'archived-leader' },
            agentState: { requests: { r3: { tool: 'Bash', arguments: {}, createdAt: old } } }
        })
        h.addSession('member-cross-ns', {
            namespace: 'default',
            metadata: { name: 'Cross', groupLeaderId: 'other-ns-leader' },
            agentState: { requests: { r4: { tool: 'Bash', arguments: {}, createdAt: old } } }
        })

        h.service.sweep()
        await flush()
        expect(h.wakes).toHaveLength(0)
        expect(h.sent).toHaveLength(0)
    })

    it('falls back to first-observed time when a request has no createdAt, without resetting on updatedAt bumps', async () => {
        const h = makeHarness({ delayMs: 60_000 })
        h.addSession('leader-1')
        const m = h.addSession('member-1', {
            metadata: { name: 'Legacy', groupLeaderId: 'leader-1' },
            agentState: { requests: { 'perm-legacy': { tool: 'Bash', arguments: {} } } }
        })

        h.service.observe('member-1')
        h.advance(30_000)
        m.updatedAt = h.now()
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(0)

        h.advance(30_000)
        m.updatedAt = h.now()
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0]!.localId).toBe(buildGroupMemberWaitingLocalId('member-1', 'perm-legacy'))
    })

    it('does not post again in this process when the notice is removed from the leader while the request stays pending', async () => {
        const h = makeHarness({ delayMs: 1_000 })
        h.addSession('leader-1')
        h.addSession('member-1', {
            metadata: { name: 'Worker', groupLeaderId: 'leader-1' },
            agentState: { requests: { 'perm-1': { tool: 'Bash', arguments: {}, createdAt: h.now() - 5_000 } } }
        })
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)

        // The user cancels the queued notice (a rewind removes it the same way).
        const db = (h.store as unknown as { db: import('bun:sqlite').Database }).db
        db.prepare('DELETE FROM messages WHERE session_id = ? AND local_id = ?').run('leader-1', buildGroupMemberWaitingLocalId('member-1', 'perm-1'))

        h.advance(5_000)
        h.service.sweep()
        await flush()
        h.advance(5_000)
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)
    })

    it('follows a leader that an OpenCode /clear continues in a replacement session, without re-posting', async () => {
        const h = makeHarness({ delayMs: 1_000 })
        // The clear is reserved: the old row is still the live session, and a message for it lands on the replacement.
        h.addSession('leader-1', {
            metadata: { name: 'Leader', opencodeClearOperation: { replacementSessionId: 'leader-2', state: 'reserved' } }
        })
        h.addSession('leader-2', { active: false, metadata: { name: 'Leader' } })
        h.addSession('member-1', {
            metadata: { name: 'Worker', groupLeaderId: 'leader-1' },
            agentState: { requests: { 'perm-1': { tool: 'Bash', arguments: {}, createdAt: h.now() - 5_000 } } }
        })

        h.service.sweep()
        await flush()
        expect(h.sent.map((entry) => entry.sessionId)).toEqual(['leader-2'])
        // Every sweep looks again, and finds the notice where it landed.
        h.advance(5_000)
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)
        // So does a hub that restarted, which has nothing in memory: the message is the record. It is not
        // asked for again every sweep, which is what looking on the old row would make happen.
        h.restart()
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)
        expect(h.attempts).toBe(1)
        expect(h.wakes).toEqual([])

        // The clear completed: the old row is archived, the leader carries on in the replacement.
        const old = h.sessions.get('leader-1')!
        old.active = false
        old.metadata = {
            name: 'Leader',
            lifecycleState: 'archived',
            supersededBySessionId: 'leader-2',
            opencodeClearOperation: { replacementSessionId: 'leader-2', state: 'completed' }
        }
        h.sessions.get('leader-2')!.active = true
        h.sessions.get('member-1')!.agentState = {
            requests: { 'perm-2': { tool: 'Write', arguments: {}, createdAt: h.now() - 5_000 } }
        }
        h.service.sweep()
        await flush()
        expect(h.sent.map((entry) => [entry.sessionId, entry.localId])).toEqual([
            ['leader-2', buildGroupMemberWaitingLocalId('member-1', 'perm-1')],
            ['leader-2', buildGroupMemberWaitingLocalId('member-1', 'perm-2')]
        ])
    })

    it('leaves no backoff behind when the request is answered while a failed wake is out', async () => {
        let resolveWake!: (value: boolean) => void
        const h = makeHarness({ delayMs: 1_000, wake: () => new Promise<boolean>((resolve) => { resolveWake = resolve }) })
        h.addSession('leader-1', { active: false })
        const member = h.addSession('member-1', {
            metadata: { name: 'Worker', groupLeaderId: 'leader-1' },
            agentState: { requests: { 'perm-1': { tool: 'Bash', arguments: {}, createdAt: h.now() - 5_000 } } }
        })
        h.service.sweep()
        member.agentState = { requests: {} }
        h.service.observe('member-1')
        resolveWake(false)
        await flush()
        expect(h.sent).toHaveLength(0)

        // The same request id is raised again later, and has waited long enough: it is a new request,
        // not one still in backoff for the failure above.
        h.wakeImpl = () => true
        h.advance(1_000)
        member.agentState = { requests: { 'perm-1': { tool: 'Bash', arguments: {}, createdAt: h.now() - 5_000 } } }
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)
    })
})
