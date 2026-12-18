import { describe, expect, it } from 'bun:test'
import { MACHINE_CAPABILITIES } from '@hapi/protocol'
import type { SyncEvent } from '@hapi/protocol/types'
import { Store } from '../store'
import { buildGroupMemberWaitingLocalId, GROUP_MEMBER_WAITING_LOCAL_ID_PREFIX } from './groupMemberWaitingNotice'
import { SyncEngine } from './syncEngine'

type FakeSession = {
    id: string
    namespace: string
    active: boolean
    thinking: boolean
    updatedAt: number
    metadata: { name?: string; groupLeaderId?: string; lifecycleState?: string; supersededBySessionId?: string } | null
    agentState: { requests?: Record<string, { tool: string; arguments: unknown; createdAt?: number }> } | null
}

function harness() {
    const store = new Store(':memory:')
    const sessions = new Map<string, FakeSession>()
    const events: SyncEvent[] = []
    const engine = Object.create(SyncEngine.prototype) as SyncEngine
    const internals = engine as unknown as Record<string, unknown>
    internals.historyActionsInFlight = new Set<string>()
    internals.titleTurnCompletedIds = new Set<string>()
    internals.sessionReadyIds = new Set<string>()
    internals.piResumeQuarantinedIds = new Set<string>()
    internals.piUnexpectedTempOriginalIds = new Set<string>()
    internals.pendingAutoBridgeReconcile = new Set<string>()

    const addSession = (id: string, overrides: Partial<FakeSession> = {}): FakeSession => {
        store.sessions.getOrCreateSession(
            id,
            { path: '/tmp', flavor: 'claude', name: overrides.metadata?.name ?? id },
            null,
            overrides.namespace ?? 'default',
            undefined,
            undefined,
            undefined,
            id
        )
        const session: FakeSession = {
            id,
            namespace: 'default',
            active: true,
            thinking: false,
            updatedAt: Date.now(),
            metadata: { name: id },
            agentState: null,
            ...overrides
        }
        sessions.set(id, session)
        return session
    }

    const machine = { id: 'mac', namespace: 'default', active: true, metadata: { capabilities: [MACHINE_CAPABILITIES.AgentAvailability] } }
    internals.store = store
    internals.sessionCache = {
        getSession: (id: string) => sessions.get(id),
        getSessions: () => [...sessions.values()],
        applySessionPatch: (id: string, data: Record<string, unknown>) => {
            const session = sessions.get(id)
            if (!session) return false
            const agentState = data.agentState as { value?: FakeSession['agentState'] } | undefined
            if (agentState?.value !== undefined) session.agentState = agentState.value
            if (data.active !== undefined) session.active = data.active === true
            return true
        },
        expireInactive: () => [],
        reconcileKeepaliveIdle: () => undefined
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
    internals.messageService = {
        replayImmediateQueuedMessages: () => 0,
        releaseMatureScheduledMessages: () => undefined
    }
    internals.requeuePendingJobTerminalWakes = () => undefined
    internals.reconcileOpenCodeClears = async () => undefined
    internals.reconcileDerivedToolWork = () => undefined
    internals.openCodeRewindPending = () => false
    internals.reconcileCursorAutoBridgeSetting = async () => undefined
    internals.triggerDedupIfNeeded = () => undefined
    internals.markSteerDispatchesUncertain = () => undefined
    internals.reconcileSteerDeliveryOwner = () => undefined
    internals.releaseSessionEnumerations = () => undefined

    engine.sendMessage = async (id, payload) => {
        if (store.messages.lookupQueuedMessage(id, String(payload.localId ?? '')).status !== 'absent') return
        store.messages.addMessage(id, { role: 'user', content: { type: 'text', text: payload.text } }, payload.localId ?? undefined)
    }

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

    const notices = (sessionId: string) => store.messages
        .getMessages(sessionId)
        .filter((message) => message.localId?.startsWith(GROUP_MEMBER_WAITING_LOCAL_ID_PREFIX))
        .map((message) => ({
            localId: message.localId as string,
            text: (message.content as { content: { text: string } }).content.text
        }))

    return {
        store,
        sessions,
        engine,
        addSession,
        notices,
        resumes,
        setResumable: (value: boolean) => { resumable = value },
        machineGone: () => { machine.active = false }
    }
}

async function settle(): Promise<void> {
    for (let i = 0; i < 16; i++) await Promise.resolve()
}

describe('SyncEngine: group member waiting notices wiring', () => {
    it('notifies the leader once a waiting member crosses the delay, waking an inactive leader when the machine returns', async () => {
        const h = harness()
        h.addSession('leader', { active: false, metadata: { name: 'Release leader' } })
        h.addSession('member', {
            active: true,
            metadata: { name: 'Fix tests', groupLeaderId: 'leader' },
            agentState: { requests: { 'perm-1': { tool: 'Bash', arguments: {}, createdAt: Date.now() - 120_000 } } }
        })

        // Machine offline first: sweep defers delivery.
        h.setResumable(false)
        h.machineGone()
        h.engine.groupMemberWaitingNotices.sweep()
        await settle()
        expect(h.resumes).toEqual(['leader'])
        expect(h.notices('leader')).toEqual([])

        // Machine reconnects: handleMachineAlive retries and posts the notice once.
        h.setResumable(true)
        h.engine.handleMachineAlive({ machineId: 'mac', time: Date.now() })
        await settle()
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(h.notices('leader')).toHaveLength(1)
        expect(h.notices('leader')[0]).toMatchObject({
            localId: buildGroupMemberWaitingLocalId('member', 'perm-1')
        })
        expect(h.notices('leader')[0]!.text).toContain('"[Fix tests](/sessions/member)"')
        expect(h.notices('leader')[0]!.text).toContain('Bash')
    })

    it('observes agentState patches from handleRealtimeEvent immediately', async () => {
        const h = harness()
        h.addSession('leader', { active: true, metadata: { name: 'Release leader' } })
        h.addSession('member', { active: true, metadata: { name: 'API worker', groupLeaderId: 'leader' } })

        h.engine.handleRealtimeEvent({
            type: 'session-updated',
            sessionId: 'member',
            namespace: 'default',
            data: {
                agentState: {
                    version: 1,
                    value: { requests: { 'ask-1': { tool: 'AskUserQuestion', arguments: {}, createdAt: Date.now() - 120_000 } } }
                }
            }
        } as SyncEvent)
        await settle()

        expect(h.notices('leader')).toHaveLength(1)
        expect(h.notices('leader')[0]!.text).toContain('an answer (AskUserQuestion)')
        expect(h.notices('leader')[0]!.text).toContain('ask-1')
    })

    it('starts a leader that an OpenCode /clear replaced in its replacement, and posts the notice there', async () => {
        const h = harness()
        h.addSession('leader-old', {
            active: false,
            metadata: { name: 'Release leader', lifecycleState: 'archived', supersededBySessionId: 'leader-new' }
        })
        h.addSession('leader-new', { active: false, metadata: { name: 'Release leader' } })
        h.addSession('member', {
            metadata: { name: 'Fix tests', groupLeaderId: 'leader-old' },
            agentState: { requests: { 'perm-1': { tool: 'Bash', arguments: {}, createdAt: Date.now() - 120_000 } } }
        })

        h.engine.groupMemberWaitingNotices.sweep()
        await settle()
        await new Promise((resolve) => setTimeout(resolve, 20))

        // The old row is not resumed: that is refused. The replacement is the session now.
        expect(h.resumes).toEqual(['leader-new'])
        expect(h.notices('leader-old')).toEqual([])
        expect(h.notices('leader-new')).toHaveLength(1)
        expect(h.notices('leader-new')[0]!.text).toContain('"[Fix tests](/sessions/member)"')
    })
})
