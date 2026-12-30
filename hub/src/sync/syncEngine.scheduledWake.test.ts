import { afterEach, describe, expect, it, mock } from 'bun:test'
import type { SyncEvent } from '@hapi/protocol/types'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SessionWakeGate } from './sessionWakeGate'
import { SyncEngine } from './syncEngine'

type FakeSession = { id: string; namespace: string; active: boolean }

/**
 * Minimal construction, the same pattern as sessionJobWake.engine.test.ts:
 * Object.create skips field initializers, so only the collaborators the tick
 * reaches for are seeded.
 */
function stubEngine(store: Store, sessions: Map<string, FakeSession>) {
    const engine = Object.create(SyncEngine.prototype) as SyncEngine
    const events: SyncEvent[] = []
    const internals = engine as unknown as Record<string, unknown>
    internals.store = store
    internals.sessionCache = {
        getSession: (id: string) => sessions.get(id),
        expireInactive: () => [],
        getSessions: () => [...sessions.values()],
        reconcileKeepaliveIdle: () => undefined
    }
    internals.machineCache = { expireInactive: () => undefined }
    internals.historyActionsInFlight = new Set<string>()
    internals.eventPublisher = { emit: (event: SyncEvent) => { events.push(event) } }
    internals.openCodeRewindPending = () => false
    internals.reconcileOpenCodeClears = async () => undefined
    internals.reconcileDerivedToolWork = () => undefined
    return { engine, events, internals }
}

function makeSession(store: Store, tag: string): FakeSession {
    const id = store.sessions.getOrCreateSession(tag, { path: '/tmp', flavor: 'cursor' }, null, 'default').id
    return { id, namespace: 'default', active: true }
}

/** The 5s hub timer entry point. */
function tick(engine: SyncEngine): void {
    ;(engine as unknown as { expireInactive(): void }).expireInactive()
}

/** Let a wake attempt (and its rejection) settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

/** Poll until the fire-and-forget wake has had its effect. */
async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!condition()) {
        if (Date.now() > deadline) throw new Error('the wake did not get there in time')
        await new Promise((resolve) => setTimeout(resolve, 5))
    }
}

describe('SyncEngine resumes a session whose scheduled message came due', () => {
    afterEach(() => {
        mock.restore()
    })

    function harness() {
        const store = new Store(':memory:')
        const idle = makeSession(store, 'idle')
        idle.active = false
        const running = makeSession(store, 'running')
        const sessions = new Map<string, FakeSession>([[idle.id, idle], [running.id, running]])
        const { engine, internals } = stubEngine(store, sessions)
        const resumed: string[] = []
        internals.reopenSession = async (id: string) => {
            resumed.push(id)
            return { type: 'error', code: 'no_machine_online', message: 'No machine online' }
        }
        // What MessageService.releaseMatureScheduledMessages reports for this tick.
        const released = { sessions: [] as string[] }
        internals.messageService = {
            releaseMatureScheduledMessages: () => released.sessions
        }
        return { engine, resumed, released, idle, running }
    }

    it('resumes the session that is not running and leaves a running one alone', async () => {
        const h = harness()
        h.released.sessions = [h.running.id, h.idle.id]

        tick(h.engine)
        await settle()

        expect(h.resumed).toEqual([h.idle.id])
    })

    it('resumes nothing when no scheduled message was released', async () => {
        const h = harness()

        tick(h.engine)
        await settle()

        expect(h.resumed).toEqual([])
    })

    it('backs off after a failed resume instead of retrying on every tick', async () => {
        const h = harness()
        h.released.sessions = [h.idle.id]

        tick(h.engine)
        await settle()
        expect(h.resumed).toEqual([h.idle.id])

        tick(h.engine)
        tick(h.engine)
        await settle()
        expect(h.resumed).toEqual([h.idle.id])
    })
})

describe('A scheduled wake takes the path a client reopening the session takes', () => {
    /**
     * A real engine, so the gate is wired to the engine's own reopen path and
     * the archive rollback and the Pi attempt reconciliation are the production
     * ones. Only the runner (rpcGateway) and the message release are stand-ins.
     */
    function realEngine() {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        engine.getOrCreateMachine(
            'machine-1',
            { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
            { status: 'running', capabilities: { piExistingSessionResume: true } },
            'default'
        )
        engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })
        const internals = engine as unknown as Record<string, any>
        // What MessageService.releaseMatureScheduledMessages reports for this tick.
        const released = { sessions: [] as string[] }
        internals.messageService.releaseMatureScheduledMessages = () => released.sessions
        const spawned: Array<string | undefined> = []
        const refusedSpawn = async (...args: unknown[]) => {
            spawned.push(args[12] as string | undefined)
            return { type: 'error' as const, message: 'spawn refused' }
        }
        internals.rpcGateway.spawnSession = refusedSpawn
        return { store, engine, internals, released, spawned, refusedSpawn }
    }

    it('puts the archive back when the runner refuses to spawn an archived session', async () => {
        const h = realEngine()
        try {
            const session = h.engine.getOrCreateSession('archived-scheduled', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'claude', claudeSessionId: 'claude-1',
                lifecycleState: 'archived', lifecycleStateSince: 100, archivedBy: 'hub', archiveReason: 'inactivity',
            }, null, 'default')
            h.released.sessions = [session.id]

            tick(h.engine)
            await until(() => h.spawned.length === 1)
            await until(() => !(h.internals.historyActionsInFlight as Set<string>).has(session.id))

            const after = h.engine.getSession(session.id)?.metadata
            expect(after?.lifecycleState).toBe('archived')
            expect(after?.archivedBy).toBe('hub')
            expect(after?.archiveReason).toBe('inactivity')
            expect(h.engine.getSession(session.id)?.active).toBe(false)
        } finally {
            h.engine.stop()
        }
    })

    it('reports a Cursor session that cannot be reopened as unavailable and leaves it archived', async () => {
        const h = realEngine()
        try {
            const session = h.engine.getOrCreateSession('archived-cursor-without-chat-id', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'cursor',
                lifecycleState: 'archived', archivedBy: 'hub', archiveReason: 'inactivity',
            }, null, 'default')
            h.store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'earlier prompt' } })
            h.released.sessions = [session.id]

            tick(h.engine)
            await until(() => !(h.internals.historyActionsInFlight as Set<string>).has(session.id))

            expect(h.spawned).toEqual([])
            const gate = h.internals.wakeGate as SessionWakeGate
            expect(gate.lastFailure(session.id)?.code).toBe('resume_unavailable')
            expect(h.engine.getSession(session.id)?.metadata?.lifecycleState).toBe('archived')
        } finally {
            h.engine.stop()
        }
    })

    it('reconciles a Pi resume attempt left behind by an earlier hub instead of failing on it for good', async () => {
        const h = realEngine()
        try {
            const session = h.engine.getOrCreateSession('pi-stale-attempt', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi', piSessionId: 'pi-native-1',
                piResumeAttempt: { state: 'resuming', machineId: 'machine-1', startedAt: 1 },
            }, null, 'default')
            const inFlight = h.internals.historyActionsInFlight as Set<string>
            h.internals.rpcGateway.stopRunnerSession = async () => 'already_gone'
            h.internals.rpcGateway.spawnSession = async (...args: unknown[]) => {
                h.spawned.push(args[12] as string | undefined)
                h.engine.handleSessionAlive({ sid: session.id, time: Date.now() })
                h.engine.handleSessionReady({ sid: session.id, time: Date.now() })
                return { type: 'success' as const, sessionId: session.id }
            }
            h.released.sessions = [session.id]

            // First attempt: the runner confirms the old child is gone, so the stale marker is cleared.
            tick(h.engine)
            await until(() => h.engine.getSession(session.id)?.metadata?.piResumeAttempt === undefined)
            await until(() => !inFlight.has(session.id))
            expect(h.spawned).toEqual([])

            // The gate backs off after that answer; past the backoff the next attempt spawns.
            ;(h.internals.wakeGate as SessionWakeGate).forget(session.id)
            tick(h.engine)
            await until(() => h.spawned.length === 1)
            await until(() => !inFlight.has(session.id))
            expect(h.spawned).toEqual([session.id])
            expect(h.engine.getSession(session.id)?.active).toBe(true)
            expect(h.internals.wakeGate.lastFailure(session.id)).toBeUndefined()
        } finally {
            h.engine.stop()
        }
    })
})
