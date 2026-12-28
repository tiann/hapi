import { afterEach, describe, expect, it, setSystemTime } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import type { SyncEvent } from '@hapi/protocol/types'
import { InputTranslationService } from './inputTranslation'
import { continuePrompt } from './interruptedTurns'
import { SyncEngine } from './syncEngine'

const NAMESPACE = 'default'
const MACHINE = 'machine-1'
const PID = 4242
const START_MARKER = 'Mon Jan  1 00:00:00 2024'

function collectEvents(): { events: SyncEvent[]; sink: { broadcast(event: SyncEvent): void } } {
    const events: SyncEvent[] = []
    return {
        events,
        sink: { broadcast(event: SyncEvent) { events.push(event) } }
    }
}

function createEngine(rooms?: Map<string, Set<string>>, store = new Store(':memory:'), sentPrompts: unknown[] = []): {
    store: Store
    engine: SyncEngine
    events: SyncEvent[]
} {
    const { events, sink } = collectEvents()
    const emit = (_event: string, update: { body?: { t?: string } }) => {
        if (update.body?.t === 'new-message') sentPrompts.push(update)
    }
    const io = rooms
        ? {
            of: (_name: string) => ({
                adapter: { rooms },
                to: () => ({ emit })
            })
        }
        : {}
    const engine = new SyncEngine(store, io as never, new RpcRegistry(), sink as never)
    return { store, engine, events }
}

function registerMachine(engine: SyncEngine): void {
    engine.getOrCreateMachine(
        MACHINE,
        { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
        null,
        NAMESPACE
    )
    engine.handleMachineAlive({ machineId: MACHINE, time: Date.now() })
}

function createOwnedSession(
    engine: SyncEngine,
    tag: string,
    overrides: Record<string, unknown> = {}
) {
    return engine.getOrCreateSession(
        tag,
        {
            path: '/tmp/project',
            host: 'localhost',
            machineId: MACHINE,
            hostPid: PID,
            hostStartMarker: START_MARKER,
            startedBy: 'runner',
            lifecycleState: 'running',
            flavor: 'claude',
            claudeSessionId: 'claude-session-1',
            ...overrides
        },
        null,
        NAMESPACE,
        'sonnet'
    )
}

function markActive(engine: SyncEngine, sessionId: string, thinking = true): void {
    engine.handleSessionAlive({
        sid: sessionId,
        time: Date.now(),
        thinking,
        mode: 'remote'
    })
}

describe('handleSessionChildExited owner guard', () => {
    it('leaves the first prompt queued when the runner reports exit before native session creation', () => {
        const { engine, store } = createEngine(new Map())
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'offline-exit', { flavor: 'opencode' })
            markActive(engine, id)
            store.messages.addMessage(id, { role: 'user', content: { type: 'text', text: 'hello' } }, 'pending')
            expect(engine.handleSessionChildExited({
                machineId: MACHINE, namespace: NAMESPACE, sid: id, pid: PID,
                processStartMarker: START_MARKER, time: Date.now()
            })).toBe(true)
            expect(store.messages.getImmediateQueuedLocalMessages(id)).toHaveLength(1)
        } finally {
            engine.stop()
        }
    })

    it('holds remote OpenCode input across reattachment when session-end was lost', () => {
        const { engine, store } = createEngine(new Map())
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'offline-exit', { flavor: 'opencode', opencodeSessionId: 'native' })
            markActive(engine, id)
            store.messages.addMessage(id, { role: 'user', content: { type: 'text', text: 'hello' } }, 'pending')
            expect(engine.handleSessionChildExited({
                machineId: MACHINE, namespace: NAMESPACE, sid: id, pid: PID,
                processStartMarker: START_MARKER, time: Date.now()
            })).toBe(true)
            markActive(engine, id)
            expect(store.messages.lookupQueuedMessage(id, 'pending').status).toBe('indeterminate')
            expect(store.messages.getImmediateQueuedLocalMessages(id)).toHaveLength(0)
        } finally {
            engine.stop()
        }
    })

    it.each([
        { before: 'nothing', after: 'nothing', status: 'indeterminate' },
        { before: 'a disconnect', after: 'nothing', status: 'queued' },
        { before: 'a disconnect', after: 'a hub restart', status: 'queued' },
        { before: 'a disconnect', after: 'a catch-up request', status: 'indeterminate' },
        { before: 'a disconnect', after: 'a reconnect and the same request again', status: 'indeterminate' },
        { before: '10 s of silence', after: 'nothing', status: 'queued' },
        { before: '10 s of silence', after: 'a keepalive', status: 'indeterminate' },
        { before: 'the start of a clear', after: 'nothing', status: 'queued' }
    ])('finds an OpenCode prompt $status after a machine restart if $before came before it and $after after it', async ({ before, after, status }) => {
        const rooms = new Map<string, Set<string>>()
        const sentPrompts: unknown[] = []
        let { engine, store } = createEngine(rooms, undefined, sentPrompts)
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'offline-exit', { flavor: 'opencode', opencodeSessionId: 'native' })
            rooms.set(`session:${id}`, new Set(['socket']))
            markActive(engine, id)
            if (before === 'a disconnect') rooms.clear()
            if (before === '10 s of silence') setSystemTime(Date.now() + 10_000)
            if (before === 'the start of a clear') expect(engine.reserveOpenCodeClearSession(id, NAMESPACE).type).toBe('success')
            const isRepeated = after === 'a reconnect and the same request again'
            const request = { text: 'hello', localId: isRepeated ? 'prompt' : undefined }
            await engine.sendMessage(id, request)
            if (isRepeated) {
                rooms.set(`session:${id}`, new Set(['socket']))
                await engine.sendMessage(id, request)
            }
            if (after === 'a keepalive') markActive(engine, id)
            if (after === 'a catch-up request') {
                sentPrompts.push(...engine.getDeliverableMessagesAfter(id, { afterSeq: 0, limit: 10, now: Date.now() }))
            }
            if (after === 'a hub restart') {
                engine.stop()
                engine = createEngine(rooms, store, sentPrompts).engine
            }
            expect(sentPrompts).toHaveLength(status === 'queued' ? 0 : 1)
            engine.handleSessionChildExited({
                machineId: MACHINE, namespace: NAMESPACE, sid: id, pid: PID,
                processStartMarker: START_MARKER, time: Date.now(), whileRunnerDown: true
            })
            const [prompt] = store.messages.getMessages(id, 10)
            expect(store.messages.lookupQueuedMessage(id, prompt!.id).status).toBe(status)
        } finally {
            setSystemTime()
            engine.stop()
        }
    })

    it.each([
        { prompt: 'was sent when it was due', dueIn: 60_000, isSilent: false, status: 'indeterminate', sent: 1, sentAgain: 0 },
        { prompt: 'was due while the session was silent', dueIn: 60_000, isSilent: true, status: 'queued', sent: 0, sentAgain: 1 },
        { prompt: 'is not due yet', dueIn: 120_000, isSilent: false, status: 'queued', sent: 0, sentAgain: 0 },
        { prompt: 'is not due yet and comes from an older hub', dueIn: 120_000, isOld: true, isSilent: false, status: 'queued', sent: 0, sentAgain: 0 }
    ])('finds a scheduled OpenCode prompt $status after a machine restart if it $prompt', async ({ dueIn, isOld, isSilent, status, sent, sentAgain }) => {
        const sentPrompts: unknown[] = []
        const rooms = new Map<string, Set<string>>()
        const { engine, store } = createEngine(rooms, undefined, sentPrompts)
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'offline-exit', { flavor: 'opencode', opencodeSessionId: 'native' })
            rooms.set(`session:${id}`, new Set(['socket']))
            markActive(engine, id)
            const scheduledAt = Date.now() + dueIn
            if (isOld) store.messages.addMessage(id, { role: 'user', content: { type: 'text', text: 'hello' } }, 'prompt', scheduledAt)
            else await engine.sendMessage(id, { text: 'hello', localId: 'prompt', scheduledAt })
            setSystemTime(Date.now() + 61_000)
            if (!isSilent) markActive(engine, id)
            engine['expireInactive']()
            expect(sentPrompts).toHaveLength(sent)

            engine.handleSessionChildExited({
                machineId: MACHINE, namespace: NAMESPACE, sid: id, pid: PID,
                processStartMarker: START_MARKER, time: Date.now(), whileRunnerDown: true
            })
            expect(store.messages.lookupQueuedMessage(id, 'prompt').status).toBe(status)
            markActive(engine, id)
            engine['expireInactive']()
            expect(sentPrompts).toHaveLength(sent + sentAgain)
        } finally {
            setSystemTime()
            engine.stop()
        }
    })

    it.each([
        { isConnected: true, isLocal: false, status: 'indeterminate' },
        { isConnected: false, isLocal: false, status: 'queued' },
        { isConnected: true, isLocal: true, status: 'queued' }
    ])('finds an OpenCode prompt $status if a terminal opens the session before its exit is reported (sent while connected: $isConnected, to a terminal: $isLocal)', async ({ isConnected, isLocal, status }) => {
        const rooms = new Map<string, Set<string>>()
        const { engine, store } = createEngine(rooms)
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'opened', { flavor: 'opencode', opencodeSessionId: 'native' })
            markActive(engine, id)
            if (isLocal) engine.getSession(id)!.agentState = { controlledByUser: true }
            if (isConnected) rooms.set(`session:${id}`, new Set(['socket']))
            await engine.sendMessage(id, { text: 'hello', localId: 'prompt' })
            engine['sessionCache'].expireInactive(Date.now() + 310_000)
            expect(await engine.prepareLocalResume(id, NAMESPACE)).toMatchObject({ type: 'success' })
            expect(store.messages.lookupQueuedMessage(id, 'prompt').status).toBe(status)
        } finally {
            engine.stop()
        }
    })

    it('holds remote OpenCode input after expiry', () => {
        const { engine, store } = createEngine(new Map())
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'offline-exit', { flavor: 'opencode', opencodeSessionId: 'native' })
            markActive(engine, id)
            store.messages.addMessage(id, { role: 'user', content: { type: 'text', text: 'hello' } }, 'pending')
            engine['sessionCache'].expireInactive(Date.now() + 310_000)
            expect(engine.getSession(id)?.active).toBe(false)
            expect(engine.handleSessionChildExited({
                machineId: MACHINE, namespace: NAMESPACE, sid: id, pid: PID,
                processStartMarker: START_MARKER, time: Date.now()
            })).toBe(false)
            markActive(engine, id)
            expect(store.messages.lookupQueuedMessage(id, 'pending').status).toBe('indeterminate')
            expect(store.messages.getImmediateQueuedLocalMessages(id)).toHaveLength(0)
        } finally {
            engine.stop()
        }
    })

    it('holds remote OpenCode input after reservation', async () => {
        const { engine, store } = createEngine(new Map())
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'offline-exit', { flavor: 'opencode', opencodeSessionId: 'native' })
            markActive(engine, id)
            const reserved = engine.reserveOpenCodeClearSession(id, NAMESPACE)
            if (reserved.type !== 'success') throw new Error('reservation failed')
            await engine.sendMessage(id, { text: 'hello', localId: 'pending' })
            expect(store.messages.getMessages(reserved.sessionId, 10)).toHaveLength(1)
            expect(engine.handleSessionChildExited({
                machineId: MACHINE, namespace: NAMESPACE, sid: id, pid: PID,
                processStartMarker: START_MARKER, time: Date.now()
            })).toBe(true)
            markActive(engine, id)
            expect(store.messages.lookupQueuedMessage(id, 'pending').status).toBe('indeterminate')
            expect(store.messages.getImmediateQueuedLocalMessages(id)).toHaveLength(0)
        } finally {
            engine.stop()
        }
    })

    it('marks the current owner inactive instead of waiting for the keep-alive grace', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-current-owner')
            markActive(engine, session.id)

            expect(engine.getSession(session.id)?.active).toBe(true)
            expect(engine.getSession(session.id)?.thinking).toBe(true)

            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })

            expect(handled).toBe(true)
            const after = engine.getSession(session.id)
            expect(after?.active).toBe(false)
            expect(after?.thinking).toBe(false)
            // "inactive, not archived": the row stays resumable.
            expect(after?.metadata?.lifecycleState).toBe('running')
            expect(after?.metadata?.archivedBy).toBeUndefined()
        } finally {
            engine.stop()
        }
    })

    it('expires the session at once, without ending it, when its process was found gone at runner start', () => {
        const { engine, store, events } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-while-runner-down')
            markActive(engine, session.id)
            const lastHeardAt = engine.getSession(session.id)!.activeAt

            engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: lastHeardAt + 240_000,
                whileRunnerDown: true
            })

            expect(engine.getSession(session.id)).toMatchObject({ active: false, thinking: false, activeAt: lastHeardAt })
            expect(store.turns.list(NAMESPACE, 0, lastHeardAt + 1)).toMatchObject([{ endReason: 'expired', endedAt: lastHeardAt }])
            expect(events.some((event) => event.type === 'session-ended')).toBe(false)
        } finally {
            engine.stop()
        }
    })

    it('ignores a late notice about an older pid after the session was resumed elsewhere', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-stale-pid')
            markActive(engine, session.id)

            // Resume elsewhere: same row, new process generation in metadata.
            engine.handleSessionEnd({ sid: session.id, time: Date.now(), reason: 'terminated' })
            const resumedPid = PID + 1
            const current = engine.getSession(session.id)!
            current.metadata = {
                ...current.metadata!,
                hostPid: resumedPid,
                hostStartMarker: 'Tue Jan  2 00:00:00 2024'
            }
            markActive(engine, session.id)

            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })

            expect(handled).toBe(false)
            expect(engine.getSession(session.id)?.active).toBe(true)
        } finally {
            engine.stop()
        }
    })

    it('ignores a reused pid whose process generation differs', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-stale-marker')
            markActive(engine, session.id)

            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: 'Wed Jan  3 00:00:00 2024',
                time: Date.now()
            })

            expect(handled).toBe(false)
            expect(engine.getSession(session.id)?.active).toBe(true)
        } finally {
            engine.stop()
        }
    })

    it('ignores a no-marker notice older than the current owner registration when the session has no start marker', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            // sessionFactory leaves hostStartMarker undefined when the
            // start-marker probe fails, so the guard must fall back to time.
            const firstRegistrationAt = Date.now() - 5_000
            const session = createOwnedSession(engine, 'child-exit-no-marker-stale', {
                hostStartMarker: undefined,
                lifecycleStateSince: firstRegistrationAt
            })
            markActive(engine, session.id)

            // The pid was reused: a new owner generation re-registered the same
            // pid (still without a marker) after the old process had exited.
            const reregisteredAt = Date.now() - 1_000
            const current = engine.getSession(session.id)!
            current.metadata = {
                ...current.metadata!,
                hostPid: PID,
                hostStartMarker: undefined,
                lifecycleStateSince: reregisteredAt
            }

            const staleHandled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: undefined,
                time: firstRegistrationAt + 1_000
            })
            expect(staleHandled).toBe(false)
            expect(engine.getSession(session.id)?.active).toBe(true)

            // A notice at or after the current owner's registration is about
            // the live owner and must still deactivate immediately.
            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: undefined,
                time: Date.now()
            })
            expect(handled).toBe(true)
            expect(engine.getSession(session.id)?.active).toBe(false)
            expect(engine.getSession(session.id)?.thinking).toBe(false)
        } finally {
            engine.stop()
        }
    })

    it('ignores a notice carrying a marker when the session registered none', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-notice-marker-only', {
                hostStartMarker: undefined
            })
            markActive(engine, session.id)

            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: 'Wed Jan  3 00:00:00 2024',
                time: Date.now()
            })

            expect(handled).toBe(false)
            expect(engine.getSession(session.id)?.active).toBe(true)
        } finally {
            engine.stop()
        }
    })

    it('ignores notices from a different machine or namespace', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-cross-machine')
            markActive(engine, session.id)

            expect(engine.handleSessionChildExited({
                machineId: 'machine-2',
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })).toBe(false)
            expect(engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: 'other',
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })).toBe(false)
            expect(engine.getSession(session.id)?.active).toBe(true)
        } finally {
            engine.stop()
        }
    })

    it('is a no-op for an already inactive session', () => {
        const { engine, events } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-already-inactive')

            expect(engine.getSession(session.id)?.active).toBe(false)
            expect(engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })).toBe(false)
            expect(events.filter((event) => event.type === 'session-ended')).toHaveLength(0)
        } finally {
            engine.stop()
        }
    })
})

describe('HAPI_CONTINUE_INTERRUPTED_SESSIONS', () => {
    async function restartMachine(options: {
        thinking: boolean; promptWhileDown?: boolean; hubToo?: boolean; duplicate?: boolean
        waiting?: 'background task' | 'waiting mark'; killed?: boolean; expiredBefore?: boolean
        memoryBefore?: number; memoryAfter?: number; openedInTerminal?: boolean
    }) {
        let { engine, store, events } = createEngine(new Map())
        const resumed: string[] = []
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'cut-off', options.waiting === 'waiting mark' ? { waiting: { since: 1 } } : {})
            markActive(engine, id, options.thinking)
            if (options.waiting === 'background task') engine.handleBackgroundTasks(id, [{ id: 'b1', type: 'local_bash', description: 'build' }])
            const pids = new Map([[id, PID]])
            if (options.duplicate) {
                const duplicate = createOwnedSession(engine, 'duplicate', { hostPid: PID + 1 })
                markActive(engine, duplicate.id, false)
                pids.set(duplicate.id, PID + 1)
            }
            if (options.promptWhileDown) await engine.sendMessage(id, { text: 'hello', localId: 'while-down' })
            if (options.hubToo) {
                engine.stop()
                const aWeekAgo = Date.now() - 7 * 24 * 60 * 60_000
                store['db'].prepare('UPDATE sessions SET created_at = ?, active_at = ?').run(aWeekAgo, aWeekAgo)
                engine = createEngine(new Map(), store).engine
                registerMachine(engine)
            }
            engine.resumeSession = async (sessionId) => {
                resumed.push(sessionId)
                markActive(engine, sessionId, false)
                return { type: 'success', sessionId }
            }
            const readMemory = (collectedAt: number, memoryPercent?: number) => {
                if (memoryPercent === undefined) return
                engine.handleMachineAlive({ machineId: MACHINE, time: Date.now(), health: { collectedAt, memoryPercent } })
            }
            readMemory(1, options.memoryBefore)
            if (options.expiredBefore) engine['sessionCache'].expireInactive(Date.now() + 10 * 60_000)
            for (const [sid, pid] of pids) {
                engine.handleSessionChildExited({
                    machineId: MACHINE, namespace: NAMESPACE, sid, pid,
                    processStartMarker: START_MARKER, time: Date.now(),
                    ...(options.killed ? { killed: true } : { whileRunnerDown: true })
                })
            }
            readMemory(2, options.memoryAfter ?? (options.memoryBefore === undefined ? 50 : undefined))
            await new Promise((resolve) => setTimeout(resolve, 20))
            if (options.openedInTerminal) {
                await engine.prepareLocalResume(id, NAMESPACE)
                setSystemTime(Date.now() + 5 * 60_000)
                registerMachine(engine)
                markActive(engine, id, false)
            }
            engine['expireInactive']()
            await new Promise((resolve) => setTimeout(resolve, 20))
            return {
                resumed: resumed.length,
                ended: events.flatMap((event) => event.type === 'session-ended' ? [event.reason] : []),
                prompts: engine.getSessions().flatMap((session) => store.messages.getMessages(session.id, 10)).map((message) => message.content)
            }
        } finally {
            engine.stop()
        }
    }

    afterEach(() => {
        delete process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS
        setSystemTime()
    })

    it('reopens a session that was cut off mid-turn and tells the agent to continue', async () => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        expect(await restartMachine({ thinking: true })).toMatchObject({
            resumed: 1,
            prompts: [{ role: 'user', content: { text: continuePrompt({}) }, meta: { sentFrom: 'hapi-system' } }]
        })
    })

    it('does so after the hub restarted too, however long ago the session was stored as active', async () => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        expect(await restartMachine({ thinking: true, hubToo: true })).toMatchObject({
            resumed: 1,
            prompts: [{ content: { text: continuePrompt({}) } }]
        })
    })

    it.each([
        { thinking: true },
        { thinking: false, waiting: 'background task' as const }
    ])('does so in the duplicate that the session is merged into when it expires ($thinking, $waiting)', async (options) => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        expect(await restartMachine({ ...options, duplicate: true })).toMatchObject({
            resumed: 1,
            prompts: [{ content: { text: continuePrompt({ waiting: Boolean(options.waiting) }) } }]
        })
    })

    it.each([
        { waiting: 'background task' as const },
        { waiting: 'waiting mark' as const },
        { waiting: 'waiting mark' as const, hubToo: true }
    ])('reopens an idle session that was waiting for something ($waiting, hub restarts too: $hubToo)', async (options) => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        expect(await restartMachine({ thinking: false, ...options })).toMatchObject({
            resumed: 1,
            prompts: [{ content: { text: continuePrompt({ waiting: true }) } }]
        })
    })

    it.each([
        { thinking: true },
        { thinking: false, waiting: 'background task' as const },
        { thinking: false, waiting: 'background task' as const, expiredBefore: true }
    ])('reopens a session whose process was killed ($thinking, $waiting, expired before: $expiredBefore)', async (options) => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        expect(await restartMachine({ ...options, killed: true })).toMatchObject({
            resumed: 1,
            ended: [],
            prompts: [{ content: { text: continuePrompt({ waiting: Boolean(options.waiting), killed: true }) } }]
        })
    })

    it.each([
        { isConnected: true, thinking: true, setting: '1', status: 'indeterminate' },
        { isConnected: false, thinking: true, setting: '1', status: 'queued' },
        { isConnected: false, thinking: false, setting: '1', status: 'queued' },
        { isConnected: true, thinking: true, setting: '0', status: 'indeterminate' },
        { isConnected: false, thinking: true, setting: '0', status: 'queued' }
    ])('finds an OpenCode prompt $status after a kill (sent while connected: $isConnected, mid-turn: $thinking, setting: $setting)', async ({ isConnected, thinking, setting, status }) => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = setting
        const rooms = new Map<string, Set<string>>()
        const { engine, store } = createEngine(rooms)
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'killed', { flavor: 'opencode', opencodeSessionId: 'native' })
            markActive(engine, id, thinking)
            if (isConnected) rooms.set(`session:${id}`, new Set(['socket']))
            await engine.sendMessage(id, { text: 'hello', localId: 'prompt' })
            engine.handleSessionChildExited({
                machineId: MACHINE, namespace: NAMESPACE, sid: id, pid: PID,
                processStartMarker: START_MARKER, time: Date.now(), killed: true
            })
            expect(store.messages.lookupQueuedMessage(id, 'prompt').status).toBe(status)
        } finally {
            engine.stop()
        }
    })

    it('does not reopen one while its machine is short of memory', async () => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        expect(await restartMachine({ thinking: true, killed: true, memoryBefore: 10 })).toMatchObject({ resumed: 0 })
        expect(await restartMachine({ thinking: true, killed: true, memoryBefore: 10, memoryAfter: 90 })).toMatchObject({ resumed: 0 })
        expect(await restartMachine({ thinking: true, killed: true, memoryBefore: 95, memoryAfter: 89 })).toMatchObject({ resumed: 1 })
        expect(await restartMachine({ thinking: true, memoryBefore: 95 })).toMatchObject({ resumed: 1 })
    })

    it.each([
        { thinking: true },
        { thinking: false, waiting: { since: 1 } }
    ])('leaves a session alone that got a prompt between two reports of the same kill (thinking: $thinking)', async ({ thinking, waiting }) => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        const { engine } = createEngine(new Map())
        const resumed: string[] = []
        const tick = async () => {
            engine['expireInactive']()
            await new Promise((resolve) => setTimeout(resolve, 5))
        }
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'killed', { waiting })
            markActive(engine, id, thinking)
            engine.resumeSession = async (sessionId) => {
                resumed.push(sessionId)
                return { type: 'success', sessionId }
            }
            const report = () => engine.handleSessionChildExited({
                machineId: MACHINE, namespace: NAMESPACE, sid: id, pid: PID,
                processStartMarker: START_MARKER, time: Date.now(), killed: true
            })
            report()
            await new Promise((resolve) => setTimeout(resolve, 5))
            await engine.sendMessage(id, { text: 'hello', localId: 'mine' })
            await tick()
            report()
            await tick()
            expect(resumed).toEqual([])
        } finally {
            engine.stop()
        }
    })

    it.each([
        { flavor: 'claude', isConnected: true, hubToo: false, resumed: [1, 2, 3, 3], status: 'queued' },
        { flavor: 'claude', isConnected: true, hubToo: true, resumed: [1, 2, 3, 4], status: 'queued' },
        // Once it was sent, nobody knows whether the agent took it.
        { flavor: 'opencode', isConnected: true, hubToo: false, resumed: [1, 1, 1, 1], status: 'indeterminate' },
        { flavor: 'opencode', isConnected: false, hubToo: false, resumed: [1, 2, 2, 2], status: 'indeterminate' }
    ])('reopens a session up to three times that is killed each time before it takes the message ($flavor, sent while connected: $isConnected, hub restarts too: $hubToo)', async (options) => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        const rooms = new Map<string, Set<string>>()
        const { engine: firstEngine, store } = createEngine(rooms)
        let engine = firstEngine
        let resumed = 0
        const start = () => {
            registerMachine(engine)
            engine.resumeSession = async (sessionId) => {
                resumed += 1
                const row = store.sessions.getSession(sessionId)!
                // Each process shares either its PID or its start time with the last one.
                store.sessions.updateSessionMetadata(sessionId, {
                    ...row.metadata as object, hostPid: PID + Math.floor(resumed / 2), hostStartMarker: `generation ${Math.ceil(resumed / 2)}`
                }, row.metadataVersion, NAMESPACE)
                engine.handleRealtimeEvent({ type: 'session-updated', sessionId })
                markActive(engine, sessionId, false)
                return { type: 'success', sessionId }
            }
        }
        try {
            start()
            const { id } = createOwnedSession(engine, 'killed', { flavor: options.flavor, opencodeSessionId: 'native' })
            markActive(engine, id)
            if (options.isConnected) rooms.set(`session:${id}`, new Set(['socket']))
            const counts: number[] = []
            for (let kills = 1; kills <= 4; kills += 1) {
                if (options.hubToo && kills > 1) {
                    engine.stop()
                    engine = createEngine(rooms, store).engine
                    start()
                }
                const { hostPid, hostStartMarker } = engine.getSession(id)!.metadata!
                for (let reports = 1; reports <= 2; reports += 1) {
                    engine.handleSessionChildExited({
                        machineId: MACHINE, namespace: NAMESPACE, sid: id, pid: hostPid!,
                        processStartMarker: hostStartMarker, time: Date.now(), killed: true
                    })
                }
                engine.handleMachineAlive({ machineId: MACHINE, time: Date.now(), health: { collectedAt: kills, memoryPercent: 50 } })
                engine['expireInactive']()
                await new Promise((resolve) => setTimeout(resolve, 10))
                counts.push(resumed)
            }
            expect(counts).toEqual([...options.resumed])
            const messages = store.messages.getMessages(id, 10)
            expect(messages).toHaveLength(1)
            expect(store.messages.lookupQueuedMessage(id, messages[0]!.id).status).toBe(options.status)
        } finally {
            engine.stop()
        }
    })

    it.each(['before', 'during'])('leaves a session to the terminal whose process is killed %s the handoff', async (when) => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        const { engine } = createEngine(new Map())
        let resumed = 0
        try {
            registerMachine(engine)
            engine.resumeSession = async (sessionId) => {
                resumed += 1
                return { type: 'success', sessionId }
            }
            const { id } = createOwnedSession(engine, 'killed')
            markActive(engine, id)
            const kill = async () => {
                engine.handleSessionChildExited({
                    machineId: MACHINE, namespace: NAMESPACE, sid: id, pid: PID,
                    processStartMarker: START_MARKER, time: Date.now(), killed: true
                })
            }
            if (when === 'before') await kill()
            engine['rpcGateway'].handoffSessionToLocal = kill
            await expect(engine.handoffSessionToLocal(id, NAMESPACE)).resolves.toEqual({ type: 'success' })
            engine.handleMachineAlive({ machineId: MACHINE, time: Date.now(), health: { collectedAt: 1, memoryPercent: 50 } })
            engine['expireInactive']()
            await new Promise((resolve) => setTimeout(resolve, 10))
            expect(resumed).toBe(0)
        } finally {
            engine.stop()
        }
    })

    it.each([
        { thinking: true, isRunnerBackFirst: false },
        { thinking: true, isRunnerBackFirst: true },
        { thinking: false, isRunnerBackFirst: false }
    ])('leaves a session to the terminal that finds its process gone (thinking: $thinking, reported by a runner first: $isRunnerBackFirst)', async ({ thinking, isRunnerBackFirst }) => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        const { engine, events } = createEngine(new Map())
        let resumed = 0
        try {
            registerMachine(engine)
            engine.resumeSession = async (sessionId) => {
                resumed += 1
                return { type: 'success', sessionId }
            }
            const { id } = createOwnedSession(engine, 'killed')
            markActive(engine, id, thinking)
            const gone = { pid: PID, processStartMarker: START_MARKER }
            const report = () => engine.handleSessionChildExited({
                ...gone, machineId: MACHINE, namespace: NAMESPACE, sid: id, time: Date.now(), whileRunnerDown: true
            })
            if (isRunnerBackFirst) report()
            const exited = [{ pid: PID - 1, processStartMarker: START_MARKER }, gone]
            await expect(engine.prepareLocalResume(id, NAMESPACE, { machineId: MACHINE, exited })).resolves.toEqual({ type: 'success', revived: false })
            report()
            engine['expireInactive']()
            await new Promise((resolve) => setTimeout(resolve, 10))
            expect(resumed).toBe(0)
            expect(events.some((event) => event.type === 'session-ended')).toBe(false)
        } finally {
            engine.stop()
        }
    })

    it.each([
        { reason: 'its process is still connected', isConnected: true },
        { reason: 'another process runs it by now', pid: PID - 1 },
        { reason: 'the PID was reused', processStartMarker: 'another generation' },
        { reason: 'it is on another machine', machineId: 'machine-2' }
    ])('does not believe a terminal that the process of a session is gone if $reason', async ({ isConnected, machineId = MACHINE, pid = PID, processStartMarker = START_MARKER }) => {
        const rooms = new Map<string, Set<string>>()
        const { engine } = createEngine(rooms)
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'running')
            markActive(engine, id)
            if (isConnected) rooms.set(`session:${id}`, new Set(['socket']))
            await expect(engine.prepareLocalResume(id, NAMESPACE, { machineId, exited: [{ pid, processStartMarker }] }))
                .resolves.toMatchObject({ type: 'error', code: 'session_active' })
            expect(engine.getSession(id)).toMatchObject({ active: true, thinking: true })
        } finally {
            engine.stop()
        }
    })

    /** A prompt for the cut-off session is still being translated when its machine goes down. Later the session is merged into another one. */
    async function mergeWhileTranslating(beforeMerge: (engine: SyncEngine, otherId: string, translate: () => Promise<void>) => Promise<void>) {
        const { engine, store } = createEngine(new Map())
        const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'cut-off', { translateInput: true })
            markActive(engine, id)
            const other = createOwnedSession(engine, 'other', { claudeSessionId: 'claude-session-2', translateInput: false })
            engine.resumeSession = async (sessionId) => {
                markActive(engine, sessionId, false)
                return { type: 'success', sessionId }
            }
            let finish!: (text: string) => void
            Object.assign(engine['messageService'], {
                inputTranslation: new InputTranslationService({ translate: () => new Promise((resolve) => { finish = resolve }) })
            })
            const prompt = engine.sendMessage(id, { text: '你好', localId: 'translated' })
            await settle()
            const translate = async () => { finish('Hello'); await prompt; await settle() }
            engine.handleSessionChildExited({
                machineId: MACHINE, namespace: NAMESPACE, sid: id, pid: PID,
                processStartMarker: START_MARKER, time: Date.now(), whileRunnerDown: true
            })
            await settle()
            await beforeMerge(engine, other.id, translate)
            await engine['sessionCache'].mergeSessions(id, other.id, NAMESPACE)
            engine['expireInactive']()
            await settle()
            const prompts = () => store.messages.getMessages(other.id, 10)
                .map((message) => (message.content as { content: { text: string } }).content.text)
            const untilTranslated = prompts()
            await translate()
            return { untilTranslated, prompts: prompts() }
        } finally {
            engine.stop()
        }
    }

    it('waits for a prompt that was still being translated when the session was merged', async () => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        expect(await mergeWhileTranslating(async () => {})).toEqual({
            untilTranslated: [],
            prompts: ['Hello', continuePrompt({})]
        })
    })

    it.each(['before', 'after'])('leaves the session alone if the other one was sent a newer prompt, translated %s the merge', async (when) => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        const { prompts } = await mergeWhileTranslating(async (engine, otherId, translate) => {
            await engine.sendMessage(otherId, { text: 'newer', localId: 'newer' })
            if (when === 'before') await translate()
        })
        expect(prompts).toEqual(when === 'before' ? ['Hello', 'newer'] : ['newer', 'Hello'])
    })

    it('leaves a session to the terminal that is opening it', async () => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        expect(await restartMachine({ thinking: true, openedInTerminal: true })).toMatchObject({ resumed: 0, prompts: [] })
    })

    it('sends a prompt that came due in the meantime before it tells the agent to continue', async () => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        const sentPrompts: Array<{ body: { message: { localId: string } } }> = []
        const { engine } = createEngine(new Map(), undefined, sentPrompts)
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'cut-off')
            markActive(engine, id)
            const scheduledAt = Date.now() + 10
            await engine.sendMessage(id, { text: 'hello', localId: 'scheduled', scheduledAt })
            engine.handleSessionChildExited({
                machineId: MACHINE, namespace: NAMESPACE, sid: id, pid: PID,
                processStartMarker: START_MARKER, time: Date.now(), whileRunnerDown: true
            })
            engine.resumeSession = async (sessionId) => {
                await new Promise((resolve) => setTimeout(resolve, scheduledAt - Date.now() + 5))
                sentPrompts.length = 0
                markActive(engine, sessionId, false)
                return { type: 'success', sessionId }
            }
            engine['expireInactive']()
            await new Promise((resolve) => setTimeout(resolve, 40))
            expect(sentPrompts.map(({ body }) => body.message.localId)).toEqual(['scheduled', expect.stringMatching(/^hapi-continue:/)])
        } finally {
            engine.stop()
        }
    })

    it('ends an idle session whose process was killed', async () => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        expect(await restartMachine({ thinking: false, killed: true })).toEqual({ resumed: 0, ended: ['error'], prompts: [] })
    })

    it('leaves an idle session closed', async () => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        expect(await restartMachine({ thinking: false })).toEqual({ resumed: 0, ended: [], prompts: [] })
    })

    it('leaves an idle session closed that was sent a prompt while the machine was down', async () => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        expect(await restartMachine({ thinking: false, promptWhileDown: true })).toMatchObject({
            resumed: 0,
            prompts: [{ content: { text: 'hello' } }]
        })
    })

    it('is off by default', async () => {
        expect(await restartMachine({ thinking: true })).toEqual({ resumed: 0, ended: [], prompts: [] })
        expect(await restartMachine({ thinking: true, killed: true })).toEqual({ resumed: 0, ended: ['error'], prompts: [] })
    })
})
