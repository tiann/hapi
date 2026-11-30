import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'
import { RunnerStopRpcError } from './rpcGateway'

const NAMESPACE = 'default'
const MACHINE = 'machine-x'
type StopStatus = 'stopped' | 'already_gone' | 'still_alive' | 'unknown'

/**
 * A wrapper that lost its session socket but whose process is still alive keeps
 * the runner's spawn dedupe. Every reopen then spawns beside the wedged process
 * and times out. Reopen must first confirm the recorded process with the
 * non-signalling PID check, then stop it through the machine-level stop RPC
 * that archive uses, and only spawn once the runner confirms it is gone.
 */
describe('SyncEngine reopen of an unreachable runner-spawned wrapper', () => {
    let store: Store
    let engine: SyncEngine
    let rooms: Map<string, Set<string>>
    let calls: string[]

    beforeEach(() => {
        store = new Store(':memory:')
        rooms = new Map()
        const io = {
            of: () => ({ adapter: { rooms }, to: () => ({ emit() {} }) })
        }
        engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        engine.getOrCreateMachine(
            MACHINE,
            { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
            null,
            NAMESPACE
        )
        engine.handleMachineAlive({ machineId: MACHINE, time: Date.now() })
        calls = []
    })

    afterEach(() => {
        engine.stop()
    })

    function insertWrapper(id: string, overrides: Record<string, unknown> = {}): string {
        const session = engine.getOrCreateSession(
            id,
            {
                path: '/tmp/project',
                host: 'localhost',
                machineId: MACHINE,
                flavor: 'claude',
                claudeSessionId: `native-${id}`,
                startedBy: 'runner',
                startedFromRunner: true,
                hostPid: 4242,
                hostStartMarker: 'gen-1',
                ...overrides
            },
            null,
            NAMESPACE
        )
        const cached = engine.getSession(session.id)!
        cached.active = false
        cached.activeAt = Date.now() - 120_000
        return session.id
    }

    function installRunner(
        stop: () => Promise<StopStatus> | StopStatus = async (): Promise<StopStatus> => 'already_gone',
        probe: () => Promise<StopStatus> | StopStatus = async (): Promise<StopStatus> => 'unknown'
    ): void {
        ;(engine as unknown as { rpcGateway: Record<string, unknown> }).rpcGateway.stopRunnerSession =
            async (machineId: string, sessionId: string, opts?: { processStartMarker?: string }) => {
                if (sessionId.startsWith('PID-') && !opts?.processStartMarker) {
                    calls.push(`probe:${machineId}:${sessionId}`)
                    return await probe()
                }
                calls.push(`stop:${machineId}:${sessionId}${opts?.processStartMarker ? `:${opts.processStartMarker}` : ''}`)
                return await stop()
            }
        ;(engine as unknown as { rpcGateway: Record<string, unknown> }).rpcGateway.spawnSession =
            async (...args: unknown[]) => {
                calls.push('spawn')
                return { type: 'success', sessionId: args[12] }
            }
        ;(engine as unknown as { waitForSessionActive: unknown }).waitForSessionActive = async () => true
    }

    it('probes the recorded pid, then stops that pid with its start marker', async () => {
        const id = insertWrapper('wedged-wrapper')
        installRunner(async (): Promise<StopStatus> => 'stopped')

        const result = await engine.reopenSession(id, NAMESPACE)

        expect(result).toEqual({ type: 'success', sessionId: id, resumed: true })
        expect(calls).toEqual([`probe:${MACHINE}:PID-4242`, `stop:${MACHINE}:PID-4242:gen-1`, 'spawn'])
    })

    it('does not probe or stop when the resume target is not the recorded machine', async () => {
        const id = insertWrapper('other-machine-wrapper')
        engine.getMachine(MACHINE)!.active = false
        engine.getOrCreateMachine(
            'machine-y',
            { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
            null,
            NAMESPACE
        )
        engine.handleMachineAlive({ machineId: 'machine-y', time: Date.now() })
        installRunner()

        const result = await engine.reopenSession(id, NAMESPACE)

        expect(result).toEqual({ type: 'success', sessionId: id, resumed: true })
        expect(calls).toEqual(['spawn'])
    })

    it('does not stop a wrapper without a recorded start marker', async () => {
        const id = insertWrapper('markerless-wrapper', { hostStartMarker: undefined })
        installRunner()

        const result = await engine.reopenSession(id, NAMESPACE)

        expect(result).toEqual({ type: 'success', sessionId: id, resumed: true })
        expect(calls).toEqual(['spawn'])
    })

    it('spawns normally when the marked stop reports another generation', async () => {
        const id = insertWrapper('stale-generation-wrapper')
        installRunner(async (): Promise<StopStatus> => 'unknown')

        const result = await engine.reopenSession(id, NAMESPACE)

        expect(result).toEqual({ type: 'success', sessionId: id, resumed: true })
        expect(calls).toEqual([`probe:${MACHINE}:PID-4242`, `stop:${MACHINE}:PID-4242:gen-1`, 'spawn'])
    })

    it.each([
        ['a timed out acknowledgement', async (): Promise<StopStatus> => { throw new RunnerStopRpcError(true, new Error('timed out')) }],
        ['still_alive', async (): Promise<StopStatus> => 'still_alive'],
        ['unknown', async (): Promise<StopStatus> => 'unknown']
    ])('falls back to the normal reopen when stop reports %s', async (_label, stop) => {
        const id = insertWrapper(`stop-failure-${_label.replace(/\W+/g, '-')}`)
        installRunner(stop)

        const result = await engine.reopenSession(id, NAMESPACE)

        expect(result).toEqual({ type: 'success', sessionId: id, resumed: true })
        expect(calls.filter(call => call === 'spawn')).toEqual(['spawn'])
    })

    it('does not probe or stop a wrapper on a Windows target', async () => {
        const id = insertWrapper('windows-wrapper', { machineId: 'machine-win' })
        engine.getOrCreateMachine(
            'machine-win',
            { host: 'localhost', platform: 'win32', happyCliVersion: '0.1.0' },
            null,
            NAMESPACE
        )
        engine.handleMachineAlive({ machineId: 'machine-win', time: Date.now() })
        installRunner()

        const result = await engine.reopenSession(id, NAMESPACE)

        expect(result).toEqual({ type: 'success', sessionId: id, resumed: true })
        expect(calls).toEqual(['spawn'])
    })

    it('does not spawn when the session becomes active during the pid probe', async () => {
        const id = insertWrapper('activated-during-probe')
        installRunner(async (): Promise<StopStatus> => 'stopped', async (): Promise<StopStatus> => {
            engine.getSession(id)!.active = true
            return 'unknown'
        })

        const result = await engine.reopenSession(id, NAMESPACE)

        expect(result).toEqual({ type: 'success', sessionId: id, resumed: true })
        expect(calls.filter(call => call === 'spawn')).toEqual([])
    })

    it('resumes without stopping a wrapper whose recorded pid is already gone', async () => {
        const id = insertWrapper('ended-wrapper')
        installRunner(async (): Promise<StopStatus> => 'still_alive', async (): Promise<StopStatus> => 'already_gone')

        const result = await engine.reopenSession(id, NAMESPACE)

        expect(result).toEqual({ type: 'success', sessionId: id, resumed: true })
        expect(calls).toEqual([`probe:${MACHINE}:PID-4242`, 'spawn'])
    })

    it('does not stop a wrapper that still has a session socket', async () => {
        const control = insertWrapper('wedged-control-socket')
        const guarded = insertWrapper('socket-wrapper')
        rooms.set(`session:${guarded}`, new Set(['cli-socket-1']))
        installRunner()

        await engine.reopenSession(guarded, NAMESPACE)
        expect(calls).toEqual(['spawn'])

        calls.length = 0
        await engine.reopenSession(control, NAMESPACE)
        expect(calls).toEqual([`probe:${MACHINE}:PID-4242`, `stop:${MACHINE}:PID-4242:gen-1`, 'spawn'])
    })

    it('does not stop a Codex wrapper, which may host sibling sessions', async () => {
        const control = insertWrapper('wedged-control-codex')
        const codex = insertWrapper('codex-wrapper', { flavor: 'codex', codexSessionId: 'native-codex' })
        installRunner()

        await engine.reopenSession(codex, NAMESPACE)
        expect(calls).toEqual(['spawn'])

        calls.length = 0
        await engine.reopenSession(control, NAMESPACE)
        expect(calls).toEqual([`probe:${MACHINE}:PID-4242`, `stop:${MACHINE}:PID-4242:gen-1`, 'spawn'])
    })

    it('does not stop an OpenCode wrapper, which still needs its drain', async () => {
        const control = insertWrapper('wedged-control-opencode')
        const opencode = insertWrapper('opencode-wrapper', { flavor: 'opencode', opencodeSessionId: 'native-opencode' })
        installRunner()

        await engine.reopenSession(opencode, NAMESPACE)
        expect(calls).toEqual(['spawn'])

        calls.length = 0
        await engine.reopenSession(control, NAMESPACE)
        expect(calls).toEqual([`probe:${MACHINE}:PID-4242`, `stop:${MACHINE}:PID-4242:gen-1`, 'spawn'])
    })

    it('does not stop a wrapper that was active within the last 60 seconds', async () => {
        const control = insertWrapper('wedged-control-recent')
        const guarded = insertWrapper('recent-wrapper')
        engine.getSession(guarded)!.activeAt = Date.now() - 5_000
        installRunner()

        await engine.reopenSession(guarded, NAMESPACE)
        expect(calls).toEqual(['spawn'])

        calls.length = 0
        await engine.reopenSession(control, NAMESPACE)
        expect(calls).toEqual([`probe:${MACHINE}:PID-4242`, `stop:${MACHINE}:PID-4242:gen-1`, 'spawn'])
    })

    it('does not stop a wrapper that reconnects during the pid probe', async () => {
        const id = insertWrapper('reconnecting-wrapper')
        installRunner(async (): Promise<StopStatus> => 'stopped', async (): Promise<StopStatus> => {
            rooms.set(`session:${id}`, new Set(['cli-socket-1']))
            return 'unknown'
        })

        const result = await engine.reopenSession(id, NAMESPACE)

        expect(result).toEqual({ type: 'success', sessionId: id, resumed: true })
        expect(calls).toEqual([`probe:${MACHINE}:PID-4242`, 'spawn'])
    })
})
