import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'
import { RpcTargetMissingError, RunnerStopRpcError } from './rpcGateway'

const NAMESPACE = 'default'
const MACHINE = 'machine-x'
type StopStatus = 'stopped' | 'already_gone' | 'still_alive' | 'unknown'

/**
 * A wrapper that lost its session socket but whose process is still alive keeps
 * the runner's spawn dedupe. Every reopen then spawns beside the wedged process
 * and times out. Reopen must first stop that wrapper through the same
 * machine-level stop RPC that archive uses, and only spawn once the runner
 * confirms the process is gone.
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

    function installRunner(stop: () => Promise<StopStatus> | StopStatus = async (): Promise<StopStatus> => 'already_gone'): void {
        ;(engine as unknown as { rpcGateway: Record<string, unknown> }).rpcGateway.stopRunnerSession =
            async (machineId: string, sessionId: string) => {
                calls.push(`stop:${machineId}:${sessionId}`)
                return await stop()
            }
        ;(engine as unknown as { rpcGateway: Record<string, unknown> }).rpcGateway.spawnSession =
            async (...args: unknown[]) => {
                calls.push('spawn')
                return { type: 'success', sessionId: args[12] }
            }
        ;(engine as unknown as { waitForSessionActive: unknown }).waitForSessionActive = async () => true
    }

    it('stops the wedged wrapper through the runner stop path before spawning', async () => {
        const id = insertWrapper('wedged-wrapper')
        installRunner()

        const result = await engine.reopenSession(id, NAMESPACE)

        expect(result).toEqual({ type: 'success', sessionId: id, resumed: true })
        expect(calls).toEqual([`stop:${MACHINE}:${id}`, 'spawn'])
    })

    it.each([
        ['a timed out acknowledgement', async (): Promise<StopStatus> => { throw new RunnerStopRpcError(true, new Error('timed out')) }],
        ['still_alive', async (): Promise<StopStatus> => 'still_alive'],
        ['unknown', async (): Promise<StopStatus> => 'unknown']
    ])('returns a resume failure without spawning when stop reports %s', async (_label, stop) => {
        const id = insertWrapper(`stop-failure-${_label.replace(/\W+/g, '-')}`)
        installRunner(stop)

        const result = await engine.resumeSession(id, NAMESPACE)

        expect(result).toMatchObject({ type: 'error', code: 'resume_failed' })
        expect(calls.filter(call => call === 'spawn')).toEqual([])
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
        expect(calls).toEqual([`stop:${MACHINE}:${control}`, 'spawn'])
    })

    it('does not stop a Codex wrapper, which may host sibling sessions', async () => {
        const control = insertWrapper('wedged-control-codex')
        const codex = insertWrapper('codex-wrapper', { flavor: 'codex', codexSessionId: 'native-codex' })
        installRunner()

        await engine.reopenSession(codex, NAMESPACE)
        expect(calls).toEqual(['spawn'])

        calls.length = 0
        await engine.reopenSession(control, NAMESPACE)
        expect(calls).toEqual([`stop:${MACHINE}:${control}`, 'spawn'])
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
        expect(calls).toEqual([`stop:${MACHINE}:${control}`, 'spawn'])
    })

    it('lets OpenCode drain preparation proceed when the session socket is gone', async () => {
        const id = insertWrapper('opencode-wedged', { flavor: 'opencode', opencodeSessionId: 'native-opencode' })
        ;(engine as unknown as { rpcGateway: Record<string, unknown> }).rpcGateway.killSession =
            async () => { throw new RpcTargetMissingError('KillSession', 'handler-not-registered') }
        const lease = { id: 'lease-1', expiresAt: Date.now() + 60_000 }

        await expect(engine.prepareOpenCodeSessionStop(id, 4242, 'gen-1', lease, MACHINE)).resolves.toBe('ready')
    })
})
