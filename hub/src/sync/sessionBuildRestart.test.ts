import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test'
import { MACHINE_CAPABILITIES } from '@hapi/protocol'
import { RpcRegistry } from '../socket/rpcRegistry'
import { Store } from '../store'
import { SyncEngine } from './syncEngine'

const OLD = 1_000
const NEW = 2_000

/** The real engine, cache and store around a fake machine; `processes` is what runs there. */
class World {
    readonly store = new Store(':memory:')
    readonly engine: SyncEngine
    /** Session id → the build its live process runs. */
    readonly processes = new Map<string, number>()
    readonly calls: string[] = []
    spawnError: string | null = null
    spawnBuild = NEW
    /** How many times a stop is answered "still alive" first. */
    exitDelay = 0
    private readonly tick: () => void

    constructor() {
        const io = { of: () => ({ to: () => ({ emit: () => {} }), adapter: { rooms: new Map() } }) }
        this.engine = new SyncEngine(this.store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const internals = this.engine as unknown as {
            inactivityTimer: ReturnType<typeof setInterval>
            expireInactive: () => void
            stopRetryMs: number
            rpcGateway: Record<string, unknown>
        }
        clearInterval(internals.inactivityTimer)
        internals.stopRetryMs = 0
        this.tick = () => internals.expireInactive()
        Object.assign(internals.rpcGateway, {
            killSession: async (id: string) => {
                this.calls.push(`stop:${id}`)
                return {}
            },
            stopRunnerSession: async (_machine: string, id: string) => {
                if (this.exitDelay-- > 0) return 'still_alive'
                this.processes.delete(id)
                return 'stopped'
            },
            spawnSession: async (machineId: string, ...args: unknown[]) => {
                const id = args.find((arg) => typeof arg === 'string' && this.store.sessions.getSession(arg)) as string
                this.calls.push(`start:${id}`)
                if (this.spawnError) return { type: 'error', message: this.spawnError }
                this.run(id, machineId, this.spawnBuild)
                return { type: 'success', sessionId: id }
            }
        })
    }

    machine(id: string, build: number, extra: Record<string, unknown> = {}): void {
        this.engine.getOrCreateMachine(id, {
            host: 'host', platform: 'linux', happyCliVersion: '1', capabilities: [MACHINE_CAPABILITIES.SessionBuildReport],
            startedCliMtimeMs: build, installedCliMtimeMs: build, ...extra
        }, { status: 'running' }, 'default')
        this.engine.handleMachineAlive({ machineId: id, time: Date.now() })
    }

    session(id: string, metadata: Record<string, unknown> = {}, build: number | null = OLD): void {
        this.engine.getOrCreateSession(id, {
            path: '/work', host: 'host', flavor: 'claude', claudeSessionId: `native-${id}`, startedBy: 'runner', machineId: 'm1', ...metadata
        }, null, 'default', undefined, undefined, undefined, id)
        this.run(id, 'm1', build)
    }

    private run(id: string, machineId: string, build: number | null): void {
        this.processes.set(id, build ?? 0)
        const row = this.store.sessions.getSession(id)!
        this.store.sessions.updateSessionMetadata(id, {
            ...row.metadata as object, machineId, hostPid: 100 + this.calls.length * 100 + this.processes.size, lifecycleState: 'running', startedCliMtimeMs: build ?? undefined
        }, row.metadataVersion, 'default', { touchUpdatedAt: false, allowUnarchive: true })
        ;(this.engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession(id)
        this.heartbeat(id)
    }

    heartbeat(id: string, thinking = false): void {
        this.engine.handleSessionAlive({ sid: id, time: Date.now(), thinking })
    }

    /** Lets time pass in the hub's five-second ticks. */
    async pass(seconds: number): Promise<void> {
        for (let i = 0; i < seconds / 5; i += 1) {
            setSystemTime(new Date(Date.now() + 5_000))
            for (const id of this.processes.keys()) this.heartbeat(id, this.engine.getSession(id)?.thinking)
            for (const machine of this.engine.getMachines()) this.engine.handleMachineAlive({ machineId: machine.id, time: Date.now() })
            this.tick()
            for (let j = 0; j < 20; j += 1) await new Promise((resolve) => setImmediate(resolve))
        }
    }
}

describe("restarting sessions on their runner's build (tiann/hapi#2057)", () => {
    let world: World

    beforeEach(() => {
        setSystemTime(new Date('2026-12-24T00:00:00Z'))
        world = new World()
        world.machine('m1', NEW)
    })
    afterEach(() => {
        world.engine.stop()
        setSystemTime()
        delete process.env.HAPI_AUTO_RESTART_SESSIONS
    })

    it('restarts an idle session once, under the same id, after a quiet minute', async () => {
        world.session('a')
        await world.pass(55)
        expect(world.calls).toEqual([])
        await world.pass(200)
        expect(world.calls).toEqual(['stop:a', 'start:a'])
        expect(world.processes.get('a')).toBe(NEW)
        expect(world.engine.getSession('a')).toMatchObject({ active: true, metadata: { lifecycleState: 'running', claudeSessionId: 'native-a' } })
    })

    it('leaves alone what is not an outdated session of a current runner', async () => {
        world.session('current', {}, NEW)
        world.session('too-old', {}, null)
        world.session('terminal', { startedBy: 'terminal' })
        world.machine('m2', NEW, { installedCliMtimeMs: NEW + 1 })
        world.session('runner-outdated-too', { machineId: 'm2' })
        world.store.sessions.updateSessionMetadata('runner-outdated-too', {
            ...world.store.sessions.getSession('runner-outdated-too')!.metadata as object, machineId: 'm2'
        }, world.store.sessions.getSession('runner-outdated-too')!.metadataVersion, 'default')
        ;(world.engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession('runner-outdated-too')
        await world.pass(200)
        expect(world.calls).toEqual([])
    })

    it('restarts on request at once, but asks before it interrupts something', async () => {
        const restart = (id: string, force = false) => world.engine.restartSession(world.engine.getSession(id)!, force)
        world.session('idle')
        expect(await restart('idle')).toMatchObject({ type: 'success', sessionId: 'idle' })
        expect(world.processes.get('idle')).toBe(NEW)

        world.session('thinking')
        world.heartbeat('thinking', true)
        world.calls.length = 0
        expect(await restart('thinking')).toEqual({ type: 'busy' })
        expect(world.calls).toEqual([])
        // A second tap joins the restart that is under way.
        const results = await Promise.all([restart('thinking', true), restart('thinking', true)])
        expect(results[0]).toMatchObject({ type: 'success' })
        expect(world.calls).toEqual(['stop:thinking', 'start:thinking'])

        world.session('terminal', { startedBy: 'terminal' })
        expect(await restart('terminal', true)).toMatchObject({ type: 'error', code: 'resume_unavailable' })
    })

    it('waits while the session is in use, and starts counting again afterwards', async () => {
        const terminals = new Map([['terminal', 1]])
        world.engine.setOpenTerminalCounter((id) => terminals.get(id) ?? 0)
        world.session('thinking')
        world.session('terminal')
        world.session('peer', { peerReplyWaits: 1 })
        world.session('waiting', { waiting: { since: Date.now(), reason: 'ci' } })
        world.heartbeat('thinking', true)
        await world.pass(200)
        expect(world.calls).toEqual([])

        terminals.clear()
        await world.pass(55)
        expect(world.calls).toEqual([])
        await world.pass(15)
        expect(world.calls).toEqual(['stop:terminal', 'start:terminal'])
    })

    it('leaves a session that fails to start archived, and touches no other one on that build', async () => {
        world.session('a')
        world.session('b')
        world.spawnError = 'no such binary'
        await world.pass(200)
        expect(world.calls).toEqual(['stop:a', 'start:a'])
        expect(world.engine.getSession('a')).toMatchObject({ active: false, metadata: { lifecycleState: 'archived' } })
        expect(world.processes.get('b')).toBe(OLD)

        world.spawnError = null
        world.spawnBuild = NEW + 1
        world.machine('m1', NEW + 1)
        ;(world.engine.getMachine('m1')!.metadata as Record<string, unknown>).startedCliMtimeMs = NEW + 1
        ;(world.engine.getMachine('m1')!.metadata as Record<string, unknown>).installedCliMtimeMs = NEW + 1
        await world.pass(100)
        expect(world.calls.slice(2)).toEqual(['stop:b', 'start:b'])
    })

    it('starts nothing until the old process is confirmed gone', async () => {
        world.session('a')
        world.exitDelay = 2
        await world.pass(200)
        expect(world.calls).toEqual(['stop:a', 'stop:a', 'stop:a', 'start:a'])

        world.session('b')
        world.exitDelay = Infinity
        await world.pass(300)
        expect(world.calls).not.toContain('start:b')
        expect(world.processes.get('b')).toBe(OLD)
    })

    it('makes a message sent while the old process is exiting wait for the restart', async () => {
        world.session('a')
        world.exitDelay = 1
        ;(world.engine as unknown as { stopRetryMs: number }).stopRetryMs = 50
        await world.pass(65)
        expect(world.calls).toEqual(['stop:a'])
        // The old process has left the hub, but its exit is not confirmed yet.
        world.processes.delete('a')
        world.engine.handleSessionEnd({ sid: 'a', time: Date.now() })
        const resumed = world.engine.resumeSession('a', 'default')
        await new Promise((resolve) => setTimeout(resolve, 100))
        expect(await resumed).toMatchObject({ type: 'success' })
        await world.pass(100)
        expect(world.calls).toEqual(['stop:a', 'stop:a', 'start:a'])
        expect(world.processes.get('a')).toBe(NEW)
    })

    it('waits the full minute again after another upgrade', async () => {
        world.session('a')
        await world.pass(50)
        world.machine('m1', NEW + 1)
        expect(world.engine.getMachine('m1')?.metadata?.startedCliMtimeMs).toBe(NEW + 1)
        await world.pass(55)
        expect(world.calls).toEqual([])
        await world.pass(10)
        expect(world.calls).toEqual(['stop:a', 'start:a'])
    })

    it('does not loop when a session comes back on another build', async () => {
        world.session('a')
        world.spawnBuild = NEW + 1
        await world.pass(300)
        expect(world.calls).toEqual(['stop:a', 'start:a'])
    })

    it('can be turned off', async () => {
        process.env.HAPI_AUTO_RESTART_SESSIONS = '0'
        world.session('a')
        await world.pass(200)
        expect(world.calls).toEqual([])
    })
})
