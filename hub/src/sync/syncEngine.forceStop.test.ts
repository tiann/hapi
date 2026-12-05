import { afterEach, describe, expect, it } from 'bun:test'
import type { SyncEvent } from '@hapi/protocol/types'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { ABORT_RPC_TIMEOUT_MS, OPENCODE_REWIND_PENDING_MESSAGE, SyncEngine, type ForceStopResult } from './syncEngine'
import { RpcTargetMissingError } from './rpcGateway'

/**
 * A stop for a session that an Abort did not stop. The hub as the stop sees
 * it: a real engine, a socket.io namespace whose rooms say who is there, and
 * a CLI and a runner that answer as each test says.
 */
describe('SyncEngine.forceStopSession', () => {
    const NAMESPACE = 'default'

    type StopStatus = 'stopped' | 'already_gone' | 'still_alive' | 'unknown'
    type StopCall = { machineId: string; target: string; processStartMarker?: string; timeoutMs?: number; namespace?: string }
    type AbortCall = { sessionId: string; timeoutMs: number }

    function harness() {
        const store = new Store(':memory:')
        /** room name → the sockets in it. */
        const rooms = new Map<string, Set<string>>()
        const emitted: Array<{ room: string; event: string; payload: { body?: { message?: { localId?: string | null } } } }> = []
        const io = {
            of: () => ({
                to: (room: string) => ({
                    emit: (event: string, payload: unknown) => { emitted.push({ room, event, payload: payload as typeof emitted[number]['payload'] }) }
                }),
                adapter: { rooms },
                sockets: new Map()
            })
        }
        const events: SyncEvent[] = []
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), {
            broadcast: (event: SyncEvent) => { events.push(event) }
        } as never)
        engine.forceStopWaits.abortGraceMs = 30
        engine.forceStopWaits.settleMs = 10
        engine.forceStopWaits.socketLeaveMs = 200
        // The Runner the sessions of this namespace are started by.
        const machineMetadata = { host: 'localhost', platform: 'darwin' } as never
        engine.getOrCreateMachine('machine-1', machineMetadata, null, NAMESPACE)

        const aborts: AbortCall[] = []
        const stops: StopCall[] = []
        let abortAnswer: (call: AbortCall) => Promise<void> = async () => {}
        let stopAnswer: (call: StopCall) => Promise<StopStatus> = async () => 'stopped'
        const gateway = (engine as unknown as { rpcGateway: Record<string, unknown> }).rpcGateway
        gateway.abortSession = async (sessionId: string, timeoutMs: number) => {
            const call: AbortCall = { sessionId, timeoutMs }
            aborts.push(call)
            return abortAnswer(call)
        }
        gateway.stopRunnerSession = async (machineId: string, target: string, opts?: { processStartMarker?: string; timeoutMs?: number }) => {
            const call: StopCall = { machineId, target, ...opts }
            stops.push(call)
            return stopAnswer(call)
        }

        let sessionCount = 0
        const makeSession = (tag: string, metadata: Record<string, unknown> = {}) => engine.getOrCreateSession(`force-stop-${tag}-${++sessionCount}`, {
            path: '/tmp/proj',
            host: 'localhost',
            flavor: 'claude',
            machineId: 'machine-1',
            startedBy: 'runner',
            startedFromRunner: true,
            hostPid: 4242,
            hostStartMarker: 'marker-1',
            claudeSessionId: `claude-${tag}`,
            ...metadata
        }, null, NAMESPACE)

        /** A session with a turn on: what the hub shows when the user presses stop. */
        const running = (tag: string, metadata?: Record<string, unknown>) => {
            const session = makeSession(tag, metadata)
            engine.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: true })
            return session
        }
        const session = (id: string) => engine.getSession(id)!
        /** The cache reads the row again (a test wrote it under the cache). */
        const refresh = (id: string) => (engine as unknown as { sessionCache: { refreshSession: (id: string) => void } }).sessionCache.refreshSession(id)
        /** The row's archive fields as the hub stores them. */
        const storedLifecycle = (id: string) =>
            (store.sessions.getSession(id)?.metadata ?? {}) as { lifecycleState?: string; archivedBy?: string }
        /** What the hub remembers per session about stopping it. */
        const memory = () => (engine as unknown as { stops: StopMemory }).stops
        const room = (id: string) => `session:${id}`
        /** The CLI's socket joins / leaves the session's room. */
        const joinRoom = (id: string) => { rooms.set(room(id), new Set(['cli-socket'])) }
        const leaveRoom = (id: string) => { rooms.delete(room(id)) }
        /** What a CLI writes on its way out when it ends on its own (SIGTERM from the runner). */
        const cliArchives = (id: string) => {
            const stored = store.sessions.getSession(id)!
            store.sessions.updateSessionMetadata(id, {
                ...stored.metadata as object,
                lifecycleState: 'archived',
                lifecycleStateSince: Date.now(),
                archivedBy: 'cli',
                archiveReason: 'Hub restart'
            }, stored.metadataVersion, NAMESPACE, { touchUpdatedAt: false })
            ;(engine as unknown as { sessionCache: { refreshSession: (id: string) => void } }).sessionCache.refreshSession(id)
        }
        /** What the `session-end` handler does: the sweep, then the end of the session. */
        const cliReportsEnd = (id: string) => {
            engine.sweepImmediateQueuedOnSessionEnd(id, Date.now())
            engine.handleSessionEnd({ sid: id, time: Date.now(), reason: 'terminated' })
        }
        const queue = (id: string, localId: string) =>
            store.messages.addMessage(id, { role: 'user', content: { type: 'text', text: localId } }, localId)
        const queued = (id: string) => store.messages.getImmediateQueuedLocalMessages(id).map((message) => message.localId)
        /** What reaches the session's CLI room. */
        const replayed = (id: string) => emitted
            .filter((entry) => entry.room === room(id))
            .map((entry) => entry.payload.body?.message?.localId)

        return {
            store, engine, events, aborts, stops, rooms, emitted,
            setAbortAnswer: (answer: typeof abortAnswer) => { abortAnswer = answer },
            setStopAnswer: (answer: typeof stopAnswer) => { stopAnswer = answer },
            makeSession, running, session, refresh, storedLifecycle, memory, joinRoom, leaveRoom, cliArchives, cliReportsEnd, queue, queued, replayed
        }
    }

    type Harness = ReturnType<typeof harness>
    type StopMemory = {
        pendingAbortArmedAt: Map<string, number>
        pendingAbortTimers: Map<string, unknown>
        queueProtectedUntil: Map<string, number>
        stopping: Map<string, { processEnded: boolean }>
    }

    const nobodyThere = (id: string) => async () => {
        throw new RpcTargetMissingError(`${id}:abort`, 'handler-not-registered')
    }
    const runnerUnreachable = async () => {
        throw new RpcTargetMissingError('machine-1:stop-session', 'handler-not-registered')
    }
    /** Let what the stop started finish (its timers are ms in these tests). */
    const settle = async (ms = 40) => { await new Promise((resolve) => setTimeout(resolve, ms)) }

    it('leaves a session that is not running alone: already-idle', async () => {
        const h = harness()
        const idle = h.makeSession('idle')
        expect(await h.engine.forceStopSession(idle.id, { kill: true })).toEqual({ outcome: 'already-idle' })
        // …online and idle, the same
        h.engine.handleSessionAlive({ sid: idle.id, time: Date.now(), thinking: false })
        expect(await h.engine.forceStopSession(idle.id, { kill: true })).toEqual({ outcome: 'already-idle' })
        expect(h.aborts).toEqual([])
        expect(h.stops).toEqual([])
        h.engine.stop()
    })

    it('aborted: one more ask does it, and the process stays', async () => {
        const h = harness()
        const target = h.running('aborted')
        let answer!: () => void
        h.setAbortAnswer(async ({ sessionId }) => {
            await new Promise<void>((resolve) => { answer = resolve })
            h.engine.handleSessionAlive({ sid: sessionId, time: Date.now(), thinking: false })
        })
        const stopping = h.engine.forceStopSession(target.id, { kill: true })
        await settle(5)
        expect(h.aborts).toHaveLength(1)
        answer()
        expect(await stopping).toEqual({ outcome: 'aborted' })
        expect(h.stops).toEqual([])
        expect(h.session(target.id)).toMatchObject({ active: true, thinking: false })
        h.engine.stop()
    })

    it('asks with a bounded wait: an Abort waits 8 s for the CLI, the one inside a stop 3 s', async () => {
        const h = harness()
        const target = h.running('timeouts')
        await h.engine.abortSession(target.id)
        h.setAbortAnswer(nobodyThere(target.id))
        await h.engine.forceStopSession(target.id, { kill: false })
        expect(h.aborts.map((call) => call.timeoutMs)).toEqual([ABORT_RPC_TIMEOUT_MS, 3_000])
        expect(ABORT_RPC_TIMEOUT_MS).toBe(8_000)
        h.engine.stop()
    })

    it('an Abort ends the grace that keeps a session with a queued prompt shown as running: the agent\'s next idle report says it stopped', async () => {
        const h = harness()
        const target = h.running('grace')
        // A prompt queued while the agent is busy makes the hub keep the session shown as running
        // for a while after an idle report, in case the prompt starts the next turn at once.
        await h.engine.sendMessage(target.id, { text: 'later', localId: 'grace-1', sentFrom: 'webapp' })
        h.engine.handleSessionAlive({ sid: target.id, time: Date.now(), thinking: false })
        expect(h.session(target.id)?.thinking).toBe(true)

        await h.engine.sendMessage(target.id, { text: 'later still', localId: 'grace-2', sentFrom: 'webapp' })
        h.engine.handleSessionAlive({ sid: target.id, time: Date.now(), thinking: true })
        await h.engine.abortSession(target.id)
        h.engine.handleSessionAlive({ sid: target.id, time: Date.now(), thinking: false })
        expect(h.session(target.id)?.thinking).toBe(false)
        // The prompts themselves are where they were: nothing was sent on by the stop.
        expect(h.queued(target.id)).toEqual(['grace-1', 'grace-2'])

        // …and the same for the ask inside a forced stop
        await h.engine.sendMessage(target.id, { text: 'once more', localId: 'grace-3', sentFrom: 'webapp' })
        h.engine.handleSessionAlive({ sid: target.id, time: Date.now(), thinking: true })
        h.setAbortAnswer(async ({ sessionId }) => { h.engine.handleSessionAlive({ sid: sessionId, time: Date.now(), thinking: false }) })
        expect((await h.engine.forceStopSession(target.id, { kill: true })).outcome).toBe('aborted')
        expect(h.stops).toEqual([])
        h.engine.stop()
    })

    it('killed: nobody there to take the Abort, so the runner ends the process. The session is stopped, in the list, and its queue is intact', async () => {
        const h = harness()
        const target = h.running('killed')
        h.queue(target.id, 'parked-1')
        h.queue(target.id, 'parked-2')
        h.setAbortAnswer(nobodyThere(target.id))
        // The CLI was killed outright (SIGKILL): it reports nothing, its socket is simply gone.
        h.leaveRoom(target.id)
        expect(await h.engine.forceStopSession(target.id, { kill: true })).toEqual({ outcome: 'killed' })
        expect(h.stops).toHaveLength(1)
        // Named to the gateway, so that the request goes only to a Runner socket of the session's namespace
        expect(h.stops[0]).toMatchObject({ machineId: 'machine-1', target: target.id, namespace: NAMESPACE })
        // The whole wait for the runner is bounded
        expect(h.stops[0].timeoutMs).toBeGreaterThan(11_000)
        expect(h.stops[0].timeoutMs).toBeLessThanOrEqual(12_000)
        expect(h.session(target.id)).toMatchObject({ active: false, thinking: false })
        expect(h.store.sessions.getSession(target.id)?.active).toBe(false)
        expect(h.session(target.id)?.metadata?.lifecycleState).not.toBe('archived')
        expect(h.queued(target.id)).toEqual(['parked-1', 'parked-2'])
        // The end of the session was published like any other
        expect(h.events.filter((event) => event.type === 'session-ended')).toHaveLength(1)
        // Once the old socket is gone the queue is no longer protected: the next end of the session sweeps as usual
        h.engine.sweepImmediateQueuedOnSessionEnd(target.id, Date.now())
        expect(h.queued(target.id)).toEqual([])
        h.engine.stop()
    })

    it('killed: the CLI ends on its own on the way out. The queue stays, and the archive it writes is taken back', async () => {
        const h = harness()
        const target = h.running('graceful')
        h.joinRoom(target.id)
        h.queue(target.id, 'parked-1')
        h.setAbortAnswer(nobodyThere(target.id))
        h.setStopAnswer(async () => {
            h.cliArchives(target.id)
            h.cliReportsEnd(target.id)
            h.leaveRoom(target.id)
            return 'stopped'
        })
        expect((await h.engine.forceStopSession(target.id, { kill: true })).outcome).toBe('killed')
        expect(h.queued(target.id)).toEqual(['parked-1'])
        expect(h.store.sessions.getSession(target.id)).not.toBeNull()
        expect(h.storedLifecycle(target.id).lifecycleState).toBeUndefined()
        expect(h.storedLifecycle(target.id).archivedBy).toBeUndefined()
        expect(h.session(target.id)).toMatchObject({ active: false, thinking: false })
        // Its own report ended the session once: the hub did not announce a second end
        expect(h.events.filter((event) => event.type === 'session-ended')).toEqual([
            expect.objectContaining({ type: 'session-ended', sessionId: target.id, reason: 'terminated' })
        ])
        h.engine.stop()
    })

    it('killed: the archive the CLI writes lands after the stop looked for it, and is still taken back', async () => {
        const h = harness()
        const target = h.running('late-archive')
        h.setAbortAnswer(nobodyThere(target.id))
        await h.engine.forceStopSession(target.id, { kill: true })
        // Its last write is still on its way when the hub has already ended the session
        h.cliArchives(target.id)
        await settle(20)
        // The re-checks a stop leaves behind are seconds apart; this one is asked for directly
        await (h.engine as unknown as { undoCliArchive: (id: string, notBefore: number) => Promise<void> }).undoCliArchive(target.id, Date.now() - 60_000)
        expect(h.storedLifecycle(target.id).lifecycleState).toBeUndefined()
        h.engine.stop()
    })

    it('takes back only what the CLI archived because it was ended: an older archive, or the hub\'s own, stays', async () => {
        const h = harness()
        const older = h.running('older')
        h.cliArchives(older.id)
        const endedAt = Date.now() + 1
        await (h.engine as unknown as { undoCliArchive: (id: string, notBefore: number) => Promise<void> }).undoCliArchive(older.id, endedAt)
        expect(h.storedLifecycle(older.id).lifecycleState).toBe('archived')

        const byHub = h.running('by-hub')
        const stored = h.store.sessions.getSession(byHub.id)!
        h.store.sessions.updateSessionMetadata(byHub.id, {
            ...stored.metadata as object, lifecycleState: 'archived', lifecycleStateSince: Date.now(), archivedBy: 'hub'
        }, stored.metadataVersion, NAMESPACE, { touchUpdatedAt: false })
        await (h.engine as unknown as { undoCliArchive: (id: string, notBefore: number) => Promise<void> }).undoCliArchive(byHub.id, endedAt)
        expect(h.storedLifecycle(byHub.id).archivedBy).toBe('hub')
        h.engine.stop()
    })

    it('killed: by the process the hub has on record when the runner does not know the session', async () => {
        const h = harness()
        const target = h.running('by-pid')
        h.setAbortAnswer(nobodyThere(target.id))
        h.setStopAnswer(async ({ target: asked }) => asked.startsWith('PID-') ? 'stopped' : 'unknown')
        expect((await h.engine.forceStopSession(target.id, { kill: true })).outcome).toBe('killed')
        // …in both asks, the one by the process too
        expect(h.stops.map(({ target, processStartMarker, namespace }) => [target, processStartMarker, namespace])).toEqual([
            [target.id, undefined, NAMESPACE],
            ['PID-4242', 'marker-1', NAMESPACE]
        ])
        h.engine.stop()
    })

    it('killed: a process that was already gone counts the same', async () => {
        const h = harness()
        const target = h.running('gone')
        h.setAbortAnswer(nobodyThere(target.id))
        h.setStopAnswer(async () => 'already_gone')
        expect((await h.engine.forceStopSession(target.id, { kill: true })).outcome).toBe('killed')
        expect(h.session(target.id)).toMatchObject({ active: false, thinking: false })
        h.engine.stop()
    })

    it('detached: no runner to ask. The hub marks the session stopped, and stops the turn again when the session reports running', async () => {
        const h = harness()
        const target = h.running('detached')
        h.queue(target.id, 'parked-1')
        h.setAbortAnswer(nobodyThere(target.id))
        h.setStopAnswer(runnerUnreachable)
        expect(await h.engine.forceStopSession(target.id, { kill: true })).toEqual({ outcome: 'detached' })
        // What the hub knows by itself: not running. Nothing else was settled: the session did not "end".
        expect(h.session(target.id)).toMatchObject({ active: false, thinking: false })
        expect(h.events.filter((event) => event.type === 'session-ended')).toEqual([])
        expect(h.queued(target.id)).toEqual(['parked-1'])

        // The machine is back and the turn is still on: the stop goes out before anything queued reaches it
        h.aborts.length = 0
        h.joinRoom(target.id)
        h.engine.handleSessionAlive({ sid: target.id, time: Date.now(), thinking: true })
        expect(h.aborts.map((call) => [call.sessionId, call.timeoutMs])).toEqual([[target.id, 3_000]])
        expect(h.replayed(target.id)).toEqual([])
        await settle()

        // It says it stopped: nothing is sent again, and the armed stop is gone
        h.engine.handleSessionAlive({ sid: target.id, time: Date.now(), thinking: false })
        h.engine.handleSessionAlive({ sid: target.id, time: Date.now(), thinking: true })
        expect(h.aborts).toHaveLength(1)
        h.engine.stop()
    })

    it('detached: one Abort at a time, and nothing queued is replayed while it is under way', async () => {
        const h = harness()
        const target = h.running('one-at-a-time')
        h.queue(target.id, 'parked-1')
        h.setAbortAnswer(nobodyThere(target.id))
        h.setStopAnswer(runnerUnreachable)
        await h.engine.forceStopSession(target.id, { kill: true })

        let answer!: () => void
        h.aborts.length = 0
        h.setAbortAnswer(async () => { await new Promise<void>((resolve) => { answer = resolve }) })
        h.joinRoom(target.id)
        h.engine.handleSessionAlive({ sid: target.id, time: Date.now(), thinking: true })
        h.engine.handleSessionAlive({ sid: target.id, time: Date.now(), thinking: true })
        expect(h.aborts).toHaveLength(1)
        expect(h.replayed(target.id)).toEqual([])
        answer()
        await settle()
        // It is still running and the stop was spent: the session reports, and nothing more is sent
        h.engine.handleSessionAlive({ sid: target.id, time: Date.now(), thinking: true })
        expect(h.aborts).toHaveLength(1)
        h.engine.stop()
    })

    it('detached: the stop stays armed when the session reports running but its socket leaves before the Abort is taken', async () => {
        const h = harness()
        const target = h.running('rearmed')
        h.setAbortAnswer(nobodyThere(target.id))
        h.setStopAnswer(runnerUnreachable)
        await h.engine.forceStopSession(target.id, { kill: true })

        h.aborts.length = 0
        h.setAbortAnswer(async () => { throw new RpcTargetMissingError(`${target.id}:abort`, 'socket-disconnected') })
        h.engine.handleSessionAlive({ sid: target.id, time: Date.now(), thinking: true })
        await settle()
        expect(h.aborts).toHaveLength(1)
        // The next time it reports running, it is asked again
        h.setAbortAnswer(async () => {})
        h.engine.handleSessionAlive({ sid: target.id, time: Date.now(), thinking: true })
        expect(h.aborts).toHaveLength(2)
        h.engine.stop()
    })

    it('detached: a stop nobody answered for is not sent again, and an armed stop is dropped once its time has passed', async () => {
        const h = harness()
        const target = h.running('spent')
        h.setAbortAnswer(nobodyThere(target.id))
        h.setStopAnswer(runnerUnreachable)
        await h.engine.forceStopSession(target.id, { kill: true })

        // The CLI is there and does not answer: asking again on every keepalive would be a flood
        h.aborts.length = 0
        h.setAbortAnswer(async () => { throw new Error('operation has timed out') })
        h.engine.handleSessionAlive({ sid: target.id, time: Date.now(), thinking: true })
        await settle()
        h.engine.handleSessionAlive({ sid: target.id, time: Date.now(), thinking: true })
        expect(h.aborts).toHaveLength(1)

        const stale = h.running('stale')
        h.setStopAnswer(runnerUnreachable)
        await h.engine.forceStopSession(stale.id, { kill: false })
        h.aborts.length = 0
        const armed = h.memory()
        armed.pendingAbortArmedAt.set(stale.id, Date.now() - 10 * 60_000 - 1)
        h.engine.handleSessionAlive({ sid: stale.id, time: Date.now(), thinking: true })
        expect(h.aborts).toHaveLength(0)
        expect(armed.pendingAbortArmedAt.has(stale.id)).toBe(false)
        h.engine.stop()
    })

    it('detached when the caller does not allow ending the process, or the session is not a runner\'s to end', async () => {
        const cases: Array<[string, boolean, Record<string, unknown>]> = [
            ['kill not allowed', false, {}],
            ['started from a terminal', true, { startedBy: 'terminal', startedFromRunner: false }],
            ['no machine on record', true, { machineId: undefined }],
            ['a wrapper shared by several sessions', true, { capabilities: { concurrentClients: true } }]
        ]
        for (const [label, kill, metadata] of cases) {
            const h = harness()
            const target = h.running(label, metadata)
            h.setAbortAnswer(nobodyThere(target.id))
            h.setStopAnswer(async () => { throw new Error(`the runner was asked: ${label}`) })
            const result: ForceStopResult = await h.engine.forceStopSession(target.id, { kill })
            expect(result.outcome).toBe('detached')
            expect(h.stops).toEqual([])
            expect(h.session(target.id)).toMatchObject({ active: false, thinking: false })
            h.engine.stop()
        }
    })

    it('detached: the runner says the process is still alive', async () => {
        const h = harness()
        const target = h.running('still-alive')
        h.setAbortAnswer(nobodyThere(target.id))
        h.setStopAnswer(async () => 'still_alive')
        expect((await h.engine.forceStopSession(target.id, { kill: true })).outcome).toBe('detached')
        expect(h.session(target.id)).toMatchObject({ active: false, thinking: false })
        h.engine.stop()
    })

    it('keeps the queue while the CLI\'s socket is still in the room after the stop, and lets go of it when the session is back', async () => {
        const h = harness()
        const target = h.running('lingering')
        h.joinRoom(target.id)
        h.queue(target.id, 'parked-1')
        h.setAbortAnswer(nobodyThere(target.id))
        // The socket outlives the process (a connection that went quiet): it never leaves the room here.
        await h.engine.forceStopSession(target.id, { kill: true })
        expect(h.session(target.id)).toMatchObject({ active: false, thinking: false })
        // …so what it may still report does not sweep the queue
        h.cliReportsEnd(target.id)
        expect(h.queued(target.id)).toEqual(['parked-1'])
        // A new run of the session: the old protection is not its
        h.engine.handleSessionAlive({ sid: target.id, time: Date.now(), thinking: false })
        h.engine.sweepImmediateQueuedOnSessionEnd(target.id, Date.now())
        expect(h.queued(target.id)).toEqual([])
        h.engine.stop()
    })

    it('detached: the session names a Runner that is not its namespace\'s. That Runner is not asked', async () => {
        const h = harness()
        // The metadata is the CLI's own to write: it may name a Runner of another tenant, or one nobody knows.
        h.engine.getOrCreateMachine('machine-elsewhere', { host: 'elsewhere', platform: 'darwin' } as never, null, 'other-tenant')
        // Were it asked, it would answer: nothing else is to keep these stops from ending in `killed`.
        h.setStopAnswer(async () => 'stopped')
        for (const [label, machineId] of [['another tenant\'s Runner', 'machine-elsewhere'], ['a Runner nobody knows', 'machine-nobody']] as const) {
            const target = h.running(label, { machineId })
            h.setAbortAnswer(nobodyThere(target.id))
            expect((await h.engine.forceStopSession(target.id, { kill: true })).outcome).toBe('detached')
        }
        expect(h.stops).toEqual([])
        // For contrast: a session started by this namespace's Runner is asked, and its process ended.
        const own = h.running('own-runner')
        h.setAbortAnswer(nobodyThere(own.id))
        expect((await h.engine.forceStopSession(own.id, { kill: true })).outcome).toBe('killed')
        expect(h.stops.map((call) => [call.machineId, call.target])).toEqual([['machine-1', own.id]])
        h.engine.stop()
    })

    it('a queue protection outlived by its time lets the sweep through again', async () => {
        const h = harness()
        const target = h.running('expiry')
        h.queue(target.id, 'parked-1')
        h.setAbortAnswer(nobodyThere(target.id))
        // Asked, and the runner never answered: the process may still go out on it
        h.setStopAnswer(async () => { throw new Error('operation has timed out') })
        await h.engine.forceStopSession(target.id, { kill: true })
        const now = Date.now()
        h.engine.sweepImmediateQueuedOnSessionEnd(target.id, now)
        expect(h.queued(target.id)).toEqual(['parked-1'])
        const protectedUntil = h.memory()
        protectedUntil.queueProtectedUntil.set(target.id, now - 1)
        h.engine.sweepImmediateQueuedOnSessionEnd(target.id, now)
        expect(h.queued(target.id)).toEqual([])
        expect(protectedUntil.queueProtectedUntil.has(target.id)).toBe(false)
        h.engine.stop()
    })

    it('a session resumed while its old process was being ended is left to the new run', async () => {
        const h = harness()
        const target = h.running('resumed-midway')
        h.joinRoom(target.id)
        h.setAbortAnswer(nobodyThere(target.id))
        const stopping = h.engine.forceStopSession(target.id, { kill: true })
        // The runner has confirmed the old process gone, and the stop is still waiting for the CLI's last writes…
        const internals = h.memory()
        await settle(5)
        // (nothing has confirmed anything yet if the ask has not reached the runner)
        expect(h.stops).toHaveLength(1)
        expect(internals.stopping.get(target.id)?.processEnded).toBe(true)
        // …when something else starts the session again.
        h.leaveRoom(target.id)
        h.engine.handleSessionAlive({ sid: target.id, time: Date.now(), thinking: false })
        expect((await stopping).outcome).toBe('killed')
        // The new run stays as it reported itself: it was not ended a second time.
        expect(h.session(target.id)).toMatchObject({ active: true, thinking: false })
        expect(h.events.filter((event) => event.type === 'session-ended')).toEqual([])
        h.engine.stop()
    })

    it('asks the runner once for a session however many times the stop is asked', async () => {
        const h = harness()
        const target = h.running('coalesced')
        h.setAbortAnswer(nobodyThere(target.id))
        let answer!: (status: StopStatus) => void
        h.setStopAnswer(() => new Promise<StopStatus>((resolve) => { answer = resolve }))
        const first = h.engine.forceStopSession(target.id, { kill: true })
        const second = h.engine.forceStopSession(target.id, { kill: true })
        await settle(5)
        expect(h.stops).toHaveLength(1)
        answer('stopped')
        expect((await first).outcome).toBe('killed')
        expect(await second).toEqual(await first)
        // A later request is a new one
        h.setStopAnswer(async () => 'already_gone')
        // …and finds the session stopped
        expect((await h.engine.forceStopSession(target.id, { kill: true })).outcome).toBe('already-idle')
        h.engine.stop()
    })

    it('refuses while an OpenCode rewind is unresolved', async () => {
        const h = harness()
        const target = h.running('rewind', { flavor: 'opencode' })
        const stored = h.store.sessions.getSession(target.id)!
        const operation = { operationId: 'stop-guard', nativeSessionId: 'native', workerId: 'worker',
            requestedLocalId: 'turn', nativeMessageId: 'native-turn', cutoffSeq: 1, sourceEpoch: 0,
            sourceMaxSeq: 1, reservationVersion: 1, sourceTranscriptHash: 'a'.repeat(64), phase: 'reserved' }
        h.store.sessions.updateSessionMetadata(target.id, { ...stored.metadata as object, opencodeRewind: operation },
            stored.metadataVersion, NAMESPACE)
        h.refresh(target.id)
        await expect(h.engine.forceStopSession(target.id, { kill: true })).rejects.toThrow(OPENCODE_REWIND_PENDING_MESSAGE)
        expect(h.aborts).toEqual([])
        expect(h.stops).toEqual([])
        h.engine.stop()
    })

    it('a stop kept for a session goes with the session when it is deleted', async () => {
        const h = harness()
        const target = h.running('deleted')
        h.setAbortAnswer(nobodyThere(target.id))
        h.setStopAnswer(runnerUnreachable)
        expect((await h.engine.forceStopSession(target.id, { kill: true })).outcome).toBe('detached')
        expect(h.memory().pendingAbortArmedAt.has(target.id)).toBe(true)
        await h.engine.deleteSession(target.id)
        expect(h.memory().pendingAbortArmedAt.has(target.id)).toBe(false)
        expect(h.memory().pendingAbortTimers.has(target.id)).toBe(false)
        h.engine.stop()
    })

    it('stop() lets go of every stop still kept', async () => {
        const h = harness()
        const target = h.running('stopped-engine')
        h.setAbortAnswer(nobodyThere(target.id))
        h.setStopAnswer(runnerUnreachable)
        await h.engine.forceStopSession(target.id, { kill: true })
        h.engine.stop()
        expect(h.memory().pendingAbortArmedAt.size).toBe(0)
        expect(h.memory().pendingAbortTimers.size).toBe(0)
    })
})
