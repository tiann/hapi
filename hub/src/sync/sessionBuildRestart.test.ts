import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test'
import { MACHINE_CAPABILITIES } from '@hapi/protocol'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { RpcTargetMissingError } from './rpcGateway'
import { SyncEngine } from './syncEngine'

const NS = 'default'
const OLD = 1_000
const NEW = 2_000

/**
 * The real engine, cache and store around a fake machine: `processes` is what
 * runs there, and time only moves when the restarter sleeps or a test says so.
 */
class World {
    engine!: SyncEngine
    /** Session id → the build its live process runs. */
    readonly processes = new Map<string, number | undefined>()
    readonly calls: string[] = []
    /** Prompts that reached a process, as `localId@build`. */
    readonly delivered: string[] = []
    /** How many times a stop is answered "still alive" first. */
    exitDelay = 0
    spawnError: string | null = null
    /** Build a spawned process reports, when not its runner's. */
    spawnBuild: number | null = null
    runnerConnected = true
    cursorChatOnDisk = true
    onStep: (() => void) | null = null
    private pid = 100

    constructor(readonly store: Store) { this.boot() }

    /** A hub process over the same database. */
    boot(): void {
        const io = {
            of: () => ({
                to: (room: string) => ({
                    emit: (_event: string, update: { body?: { t: string; message?: { localId?: string } } }) => {
                        const id = room.replace('session:', '')
                        if (update.body?.t !== 'new-message' || !this.processes.has(id)) return
                        const entry = `${update.body.message?.localId}@${this.processes.get(id)}`
                        // The CLI drops what it already has.
                        if (!this.delivered.includes(entry)) this.delivered.push(entry)
                    }
                }),
                adapter: { rooms: new Map() }
            })
        }
        this.engine = new SyncEngine(this.store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const internals = this.engine as unknown as {
            inactivityTimer: ReturnType<typeof setInterval>
            rpcGateway: Record<string, unknown>
            buildRestarts: { deps: { sleep: (ms: number) => Promise<void>; log?: unknown } }
        }
        clearInterval(internals.inactivityTimer)
        internals.buildRestarts.deps.log = undefined
        internals.buildRestarts.deps.sleep = async (ms) => {
            this.advance(ms)
            this.onStep?.()
            await new Promise((resolve) => setImmediate(resolve))
        }
        Object.assign(internals.rpcGateway, {
            spawnTarget: () => this.runnerConnected ? 'socket' : undefined,
            getCursorChatStoreStatus: async () => ({ onDisk: this.cursorChatOnDisk }),
            uploadFile: async (_id: string, filename: string) => ({ success: true, path: `/up/${filename}` }),
            initChunkedUpload: async () => ({ success: true, uploadId: 'upload-1' }),
            finalizeChunkedUpload: async () => ({ success: true, path: '/up/big' }),
            killSession: async (id: string) => {
                this.calls.push(`kill:${id}`)
                if (!this.processes.has(id)) throw new RpcTargetMissingError('KillSession', 'handler-not-registered')
                this.processes.delete(id)
                // What the CLI does on its way out.
                this.engine.sweepImmediateQueuedOnSessionEnd(id, Date.now())
                this.engine.handleSessionEnd({ sid: id, time: Date.now(), reason: 'terminated' })
                return {}
            },
            stopRunnerSession: async (_machine: string, id: string) => {
                if (this.exitDelay > 0) { this.exitDelay -= 1; return 'still_alive' }
                if (!this.runnerConnected) throw new RpcTargetMissingError('StopSession', 'socket-disconnected')
                return this.processes.has(id) ? 'stopped' : 'already_gone'
            },
            spawnSession: async (machineId: string, ...args: unknown[]) => {
                const id = args.find((arg) => typeof arg === 'string' && this.store.sessions.getSession(arg)) as string
                this.calls.push(`spawn:${id}:${machineId}`)
                if (!this.runnerConnected) return { type: 'error', message: 'RPC socket disconnected' }
                if (this.spawnError) return { type: 'error', message: this.spawnError }
                this.run(id, machineId, this.spawnBuild ?? this.build(machineId))
                return { type: 'success', sessionId: id }
            }
        })
    }

    private build(machineId: string): number {
        return this.engine.getMachine(machineId)!.metadata!.startedCliMtimeMs!
    }

    machine(id: string, build: number, extra: Record<string, unknown> = {}): void {
        this.engine.getOrCreateMachine(id, {
            host: 'shared-host', platform: 'linux', happyCliVersion: '1', capabilities: [MACHINE_CAPABILITIES.SessionBuildReport],
            startedCliMtimeMs: build, installedCliMtimeMs: build, ...extra
        }, { status: 'running' }, NS)
        this.engine.handleMachineAlive({ machineId: id, time: Date.now() })
    }

    session(id: string, machineId = 'm1', metadata: Record<string, unknown> = {}): void {
        this.engine.getOrCreateSession(id, {
            path: '/work', host: 'shared-host', flavor: 'claude', claudeSessionId: `native-${id}`, startedBy: 'runner', machineId, ...metadata
        }, null, NS, undefined, undefined, undefined, id)
        this.run(id, machineId, OLD)
    }

    /** A process comes up for the session and reports itself. */
    run(id: string, machineId: string, build: number | undefined): void {
        this.processes.set(id, build)
        const row = this.store.sessions.getSession(id)!
        this.store.sessions.updateSessionMetadata(id, {
            ...row.metadata as object, machineId, hostPid: this.pid++, lifecycleState: 'running', startedCliMtimeMs: build
        }, row.metadataVersion, NS, { touchUpdatedAt: false, allowUnarchive: true })
        this.engine.getSessions()
        ;(this.engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession(id)
        this.heartbeat(id)
    }

    heartbeat(id: string, thinking = false): void {
        this.engine.handleSessionAlive({ sid: id, time: Date.now(), thinking, permissionMode: 'acceptEdits' })
    }

    advance(ms: number): void {
        setSystemTime(new Date(Date.now() + ms))
        for (const id of this.processes.keys()) this.heartbeat(id, this.engine.getSession(id)?.thinking)
        for (const machine of this.engine.getMachines()) this.engine.handleMachineAlive({ machineId: machine.id, time: Date.now() })
    }

    /** Ticks until nothing is being restarted. */
    async settle(ticks = 4): Promise<void> {
        for (let i = 0; i < ticks; i += 1) {
            this.advance(5_000)
            const restarts = (this.engine as unknown as { buildRestarts: { tick(): void; running: Map<string, { done: Promise<unknown> }> } }).buildRestarts
            restarts.tick()
            while (restarts.running.size > 0) await Promise.all([...restarts.running.values()].map((entry) => entry.done))
        }
    }

    state(id: string) { return this.engine.getSession(id)?.buildUpdate ?? null }
    record(id: string) { return this.engine.getSession(id)?.metadata?.buildRestart }
}

describe('restarting sessions on their runner\'s build (tiann/hapi#2057)', () => {
    let store: Store
    let world: World

    beforeEach(() => {
        setSystemTime(new Date('2026-01-01T00:00:00Z'))
        store = new Store(':memory:')
        world = new World(store)
        world.machine('m1', NEW)
    })

    afterEach(() => {
        world.engine.stop()
        store.close()
        setSystemTime()
    })

    const pastBoot = () => world.advance(61_000)

    it('restarts an idle session under the same id and settings, and leaves a current one alone', async () => {
        world.session('a')
        world.session('b')
        world.run('b', 'm1', NEW)
        pastBoot()
        await world.settle()

        expect(world.calls).toEqual(['kill:a', 'spawn:a:m1'])
        expect(world.processes.get('a')).toBe(NEW)
        expect(world.engine.getSession('a')).toMatchObject({ active: true, permissionMode: 'acceptEdits' })
        expect(world.record('a')).toBeUndefined()
        expect(world.state('a')).toBeNull()
    })

    it('does nothing while the runner itself is out of date or says nothing about builds', async () => {
        world.machine('m1', NEW, { installedCliMtimeMs: 3_000 })
        world.machine('m2', NEW, { capabilities: [] })
        world.session('a')
        world.session('b', 'm2')
        pastBoot()
        await world.settle()
        expect(world.calls).toEqual([])
        expect(world.state('a')).toBeNull()
        expect(world.state('b')).toBeNull()
    })

    it.each([
        ['thinking', () => world.heartbeat('a', true)],
        ['background-tasks', () => world.engine.handleBackgroundTasks('a', [{ id: 't', type: 'local_bash', description: 'build' }])],
        ['waiting', () => world.session('a', 'm1', { waiting: { since: 1 } })],
        ['peer-reply', () => world.session('a', 'm1', { peerReplyWaits: 1 })],
        ['job', () => store.sessionJobs.upsert('a', 'import', { label: 'Import', status: 'running' } as never)],
        ['terminal', () => world.engine.setOpenTerminalCounter(() => 1)]
    ] as const)('waits while a session is in use: %s', async (reason, occupy) => {
        if (reason !== 'waiting' && reason !== 'peer-reply') world.session('a')
        occupy()
        pastBoot()
        await world.settle()
        expect(world.calls).toEqual([])
        expect(world.state('a')).toMatchObject({ state: 'pending', waitingFor: expect.arrayContaining([reason]) })
    })

    it('leaves a runner that just took over alone until the old one is gone', async () => {
        world.machine('m1', OLD)
        world.session('a')
        pastBoot()
        await world.settle()
        world.engine.getMachine('m1')!.metadata!.startedCliMtimeMs = NEW
        world.engine.getMachine('m1')!.metadata!.installedCliMtimeMs = NEW
        expect(world.engine.restartSessionOnRunnerBuild('a')).toBe('busy')
        await world.settle(1)
        expect(world.calls).toEqual([])
        expect(world.state('a')).toEqual({ state: 'pending', waitingFor: ['settling'] })
        await world.settle(3)
        expect(world.processes.get('a')).toBe(NEW)
    })

    it.each(['claude', 'codex'])('leaves an older %s process, which cannot say what it would lose, to the operator', async (flavor) => {
        world.session('a', 'm1', { flavor, codexSessionId: 'native' })
        world.run('a', 'm1', undefined)
        pastBoot()
        await world.settle()
        expect(world.calls).toEqual([])
        expect(world.state('a')?.waitingFor).toEqual(['older-version'])
        expect(world.engine.restartSessionOnRunnerBuild('a')).toBe('started')
        await world.settle()
        expect(world.calls).toContain('spawn:a:m1')
    })

    it('retries an unconfirmed stop instead of leaving the session down', async () => {
        world.session('a')
        world.exitDelay = 3
        pastBoot()
        await world.settle()
        expect(world.calls.filter((call) => call.startsWith('spawn'))).toEqual(['spawn:a:m1'])
        expect(world.processes.get('a')).toBe(NEW)
    })

    it('stops at a session that does not come back, until the operator retries it', async () => {
        world.session('a')
        world.session('b')
        world.spawnError = 'spawn failed'
        pastBoot()
        await world.settle()

        expect(world.calls.filter((call) => call.startsWith('spawn'))).toHaveLength(1)
        const down = world.processes.has('a') ? 'b' : 'a'
        const other = down === 'a' ? 'b' : 'a'
        expect(world.state(down)).toEqual({ state: 'failed', waitingFor: [], error: 'spawn failed' })
        expect(world.state(other)).toEqual({ state: 'pending', waitingFor: ['other-failed'] })
        world.machine('gone', NEW)
        world.engine.getMachine('gone')!.active = false
        world.session('c', 'gone')
        expect(world.engine.restartSessionOnRunnerBuild('c')).toBe('machine-offline')
        world.processes.delete('c')

        world.spawnError = null
        expect(world.engine.restartSessionOnRunnerBuild(down)).toBe('started')
        await world.settle()
        expect([...world.processes.values()]).toEqual([NEW, NEW])
    })

    it('holds prompts sent during the restart and hands them over once, to the new process', async () => {
        world.session('a')
        pastBoot()
        world.exitDelay = 2
        let sent = false
        let steer: unknown
        world.onStep = () => {
            // The old process is stopped but not yet confirmed gone.
            if (sent || world.processes.has('a')) return
            sent = true
            void world.engine.sendMessage('a', { text: 'hello', localId: 'l1' }).then(async () => {
                steer = await world.engine.steerQueuedMessage('a', store.messages.getUninvokedLocalMessages('a')[0]!.id)
            })
        }
        await world.settle()
        world.heartbeat('a')
        expect(sent).toBe(true)
        expect(steer).toMatchObject({ status: 'failed', error: 'Session is restarting; the message is delivered when it is back' })
        expect(world.delivered).toEqual(['l1@2000'])
        expect(store.messages.lookupQueuedMessage('a', 'l1').status).toBe('queued')
    })

    it('lets the old process go on when a turn starts just after the hold', async () => {
        world.session('a')
        pastBoot()
        let once = true
        world.onStep = () => {
            if (once) world.heartbeat('a', true)
            once = false
        }
        await world.settle(1)
        expect(world.calls).toEqual([])
        expect(world.record('a')).toBeUndefined()
        expect(world.state('a')).toMatchObject({ state: 'pending', waitingFor: ['thinking'] })
    })

    it('brings a stopped session back after the hub restarts halfway', async () => {
        world.session('a')
        pastBoot()
        world.exitDelay = 1_000
        const restarts = (world.engine as unknown as { buildRestarts: { tick(): void } }).buildRestarts
        world.onStep = () => { if (!world.processes.has('a')) world.engine.stop() }
        world.advance(5_000)
        restarts.tick()
        for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve))
        expect(world.processes.has('a')).toBe(false)

        world.onStep = null
        world.exitDelay = 0
        world.boot()
        expect(world.record('a')?.state).toBe('stopping')
        world.machine('m1', NEW)
        pastBoot()
        await world.settle()
        expect(world.processes.get('a')).toBe(NEW)
        expect(world.record('a')).toBeUndefined()

        // The hub went down after the return and before it removed the record.
        const row = store.sessions.getSession('a')!
        store.sessions.updateSessionMetadata('a', { ...row.metadata as object, buildRestart: { state: 'starting', startedAt: 1 } }, row.metadataVersion, NS)
        world.engine.stop()
        world.boot()
        world.machine('m1', NEW)
        world.calls.length = 0
        pastBoot()
        await world.settle()
        expect(world.calls).toEqual([])
        expect(world.record('a')).toBeUndefined()
    })

    it('leaves a session alone whose connection drops during the last idle check', async () => {
        world.session('a')
        pastBoot()
        world.onStep = () => { world.engine.getSession('a')!.active = false }
        world.advance(5_000)
        const heartbeat = world.heartbeat
        world.heartbeat = () => {}
        await world.settle(1)
        world.heartbeat = heartbeat
        expect(world.calls).toEqual([])
        expect(world.record('a')).toBeUndefined()

        world.onStep = null
        await world.settle()
        expect(world.processes.get('a')).toBe(NEW)
    })

    it('does not let an ordinary resume take over a restart the last hub left behind', async () => {
        world.session('a')
        world.processes.delete('a')
        const row = store.sessions.getSession('a')!
        store.sessions.updateSessionMetadata('a', { ...row.metadata as object, buildRestart: { state: 'starting', startedAt: 1 } }, row.metadataVersion, NS)
        world.engine.stop()
        world.boot()
        world.machine('m1', NEW)
        world.engine.getSession('a')!.active = false
        expect(await world.engine.resumeSession('a', NS)).toMatchObject({ type: 'error', code: 'no_machine_online' })
        expect(await world.engine.reopenSession('a', NS)).toMatchObject({ type: 'error', code: 'no_machine_online' })
        expect(world.calls).toEqual([])
        pastBoot()
        await world.settle()
        expect(world.processes.get('a')).toBe(NEW)
    })

    it('goes on when a runner that disconnected after the stop is back', async () => {
        world.session('a')
        pastBoot()
        world.onStep = () => { if (world.exitDelay > 0 && !world.processes.has('a')) world.exitDelay = 0 }
        const stop = (world.engine as unknown as { rpcGateway: { spawnSession: (...args: unknown[]) => Promise<unknown> } }).rpcGateway
        const spawn = stop.spawnSession
        stop.spawnSession = async (...args) => {
            world.runnerConnected = false
            stop.spawnSession = spawn
            return spawn(...args)
        }
        await world.settle(1)
        expect(world.state('a')).toMatchObject({ state: 'restarting' })
        expect(world.record('a')?.state).toBe('starting')
        world.runnerConnected = true
        await world.settle()
        expect(world.processes.get('a')).toBe(NEW)
        expect(world.record('a')).toBeUndefined()
    })

    it('does not count a return on a third build as done', async () => {
        world.session('a')
        pastBoot()
        world.spawnBuild = 3_000
        await world.settle(1)
        expect(world.engine.getSession('a')?.active).toBe(true)
        expect(world.record('a')).toBeUndefined()
        expect(world.state('a')).toMatchObject({ state: 'pending' })
        world.spawnBuild = null
        await world.settle()
        expect(world.processes.get('a')).toBe(NEW)
    })

    it('hands a prompt that arrives during the last idle check to the old process', async () => {
        world.session('a')
        pastBoot()
        let sent = false
        world.onStep = () => {
            if (sent) return
            sent = true
            setImmediate(() => void world.engine.sendMessage('a', { text: 'hello', localId: 'l1' }))
        }
        await world.settle(1)
        world.heartbeat('a')
        expect(world.calls).toEqual([])
        expect(world.delivered).toEqual(['l1@1000'])
    })

    it('does not stop a session while its runner is not connected', async () => {
        world.session('a')
        pastBoot()
        world.runnerConnected = false
        await world.settle()
        expect(world.calls).toEqual([])
        expect(world.engine.restartSessionOnRunnerBuild('a')).toBe('machine-offline')

        // Lost during the last idle check.
        world.runnerConnected = true
        world.onStep = () => { world.runnerConnected = false }
        await world.settle(1)
        expect(world.calls).toEqual([])
        expect(world.record('a')).toBeUndefined()
        world.onStep = null
        world.runnerConnected = true
        await world.settle()
        expect(world.processes.get('a')).toBe(NEW)
    })

    it('finishes a stop the last hub had asked for even when a prompt arrives meanwhile', async () => {
        world.session('a')
        const row = store.sessions.getSession('a')!
        store.sessions.updateSessionMetadata('a', { ...row.metadata as object, buildRestart: { state: 'stopping', startedAt: 1, stopRequested: true, fromCliMtimeMs: OLD } }, row.metadataVersion, NS)
        world.engine.stop()
        world.boot()
        world.machine('m1', NEW)
        world.heartbeat('a')
        await world.engine.sendMessage('a', { text: 'hello', localId: 'l1' })
        pastBoot()
        await world.settle()
        world.heartbeat('a')
        expect(world.processes.get('a')).toBe(NEW)
        expect(world.record('a')).toBeUndefined()
        expect(world.delivered).toEqual(['l1@2000'])
    })

    it('starts a session that never ran again when its first prompt arrives during the restart', async () => {
        world.session('a', 'm1', { claudeSessionId: undefined })
        pastBoot()
        world.spawnError = 'spawn failed'
        world.exitDelay = 2
        let sent = false
        world.onStep = () => {
            if (sent || world.processes.has('a')) return
            sent = true
            void world.engine.sendMessage('a', { text: 'first', localId: 'l1' })
        }
        await world.settle()
        world.heartbeat('a')
        expect(sent).toBe(true)
        // The operator can still retry once the spawn problem is solved.
        expect(world.state('a')).toMatchObject({ state: 'failed', error: 'spawn failed' })
        world.spawnError = null
        expect(world.engine.restartSessionOnRunnerBuild('a')).toBe('started')
        await world.settle()
        world.heartbeat('a')
        expect(world.processes.get('a')).toBe(NEW)
        expect(world.delivered).toEqual(['l1@2000'])
    })

    it('does not let a terminal take the session over while it is being restarted', async () => {
        world.session('a')
        pastBoot()
        world.exitDelay = 2
        const answers: Array<Promise<unknown>> = []
        world.onStep = () => {
            if (!world.processes.has('a')) answers.push(world.engine.prepareLocalResume('a', NS))
            else answers.push(world.engine.handoffSessionToLocal('a', NS))
        }
        await world.settle()
        const codes = (await Promise.all(answers) as Array<{ type: string; code?: string }>).map((answer) => answer.code)
        expect(new Set(codes)).toEqual(new Set(['handoff_failed', 'session_restarting']))
        expect(world.processes.get('a')).toBe(NEW)
    })

    it('ignores a session that names a runner of another namespace', async () => {
        world.session('a')
        world.engine.getOrCreateSession('foreign', {
            path: '/work', host: 'h', flavor: 'claude', claudeSessionId: 'n', startedBy: 'runner', machineId: 'm1', buildRestart: { state: 'failed', startedAt: 1 }
        }, null, 'other', undefined, undefined, undefined, 'foreign')
        pastBoot()
        await world.settle()
        expect(world.processes.get('a')).toBe(NEW)
        expect(world.engine.restartSessionOnRunnerBuild('foreign')).toBe('unsupported')
    })

    it('waits for an upload to finish, however slow it is', async () => {
        world.session('a')
        pastBoot()
        await world.engine.uploadFile('a', 'small', '', 'text/plain')
        await world.engine.initChunkedUpload('a', { filename: 'big', size: 2, mimeType: 'text/plain' })
        world.advance(10 * 60_000)
        await world.settle()
        expect(world.calls).toEqual([])
        expect(world.state('a')?.waitingFor).toEqual(['upload'])
        await world.engine.finalizeChunkedUpload('a', 'upload-1')
        await world.settle()
        expect(world.processes.get('a')).toBe(NEW)
    })

    it('keeps a prompt when the old process ends only after the stop timed out', async () => {
        world.session('a')
        pastBoot()
        world.exitDelay = 1_000
        let sent = false
        world.onStep = () => {
            if (sent || world.processes.has('a')) return
            sent = true
            setImmediate(() => void world.engine.sendMessage('a', { text: 'hello', localId: 'l1' }))
        }
        await world.settle()
        expect(world.state('a')?.state).toBe('failed')
        // The runner goes back to the old build while the old process still looks alive.
        world.engine.getSession('a')!.active = true
        world.engine.getMachine('m1')!.metadata!.startedCliMtimeMs = OLD
        world.engine.getMachine('m1')!.metadata!.installedCliMtimeMs = OLD
        world.onStep = null
        await world.settle(1)
        expect(world.record('a')?.state).toBe('failed')
        world.engine.getMachine('m1')!.metadata!.startedCliMtimeMs = NEW
        world.engine.getMachine('m1')!.metadata!.installedCliMtimeMs = NEW
        world.engine.sweepImmediateQueuedOnSessionEnd('a', Date.now())
        world.engine.handleSessionEnd({ sid: 'a', time: Date.now() })
        expect(store.messages.lookupQueuedMessage('a', 'l1').status).toBe('queued')
        // Nobody knows yet that the old process is gone, so only the restart may start another one.
        expect((await world.engine.resumeSession('a', NS)).type).toBe('error')
        expect((await world.engine.prepareLocalResume('a', NS)).type).toBe('error')

        world.exitDelay = 0
        await world.settle()
        expect(world.engine.restartSessionOnRunnerBuild('a')).toBe('started')
        await world.settle()
        world.heartbeat('a')
        expect(world.delivered).toEqual(['l1@2000'])
    })

    it('can be retried by hand when the runner went back to the build of the process that did not stop', async () => {
        world.session('a')
        pastBoot()
        world.exitDelay = 1_000
        await world.settle()
        expect(world.state('a')?.state).toBe('failed')
        world.run('a', 'm1', OLD)
        world.engine.getMachine('m1')!.metadata!.startedCliMtimeMs = OLD
        world.engine.getMachine('m1')!.metadata!.installedCliMtimeMs = OLD
        const store = world.engine as unknown as { writeHubMetadata: (id: string, fields: unknown) => void }
        store.writeHubMetadata('a', { buildRestart: { ...world.record('a'), fromPid: world.engine.getSession('a')?.metadata?.hostPid } })
        world.exitDelay = 0
        world.advance(20_000)
        expect(world.engine.restartSessionOnRunnerBuild('a')).toBe('busy')
        await world.settle()
        expect(world.record('a')?.state).toBe('failed')
        expect(world.engine.restartSessionOnRunnerBuild('a')).toBe('started')
        await world.settle()
        expect(world.record('a')).toBeUndefined()
        expect(world.calls.filter((call) => call.startsWith('spawn'))).toHaveLength(1)
    })

    it('leaves the session up when its runner is replaced during the last idle check', async () => {
        world.session('a')
        pastBoot()
        world.onStep = () => { world.engine.getMachine('m1')!.metadata!.installedCliMtimeMs = 3_000 }
        await world.settle(1)
        expect(world.calls).toEqual([])
        expect(world.record('a')).toBeUndefined()
        expect(world.processes.get('a')).toBe(OLD)
    })

    it('uses the session\'s own runner when two share a host', async () => {
        world.machine('m2', OLD)
        world.session('a', 'm1')
        world.session('b', 'm2')
        pastBoot()
        await world.settle()
        expect(world.calls).toEqual(['kill:a', 'spawn:a:m1'])
        expect(world.processes.get('b')).toBe(OLD)
    })

    it('never starts a session the operator archived, before or during a restart', async () => {
        world.session('before')
        await world.engine.archiveSession('before')
        world.session('during')
        pastBoot()
        world.exitDelay = 5
        let archived: Promise<void> | null = null
        world.onStep = () => {
            if (world.processes.has('during') || archived) return
            world.exitDelay = 0
            archived = world.engine.archiveSession('during')
        }
        await world.settle()
        await archived
        await world.settle()
        expect(archived).not.toBeNull()
        expect(world.calls.some((call) => call.startsWith('spawn'))).toBe(false)
        expect(world.processes.size).toBe(0)
        expect(world.record('during')).toBeUndefined()
        expect(world.engine.getSession('during')?.metadata?.lifecycleState).toBe('archived')
    })

    it('allows no second process and no deletion while an archive cannot confirm that the old one is gone', async () => {
        world.session('a')
        pastBoot()
        world.exitDelay = 1_000
        await world.settle()
        expect(world.state('a')?.state).toBe('failed')
        await expect(world.engine.archiveSession('a')).rejects.toThrow()
        expect((await world.engine.prepareLocalResume('a', NS)).type).toBe('error')
        await expect(world.engine.deleteSession('a')).rejects.toThrow()
        expect(world.engine.getSession('a')).toBeDefined()

        world.exitDelay = 0
        await world.engine.archiveSession('a')
        expect(world.record('a')).toBeUndefined()
        await world.settle()
        expect(world.processes.size).toBe(0)
        await world.engine.deleteSession('a')
        expect(world.engine.getSession('a')).toBeUndefined()
    })

    it('does not bring back a session that ends while its chat data is looked for', async () => {
        world.session('a', 'm1', { flavor: 'cursor', claudeSessionId: undefined, cursorSessionId: 'chat' })
        pastBoot()
        ;(world.engine as unknown as { rpcGateway: Record<string, unknown> }).rpcGateway.getCursorChatStoreStatus = async () => {
            world.processes.delete('a')
            world.engine.handleSessionEnd({ sid: 'a', time: Date.now(), reason: 'completed' })
            return { onDisk: true }
        }
        await world.settle()
        expect(world.calls).toEqual([])
        expect(world.record('a')).toBeUndefined()
    })

    it('counts a Cursor session as back only once its conversation is loaded, and keeps a held prompt otherwise', async () => {
        world.session('a', 'm1', { flavor: 'cursor', claudeSessionId: undefined, cursorSessionId: 'chat', cursorSessionProtocol: 'acp' })
        pastBoot()
        const engine = world.engine as unknown as { waitForSessionReady: () => Promise<string> }
        engine.waitForSessionReady = async () => {
            await world.engine.sendMessage('a', { text: 'held', localId: 'l1' })
            world.processes.delete('a')
            world.engine.sweepImmediateQueuedOnSessionEnd('a', Date.now())
            world.engine.handleSessionEnd({ sid: 'a', time: Date.now(), reason: 'error' })
            return 'ended'
        }
        await world.settle()
        expect(world.state('a')?.state).toBe('failed')
        expect(store.messages.lookupQueuedMessage('a', 'l1').status).toBe('queued')

        // An archive drops it like any other prompt of an ended session.
        await world.engine.archiveSession('a')
        expect(store.messages.lookupQueuedMessage('a', 'l1').status).not.toBe('queued')
    })

    it.each(['acp', 'migrated'])('keeps the failure while a Cursor session is up but still loading its conversation (%s)', async (kind) => {
        const acp = { cursorSessionProtocol: 'acp' }
        world.session('a', 'm1', { flavor: 'cursor', claudeSessionId: undefined, cursorSessionId: 'chat', ...(kind === 'acp' ? acp : {}) })
        pastBoot()
        const internals = world.engine as unknown as {
            maybeAutoMigrateLegacyCursorSession: () => Promise<unknown>
            writeHubMetadata: (id: string, fields: unknown) => void
        }
        internals.maybeAutoMigrateLegacyCursorSession = async () => {
            internals.writeHubMetadata('a', acp)
            return world.engine.getSession('a')
        }
        ;(world.engine as unknown as { waitForSessionReady: () => Promise<string> }).waitForSessionReady = async () => 'timeout'
        await world.settle()
        expect(world.processes.get('a')).toBe(NEW)
        expect(world.state('a')?.state).toBe('failed')
        world.engine.handleSessionReady({ sid: 'a', time: Date.now() })
        await world.settle(1)
        expect(world.record('a')).toBeUndefined()
    })

    it('leaves prompts of a shared Codex session queued when it is archived during a restart', async () => {
        world.session('a', 'm1', { capabilities: { concurrentClients: true } })
        pastBoot()
        world.exitDelay = 1_000
        await world.settle()
        await world.engine.sendMessage('a', { text: 'held', localId: 'l1' })
        world.exitDelay = 0
        await world.engine.archiveSession('a')
        expect(store.messages.lookupQueuedMessage('a', 'l1').status).toBe('queued')
    })

    it('lets an archive win while chat data is looked for', async () => {
        world.session('a', 'm1', { flavor: 'cursor', claudeSessionId: undefined, cursorSessionId: 'chat' })
        pastBoot()
        let archived: Promise<void> | null = null
        ;(world.engine as unknown as { rpcGateway: Record<string, unknown> }).rpcGateway.getCursorChatStoreStatus = async () => {
            await Promise.resolve()
            archived ??= world.engine.archiveSession('a')
            return { onDisk: true }
        }
        await world.settle()
        await archived
        expect(archived).not.toBeNull()
        expect(world.processes.size).toBe(0)
        expect(world.engine.getSession('a')?.metadata?.lifecycleState).toBe('archived')
    })

    it.each(['pi', 'codex'])('starts a session again whose %s resume the last hub left unconfirmed', async (agent) => {
        world.session('a')
        world.run('a', 'm1', NEW)
        const internals = world.engine as unknown as {
            piResumeQuarantinedIds: Set<string>
            writeHubMetadata: (id: string, fields: unknown) => void
        }
        const pending = { machineId: 'm1', nativeSessionId: 'n' }
        internals.writeHubMetadata('a', {
            buildRestart: { state: 'starting', startedAt: 1, fromCliMtimeMs: OLD },
            ...(agent === 'codex' ? { codexResumePending: pending } : {})
        })
        if (agent === 'pi') internals.piResumeQuarantinedIds.add('a')
        pastBoot()
        const settled = world.settle()
        await new Promise((resolve) => setImmediate(resolve))
        internals.piResumeQuarantinedIds.delete('a')
        await settled
        expect(world.calls).toEqual(['kill:a', 'spawn:a:m1'])
        expect(world.record('a')).toBeUndefined()
    })

    it('keeps the failure on record while a failed start has left an unconfirmed process', async () => {
        world.session('a')
        pastBoot()
        world.spawnError = 'No answer in time'
        await world.settle()
        expect(world.state('a')?.state).toBe('failed')
        const quarantined = (world.engine as unknown as { piResumeQuarantinedIds: Set<string> }).piResumeQuarantinedIds
        quarantined.add('a')
        world.run('a', 'm1', NEW)
        await world.settle(1)
        expect(world.state('a')?.state).toBe('failed')
        quarantined.delete('a')
        await world.settle(1)
        expect(world.record('a')).toBeUndefined()
    })

    it('leaves a Cursor session running whose chat data is gone', async () => {
        world.session('a', 'm1', { flavor: 'cursor', claudeSessionId: undefined, cursorSessionId: 'chat' })
        world.cursorChatOnDisk = false
        pastBoot()
        await world.settle()
        expect(world.calls).toEqual([])
        expect(world.record('a')).toBeUndefined()
        expect(world.state('a')?.waitingFor).toEqual(['not-resumable'])
        expect(world.engine.restartSessionOnRunnerBuild('a')).toBe('unsupported')
        // Looked for again after a while.
        world.cursorChatOnDisk = true
        world.advance(5 * 60_000)
        await world.settle()
        expect(world.processes.get('a')).toBe(NEW)
    })

    it.each(['starting', 'failed'])('stops a replacement whose start was never confirmed before it deletes the session (%s)', async (state) => {
        world.session('a')
        pastBoot()
        const gateway = (world.engine as unknown as { rpcGateway: Record<string, unknown> }).rpcGateway
        let started = false
        gateway.spawnSession = async () => {
            // The child is there, but neither the answer nor a heartbeat arrives.
            started = true
            if (state === 'starting') world.runnerConnected = false
            return { type: 'error', message: 'No answer in time' }
        }
        gateway.stopRunnerSession = async () => {
            if (!world.runnerConnected) throw new RpcTargetMissingError('StopSession', 'socket-disconnected')
            const status = started ? 'stopped' : 'already_gone'
            started = false
            return status
        }
        await world.settle(1)
        expect(world.record('a')?.state).toBe(state)
        world.runnerConnected = false
        await expect(world.engine.deleteSession('a')).rejects.toThrow()
        expect(world.engine.getSession('a')).toBeDefined()
        world.runnerConnected = true
        await world.engine.deleteSession('a')
        expect(started).toBe(false)
        expect(world.engine.getSession('a')).toBeUndefined()
    })

    it('keeps a reply another session waits for', async () => {
        world.session('parent')
        world.run('parent', 'm1', NEW)
        world.session('a')
        await world.engine.sendMessage('a', { text: 'later', localId: 'task', scheduledAt: Date.now() + 3_600_000 })
        const receipt = world.engine.sessionReceipts.register('a', { parentSessionId: 'parent', taskLocalId: 'task', kind: 'turn_end' } as never)
        pastBoot()
        await world.settle()
        expect(world.processes.get('a')).toBe(NEW)
        expect(store.sessionReceipts.get((receipt as { id: string }).id)?.state).toBe('pending')
    })

    it('stops running work only when the operator asks', async () => {
        world.session('a')
        world.heartbeat('a', true)
        pastBoot()
        await world.settle()
        expect(world.calls).toEqual([])
        expect(world.engine.restartSessionOnRunnerBuild('a')).toBe('started')
        await world.settle()
        expect(world.processes.get('a')).toBe(NEW)
        expect(world.engine.restartSessionOnRunnerBuild('a')).toBe('not-outdated')
    })
})
