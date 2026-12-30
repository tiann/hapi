import { describe, expect, it } from 'bun:test'
import { MACHINE_CAPABILITIES } from '@hapi/protocol'
import type { SyncEvent } from '@hapi/protocol/types'
import { Store } from '../store'
import { SessionCache } from './sessionCache'
import { SyncEngine } from './syncEngine'

/**
 * The wiring, not the service (that has its own tests): that the engine
 * tells the receipt service about the turns and endings it sees, starts a
 * session a reply is waiting for, and that what the service sends lands in
 * the session.
 */

type FakeSession = {
    id: string
    namespace: string
    active: boolean
    thinking: boolean
    name: string
    metadata?: { name?: string; flavor?: string }
    agentState: { requests?: Record<string, { tool: string; arguments: unknown; createdAt?: number }> } | null
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function harness() {
    const store = new Store(':memory:')
    const sessions = new Map<string, FakeSession>()
    const events: SyncEvent[] = []
    const engine = Object.create(SyncEngine.prototype) as SyncEngine
    const internals = engine as unknown as Record<string, unknown>
    internals.historyActionsInFlight = new Set<string>()
    internals.localStarts = new Map<string, number>()

    const addSession = (id: string, view: Partial<FakeSession> = {}): FakeSession => {
        store.sessions.getOrCreateSession(id, { path: '/tmp', flavor: 'claude', name: id }, null, 'default', undefined, undefined, undefined, id)
        const session: FakeSession = { id, namespace: 'default', active: true, thinking: false, name: id, agentState: null, ...view }
        sessions.set(id, session)
        return session
    }

    const machine = { id: 'mac', namespace: 'default', active: true, metadata: { capabilities: [MACHINE_CAPABILITIES.AgentAvailability] } }
    internals.store = store
    internals.sessionCache = {
        getSession: (id: string) => sessions.get(id),
        getSessions: () => [...sessions.values()],
        handleSessionAlive: (payload: { sid: string; thinking?: boolean }) => {
            const session = sessions.get(payload.sid)
            if (!session) return
            // A heartbeat is proof of life, as in the real cache.
            session.active = true
            if (payload.thinking !== undefined) session.thinking = payload.thinking
        },
        applySessionPatch: (id: string, data: Record<string, unknown>) => {
            const session = sessions.get(id)
            if (!session) return false
            const agentState = data.agentState as { value?: FakeSession['agentState'] } | undefined
            if (agentState?.value !== undefined) session.agentState = agentState.value
            if (data.thinking !== undefined) session.thinking = data.thinking === true
            if (data.active !== undefined) session.active = data.active === true
            return true
        },
        handleSessionEnd: (payload: { sid: string }) => {
            const session = sessions.get(payload.sid)
            if (session) {
                session.active = false
                session.thinking = false
            }
        },
        getQueuedThinkingGraceDeadline: () => null
    }
    internals.machineCache = {
        getMachine: () => machine,
        getMachineByNamespace: () => machine,
        handleMachineAlive: () => { machine.active = true }
    }
    internals.eventPublisher = { emit: (event: SyncEvent) => { events.push(event) } }
    internals.archivedForkPending = () => false
    internals.automaticTitleSuggestionService = {
        onTurnStarted: () => undefined,
        onTurnCompleted: async () => undefined,
        forgetSession: () => undefined
    }
    internals.titleTurnCompletedIds = new Set<string>()
    internals.sessionReadyIds = new Set<string>()
    internals.piResumeQuarantinedIds = new Set<string>()
    internals.piUnexpectedTempOriginalIds = new Set<string>()
    internals.messageService = { replayImmediateQueuedMessages: () => 0, followMergedSession: () => undefined }
    // Not under test here, and it leaves a timer behind that outlives the harness.
    internals.requeuePendingJobTerminalWakes = () => undefined
    internals.io = {}
    internals.pendingAutoBridgeReconcile = new Set<string>()
    internals.reconcileCursorAutoBridgeSetting = async () => undefined
    internals.triggerDedupIfNeeded = () => undefined
    internals.markSteerDispatchesUncertain = () => undefined
    internals.reconcileSteerDeliveryOwner = () => undefined
    ;(engine as unknown as Record<string, unknown>).releaseSessionEnumerations = () => undefined

    engine.sendMessage = async (id, payload) => {
        if (store.messages.lookupQueuedMessage(id, String(payload.localId ?? '')).status !== 'absent') return
        store.messages.addMessage(id, { role: 'user', content: { type: 'text', text: payload.text } }, payload.localId ?? undefined)
    }
    /** Whether `resumeSession` succeeds; false stands for a machine that cannot start the session now. */
    let resumable = true
    const resumes: string[] = []
    engine.resumeSession = async (id) => {
        resumes.push(id)
        const session = sessions.get(id)
        if (!session) return { type: 'error' as const, code: 'session_not_found', message: 'gone' }
        if (!resumable) return { type: 'error' as const, code: 'no_machine_online', message: 'machine offline' }
        session.active = true
        return { type: 'success' as const, sessionId: id }
    }

    /** What the hub posted into a session on a receipt: its localId and its text. */
    const receipts = (sessionId: string) => store.messages
        .getMessages(sessionId)
        .filter((message) => message.localId?.startsWith('hapi-receipt:'))
        .map((message) => ({ localId: message.localId as string, text: (message.content as { content: { text: string } }).content.text }))

    return {
        store, sessions, events, engine, addSession, receipts, resumes,
        setResumable: (value: boolean) => { resumable = value },
        machineGone: () => { machine.active = false }
    }
}

async function settle(): Promise<void> {
    for (let i = 0; i < 12; i++) await Promise.resolve()
}

/** The worker took its task and wrote `replies` after it. */
function workerTakes(store: Store, workerId: string, localId: string, replies: string[]): void {
    store.messages.addMessage(workerId, { role: 'user', content: { type: 'text', text: 'the task' } }, localId, null, 100)
    store.messages.markMessagesInvoked(workerId, [localId], 100)
    for (const [index, reply] of replies.entries()) {
        store.messages.addMessage(workerId, { role: 'agent', content: { type: 'text', text: reply } }, undefined, null, 101 + index)
    }
}

describe('SyncEngine: receipts wiring', () => {
    it("a worker's turn ending posts the reply into the session that messaged it, once", async () => {
        const h = harness()
        h.addSession('home')
        h.addSession('worker')
        h.engine.sessionReceipts.register('worker', { parentSessionId: 'home', taskLocalId: 'task-1', kind: 'turn_end' })
        workerTakes(h.store, 'worker', 'task-1', ['Working.'])
        h.engine.handleSessionAlive({ sid: 'worker', time: Date.now(), thinking: true })
        h.engine.handleSessionAlive({ sid: 'worker', time: Date.now(), thinking: true })
        await settle()
        expect(h.receipts('home')).toEqual([])

        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Fixed and verified.' } })
        h.engine.handleSessionAlive({ sid: 'worker', time: Date.now(), thinking: false })
        h.engine.handleSessionAlive({ sid: 'worker', time: Date.now(), thinking: false })
        await settle()

        expect(h.receipts('home')).toHaveLength(1)
        expect(h.receipts('home')[0]!.text).toContain('Fixed and verified.')
        expect(h.receipts('home')[0]!.text).not.toContain('Working.')
        expect(h.store.sessionReceipts.listUnsettled()).toEqual([])
        expect(h.resumes).toEqual([])
    })

    it('a message steered into the turn of a Codex worker is answered together with the task, by the final reply', async () => {
        const h = harness()
        h.addSession('home')
        h.addSession('worker', { metadata: { flavor: 'codex' } })
        for (const taskLocalId of ['task-1', 'task-2']) {
            h.engine.sessionReceipts.register('worker', { parentSessionId: 'home', taskLocalId, kind: 'turn_end' })
        }
        workerTakes(h.store, 'worker', 'task-1', ['Working.'])
        h.engine.handleSessionAlive({ sid: 'worker', time: Date.now(), thinking: true })
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'also this' } }, 'task-2', null, 200)
        h.store.messages.markMessagesInvoked('worker', ['task-2'], 200)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Both done.' } }, undefined, null, 201)
        h.engine.handleSessionAlive({ sid: 'worker', time: Date.now(), thinking: false })
        await settle()

        expect(h.receipts('home')).toHaveLength(1)
        expect(h.receipts('home')[0]!.text).toContain('Both done.')
        expect(h.receipts('home')[0]!.text).not.toContain('Working.')
        expect(h.store.sessionReceipts.listUnsettled()).toEqual([])
    })

    it('a worker session ending settles its receipt from what it wrote', async () => {
        const h = harness()
        h.addSession('home')
        h.addSession('worker')
        h.engine.sessionReceipts.register('worker', { parentSessionId: 'home', taskLocalId: 'task-1', kind: 'turn_end' })
        workerTakes(h.store, 'worker', 'task-1', ['Done before I go.'])

        h.engine.handleSessionEnd({ sid: 'worker', time: Date.now(), reason: 'completed' })
        await settle()

        expect(h.receipts('home')).toHaveLength(1)
        expect(h.receipts('home')[0]!.text).toContain('Done before I go.')
    })

    it('starts a session the reply is for when it is not running, and waits for the machine when it cannot', async () => {
        const h = harness()
        h.addSession('home', { active: false })
        h.addSession('worker')
        h.engine.sessionReceipts.register('worker', { parentSessionId: 'home', taskLocalId: 'task-1', kind: 'turn_end' })
        workerTakes(h.store, 'worker', 'task-1', ['Done.'])

        // The machine cannot start it now.
        h.setResumable(false)
        h.engine.handleSessionEnd({ sid: 'worker', time: Date.now(), reason: 'completed' })
        await settle()
        expect(h.receipts('home')).toEqual([])
        expect(h.resumes).toEqual(['home'])
        // Still owed: the worker is watched no more, but the reply has not gone out.
        expect(h.store.sessionReceipts.listUnsettled().map((receipt) => [receipt.childSessionId, receipt.state])).toEqual([['worker', 'pending']])

        // The machine reports in and the session can be started now.
        h.machineGone()
        h.setResumable(true)
        h.engine.handleMachineAlive({ machineId: 'mac', time: Date.now() })
        await settle()
        await sleep(20)
        expect(h.resumes).toEqual(['home', 'home'])
        expect(h.receipts('home')).toHaveLength(1)
        expect(h.receipts('home')[0]!.text).toContain('Done.')
        expect(h.store.sessionReceipts.listUnsettled()).toEqual([])
    })

    it('nothing reports a worker whose heartbeat has not been heard yet', async () => {
        const h = harness()
        h.addSession('home')
        h.addSession('worker')
        h.engine.sessionReceipts.register('worker', { parentSessionId: 'home', taskLocalId: 'task-1', kind: 'turn_end' })
        // The worker has taken the task and said something on the way; it is mid-turn.
        workerTakes(h.store, 'worker', 'task-1', ['Let me check the file first.'])
        // What a restart leaves in the hub's cache: "not thinking" about every session, whoever is still working.
        h.sessions.get('worker')!.thinking = false

        h.engine.sessionReceipts.retryPending()
        // The look a retry schedules runs on a timer of its own: let it run before judging it.
        await sleep(5)
        expect(h.receipts('home')).toEqual([])

        // Its heartbeat says it is still working; the end of that turn reports the real reply.
        h.engine.handleSessionAlive({ sid: 'worker', time: Date.now(), thinking: true })
        expect(h.receipts('home')).toEqual([])
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Fixed for real.' } })
        h.engine.handleSessionAlive({ sid: 'worker', time: Date.now(), thinking: false })
        await settle()
        expect(h.receipts('home')).toHaveLength(1)
        expect(h.receipts('home')[0]!.text).toContain('Fixed for real.')
        expect(h.receipts('home')[0]!.text).not.toContain('Let me check the file first.')
    })

    it('a worker that is merely not heard from is given time to come back; one that says it ended is believed', async () => {
        const h = harness()
        h.addSession('home')

        // The worker's own runtime reports that its session ended: that is final, and reported at once.
        h.addSession('worker')
        h.engine.sessionReceipts.register('worker', { parentSessionId: 'home', taskLocalId: 'task-1', kind: 'turn_end' })
        workerTakes(h.store, 'worker', 'task-1', [])
        h.engine.handleSessionAlive({ sid: 'worker', time: Date.now(), thinking: true })
        h.engine.handleSessionEnd({ sid: 'worker', time: Date.now(), reason: 'error' })
        await settle()
        expect(h.receipts('home')).toHaveLength(1)
        expect(h.receipts('home')[0]!.text).toContain('it stopped before replying')

        // Another one is lost mid-turn: no end is reported, and the inactivity sweep is the only thing that sees it go.
        h.addSession('worker-2')
        h.engine.sessionReceipts.register('worker-2', { parentSessionId: 'home', taskLocalId: 'task-2', kind: 'turn_end' })
        workerTakes(h.store, 'worker-2', 'task-2', [])
        h.engine.handleSessionAlive({ sid: 'worker-2', time: Date.now(), thinking: true })
        // What `expireInactive` does: the cached session goes inactive, and receipts are told it is gone.
        h.sessions.get('worker-2')!.active = false
        h.sessions.get('worker-2')!.thinking = false
        h.engine.sessionReceipts.onExpired('worker-2')
        await settle()
        expect(h.receipts('home')).toHaveLength(1)
        expect(h.store.sessionReceipts.listUnsettled().map((receipt) => receipt.childSessionId)).toEqual(['worker-2'])

        // It comes back and finishes: that is the reply that arrives, not a report of its silence.
        h.store.messages.addMessage('worker-2', { role: 'agent', content: { type: 'text', text: 'Network died; all done now.' } })
        h.engine.handleSessionAlive({ sid: 'worker-2', time: Date.now(), thinking: true })
        h.engine.handleSessionAlive({ sid: 'worker-2', time: Date.now(), thinking: false })
        await settle()
        expect(h.receipts('home')).toHaveLength(2)
        expect(h.receipts('home')[1]!.text).toContain('Network died; all done now.')
    })

    it('receipts follow a worker that was merged into another session', async () => {
        const h = harness()
        h.addSession('home')
        h.addSession('worker')
        h.engine.sessionReceipts.register('worker', { parentSessionId: 'home', taskLocalId: 'task-1', kind: 'turn_end' })
        h.engine.handleSessionAlive({ sid: 'worker', time: Date.now(), thinking: true })

        // Both halves of the merge, as the session cache and the engine hook do them.
        h.store.sessionReceipts.transfer('worker', 'worker-2')
        const internals = h.engine as unknown as { onSessionMergedAway: (oldId: string, newId: string) => void }
        internals.onSessionMergedAway('worker', 'worker-2')
        h.addSession('worker-2')

        workerTakes(h.store, 'worker-2', 'task-1', ['Done under my new id.'])
        // The turn it was on when merged ends under the new id.
        h.engine.handleSessionAlive({ sid: 'worker-2', time: Date.now(), thinking: true })
        h.engine.handleSessionAlive({ sid: 'worker-2', time: Date.now(), thinking: false })
        await settle()
        expect(h.receipts('home')).toHaveLength(1)
        expect(h.receipts('home')[0]!.text).toContain('Done under my new id.')
    })

    it('a session that is gone for good fails the receipts around it', async () => {
        const h = harness()
        h.addSession('home')
        h.addSession('worker')
        h.addSession('other')
        const waitForWorker = h.engine.sessionReceipts.register('worker', { parentSessionId: 'home', taskLocalId: 'task-1', kind: 'turn_end' })
        const waitingOnWorker = h.engine.sessionReceipts.register('other', { parentSessionId: 'worker', taskLocalId: 'task-2', kind: 'turn_end' })
        const stateOf = (id: string) => h.store.sessionReceipts.get(id)?.state
        expect(stateOf(waitForWorker.id)).toBe('pending')
        expect(stateOf(waitingOnWorker.id)).toBe('pending')

        h.engine.sessionReceipts.forgetSession('worker')
        await settle()
        expect(stateOf(waitForWorker.id)).toBe('failed')
        expect(stateOf(waitingOnWorker.id)).toBe('failed')
        // And nothing is watched any more: a turn that ends later posts nothing.
        workerTakes(h.store, 'other', 'task-2', ['Too late.'])
        h.engine.handleSessionEnd({ sid: 'other', time: Date.now(), reason: 'completed' })
        await settle()
        // Nothing is posted, to either side.
        expect(h.receipts('home')).toEqual([])
    })
})

/**
 * The same engine over the real `SessionCache`, for what only shows with the cache's own rules: it keeps a session
 * "thinking" for 15 s after a message is queued, whatever the session says, and it merges sessions.
 */
function realCacheHarness() {
    const store = new Store(':memory:')
    const events: SyncEvent[] = []
    const engine = Object.create(SyncEngine.prototype) as SyncEngine
    const internals = engine as unknown as Record<string, unknown>
    internals.historyActionsInFlight = new Set<string>()
    internals.localStarts = new Map<string, number>()
    internals.store = store
    const publisher = {
        emit: (event: SyncEvent) => { events.push(event) },
        subscribe: () => () => undefined
    } as never
    const sessionCache = new SessionCache(store, publisher, {
        onSessionMergedAway: (oldId, newId) => {
            ;(engine as unknown as { onSessionMergedAway: (a: string, b: string) => void }).onSessionMergedAway(oldId, newId)
        }
    })
    internals.sessionCache = sessionCache

    const addSession = (id: string, view: { active?: boolean; thinking?: boolean } = {}) => {
        store.sessions.getOrCreateSession(id, { path: '/tmp', flavor: 'claude', name: id }, null, 'default', undefined, undefined, undefined, id)
        sessionCache.refreshSession(id)
        const session = sessionCache.getSession(id)!
        session.active = view.active ?? true
        session.thinking = view.thinking ?? false
    }

    const machine = { id: 'mac', namespace: 'default', active: true, metadata: { capabilities: [MACHINE_CAPABILITIES.AgentAvailability] } }
    internals.machineCache = {
        getMachine: () => machine,
        getMachineByNamespace: () => machine,
        handleMachineAlive: () => { machine.active = true }
    }
    internals.eventPublisher = publisher
    internals.archivedForkPending = () => false
    internals.automaticTitleSuggestionService = {
        onTurnStarted: () => undefined,
        onTurnCompleted: async () => undefined,
        forgetSession: () => undefined
    }
    internals.titleTurnCompletedIds = new Set<string>()
    internals.sessionReadyIds = new Set<string>()
    internals.piResumeQuarantinedIds = new Set<string>()
    internals.piUnexpectedTempOriginalIds = new Set<string>()
    internals.messageService = { replayImmediateQueuedMessages: () => 0, followMergedSession: () => undefined }
    internals.requeuePendingJobTerminalWakes = () => undefined
    internals.io = {}
    internals.pendingAutoBridgeReconcile = new Set<string>()
    internals.reconcileCursorAutoBridgeSetting = async () => undefined
    internals.triggerDedupIfNeeded = () => undefined
    internals.markSteerDispatchesUncertain = () => undefined
    internals.reconcileSteerDeliveryOwner = () => undefined
    internals.reconcilePendingClaudeRewind = () => undefined
    ;(engine as unknown as Record<string, unknown>).releaseSessionEnumerations = () => undefined

    // The real store path: a message for a session that no longer exists is refused, as in production.
    engine.sendMessage = async (id, payload) => {
        if (store.messages.lookupQueuedMessage(id, String(payload.localId ?? '')).status !== 'absent') return
        store.addMessageForCurrentSession(id, { role: 'user', content: { type: 'text', text: payload.text } }, payload.localId ?? undefined)
    }

    const texts = (sessionId: string) => store.messages
        .getMessages(sessionId)
        .filter((message) => message.localId?.startsWith('hapi-receipt:'))
        .map((message) => (message.content as { content: { text: string } }).content.text)

    return { store, engine, sessionCache, addSession, texts }
}

describe('SyncEngine: receipts over the real session cache', () => {
    it("does not read a turn end out of the cache's 15 s thinking grace: a worker that has not started is not reported as stopped", async () => {
        const h = realCacheHarness()
        h.addSession('home')
        h.addSession('worker')
        let now = Date.now()
        const realNow = Date.now
        Date.now = () => now
        try {
            h.engine.handleSessionAlive({ sid: 'worker', time: now, thinking: false })
            // The ping is queued. From here the cache keeps the worker "thinking" for 15 s, for the spinner.
            h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1')
            h.sessionCache.markMessageQueued('worker', now)
            h.engine.sessionReceipts.register('worker', { parentSessionId: 'home', taskLocalId: 'task-1', kind: 'turn_end' })
            // The worker takes it but keeps saying it is not thinking: a slow start, or a flavour whose flag does not show work.
            h.store.messages.markMessagesInvoked('worker', ['task-1'], now + 100)
            now += 5_000
            h.engine.handleSessionAlive({ sid: 'worker', time: now, thinking: false })
            await settle()
            now += 12_000
            h.engine.handleSessionAlive({ sid: 'worker', time: now, thinking: false })
            await settle()
            // The grace ran out between two keepalives that both said "not thinking". That is not a turn that ended.
            expect(h.texts('home')).toEqual([])

            // The turn, when it does start and end, is reported with its reply.
            h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Done: all tests pass.' } }, undefined, null, now + 1_000)
            now += 20_000
            h.engine.handleSessionAlive({ sid: 'worker', time: now, thinking: true })
            h.engine.handleSessionAlive({ sid: 'worker', time: now, thinking: false })
            await settle()
            expect(h.texts('home')).toHaveLength(1)
            expect(h.texts('home')[0]).toContain('Done: all tests pass.')
        } finally {
            Date.now = realNow
        }
    })

    it('a parent that is resumed under a new id gets the reply on the first try', async () => {
        const h = realCacheHarness()
        h.addSession('home-old', { active: false })
        h.addSession('worker', { thinking: true })
        workerTakes(h.store, 'worker', 'task-1', ['Finished while the parent was away.'])
        const receipt = h.engine.sessionReceipts.register('worker', { parentSessionId: 'home-old', taskLocalId: 'task-1', kind: 'turn_end' })
        // Resuming rotates the id: the old row is merged into the new one and deleted.
        h.engine.resumeSession = async (id, namespace) => {
            h.addSession('home-new', { active: true })
            await h.sessionCache.mergeSessions(id, 'home-new', namespace)
            return { type: 'success' as const, sessionId: 'home-new' }
        }

        h.engine.handleSessionEnd({ sid: 'worker', time: Date.now(), reason: 'completed' })
        await settle()

        expect(h.texts('home-new')).toHaveLength(1)
        expect(h.texts('home-new')[0]).toContain('Finished while the parent was away.')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
    })
})

it('wakes inactive OpenCode before retrying an indeterminate row', async () => {
    const h = harness()
    const session = h.addSession('home', { active: false })
    Object.assign(session, { metadata: { flavor: 'opencode' } })
    h.store.messages.addMessage('home', { role: 'user' }, 'q')
    h.store.messages.markMessagesIndeterminate('home', ['q'])
    Object.assign(h.engine, { io: { of: () => ({ adapter: { rooms: new Set(['session:home']) } }) } })
    Object.assign(h.engine, { messageService: {
        retryIndeterminateMessage: async (id: string, localId: string) => ({
            status: h.sessions.get(id)?.active ? 'retried' : 'retry-unavailable', localId
        })
    } })
    expect(await h.engine.retryIndeterminateMessage('home', 'q')).toEqual({ status: 'retried', localId: 'q' })
    expect(h.resumes).toEqual(['home'])
})
