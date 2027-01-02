import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'

function createEngine(store?: Store): SyncEngine {
    const engine = new SyncEngine(
        store ?? new Store(':memory:'),
        {} as never,
        new RpcRegistry(),
        { broadcast() {} } as never
    )
    engine.stop()
    return engine
}

function simulateHubRestart(store: Store): SyncEngine {
    return createEngine(store)
}

describe('permission mode persistence', () => {
    it('restores permission mode from keepalive after hub restart', () => {
        const store = new Store(':memory:')
        const engine = createEngine(store)

        const session = engine.getOrCreateSession(
            'permission-mode-keepalive',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            { requests: {}, completedRequests: {} },
            'default'
        )

        engine.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            permissionMode: 'bypassPermissions'
        })

        const reloadedEngine = simulateHubRestart(store)
        const reloadedSession = reloadedEngine.getSession(session.id)

        expect(reloadedSession?.metadata?.preferredPermissionMode).toBe('bypassPermissions')
        expect(reloadedSession?.permissionMode).toBe('bypassPermissions')
    })

    it('restores permission mode from applySessionConfig after hub restart', async () => {
        const store = new Store(':memory:')
        const engine = createEngine(store)

        const session = engine.getOrCreateSession(
            'permission-mode-config',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            { requests: {}, completedRequests: {} },
            'default'
        )

        await engine.applySessionConfig(session.id, { permissionMode: 'yolo' })

        const reloadedEngine = simulateHubRestart(store)
        const reloadedSession = reloadedEngine.getSession(session.id)

        expect(reloadedSession?.metadata?.preferredPermissionMode).toBe('yolo')
        expect(reloadedSession?.permissionMode).toBe('yolo')
    })

    it('shows a stored mode written while the session is inactive', () => {
        const store = new Store(':memory:')
        const engine = createEngine(store)
        const session = engine.getOrCreateSession(
            'permission-mode-reimport',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            { requests: {}, completedRequests: {} },
            'default'
        )
        engine.handleSessionAlive({ sid: session.id, time: Date.now(), permissionMode: 'default' })
        engine.handleSessionEnd({ sid: session.id, time: Date.now() })

        // A Codex re-import stores the chosen mode straight in the metadata.
        const stored = store.sessions.getSession(session.id)!
        store.sessions.updateSessionMetadata(
            session.id,
            { ...(stored.metadata as Record<string, unknown>), preferredPermissionMode: 'yolo' },
            stored.metadataVersion,
            'default'
        )
        engine.handleRealtimeEvent({ type: 'session-updated', sessionId: session.id })

        expect(engine.getSession(session.id)?.permissionMode).toBe('yolo')
    })

    it('shows persisted permission mode before keepalive after hub restart', () => {
        const store = new Store(':memory:')
        const engine = createEngine(store)

        const session = engine.getOrCreateSession(
            'permission-mode-active-restart',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            { requests: {}, completedRequests: {} },
            'default'
        )

        engine.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            permissionMode: 'bypassPermissions'
        })

        const reloadedEngine = simulateHubRestart(store)
        const reloadedSession = reloadedEngine.getSession(session.id)

        expect(reloadedSession?.active).toBe(false)
        expect(reloadedSession?.permissionMode).toBe('bypassPermissions')
    })

    it('passes persisted permission mode when resuming after hub restart', async () => {
        const store = new Store(':memory:')
        const engine = createEngine(store)

        const machine = engine.getOrCreateMachine(
            'machine-1',
            { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
            null,
            'default'
        )
        engine.handleMachineAlive({ machineId: machine.id, time: Date.now() })

        const session = engine.getOrCreateSession(
            'resume-permission-mode-restart',
            {
                path: '/tmp/project',
                host: 'localhost',
                machineId: machine.id,
                flavor: 'codex',
                codexSessionId: 'resume-token'
            },
            { requests: {}, completedRequests: {} },
            'default'
        )

        engine.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            permissionMode: 'yolo'
        })
        engine.handleSessionEnd({ sid: session.id, time: Date.now() })

        const restartedEngine = simulateHubRestart(store)
        restartedEngine.handleMachineAlive({ machineId: machine.id, time: Date.now() })

        let capturedSpawnPermissionMode: string | undefined
        let configRpcCalls = 0
        ;(restartedEngine as any).rpcGateway.spawnSession = async (
            _machineId: string,
            _directory: string,
            _agent: string,
            _model?: string,
            _modelReasoningEffort?: string,
            _yolo?: boolean,
            _sessionType?: string,
            _worktreeName?: string,
            _resumeSessionId?: string,
            _effort?: string,
            permissionMode?: string
        ) => {
            capturedSpawnPermissionMode = permissionMode
            restartedEngine.handleSessionAlive({
                sid: session.id,
                time: Date.now(),
                permissionMode: permissionMode as never
            })
            return { type: 'success', sessionId: session.id }
        }
        ;(restartedEngine as any).rpcGateway.requestSessionConfig = async () => {
            configRpcCalls += 1
            throw new Error('RPC handler not registered')
        }
        ;(restartedEngine as any).waitForSessionActive = async () => true

        const result = await restartedEngine.resumeSession(session.id, 'default')

        expect(result).toEqual({ type: 'success', sessionId: session.id })
        expect(capturedSpawnPermissionMode).toBe('yolo')
        expect(configRpcCalls).toBe(0)
    })

    it('resolves a stored agy auto onto a launchable mode when resuming (launch rule covers resume)', async () => {
        const store = new Store(':memory:')
        const engine = createEngine(store)

        const machine = engine.getOrCreateMachine(
            'machine-1',
            { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
            null,
            'default'
        )
        engine.handleMachineAlive({ machineId: machine.id, time: Date.now() })

        const session = engine.getOrCreateSession(
            'resume-agy-auto-launch-rule',
            {
                path: '/tmp/project',
                host: 'localhost',
                machineId: machine.id,
                flavor: 'agy',
                agySessionId: 'agy-resume-token',
                // Advertised: the session may run Auto turns, but Auto is still
                // never a launch mode.
                agyAvailableModes: ['default', 'auto']
            },
            { requests: {}, completedRequests: {} },
            'default'
        )

        engine.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            permissionMode: 'auto'
        })
        engine.handleSessionEnd({ sid: session.id, time: Date.now() })

        const restartedEngine = simulateHubRestart(store)
        restartedEngine.handleMachineAlive({ machineId: machine.id, time: Date.now() })

        let capturedSpawnPermissionMode: string | undefined
        ;(restartedEngine as any).rpcGateway.spawnSession = async (
            _machineId: string,
            _directory: string,
            _agent: string,
            _model?: string,
            _modelReasoningEffort?: string,
            _yolo?: boolean,
            _sessionType?: string,
            _worktreeName?: string,
            _resumeSessionId?: string,
            _effort?: string,
            permissionMode?: string
        ) => {
            capturedSpawnPermissionMode = permissionMode
            restartedEngine.handleSessionAlive({
                sid: session.id,
                time: Date.now(),
                permissionMode: permissionMode as never
            })
            return { type: 'success', sessionId: session.id }
        }
        ;(restartedEngine as any).waitForSessionActive = async () => true

        // No explicit mode: the resume must not hand the stored session mode
        // 'auto' to the runner (its `--permission-mode` parse would reject it
        // and every resume would fail); it resolves to agy's launch fallback.
        const result = await restartedEngine.resumeSession(session.id, 'default')

        expect(result).toEqual({ type: 'success', sessionId: session.id })
        expect(capturedSpawnPermissionMode).toBe('request-review')
    })

    it('resolves an explicit agy auto resume body onto a launchable mode (web sends the session mode)', async () => {
        const store = new Store(':memory:')
        const engine = createEngine(store)

        const machine = engine.getOrCreateMachine(
            'machine-1',
            { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
            null,
            'default'
        )
        engine.handleMachineAlive({ machineId: machine.id, time: Date.now() })

        const session = engine.getOrCreateSession(
            'resume-agy-auto-body-launch-rule',
            {
                path: '/tmp/project',
                host: 'localhost',
                machineId: machine.id,
                flavor: 'agy',
                agySessionId: 'agy-resume-token',
                agyAvailableModes: ['default', 'auto']
            },
            { requests: {}, completedRequests: {} },
            'default'
        )

        engine.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            permissionMode: 'auto'
        })
        engine.handleSessionEnd({ sid: session.id, time: Date.now() })

        const restartedEngine = simulateHubRestart(store)
        restartedEngine.handleMachineAlive({ machineId: machine.id, time: Date.now() })

        let capturedSpawnPermissionMode: string | undefined
        ;(restartedEngine as any).rpcGateway.spawnSession = async (
            _machineId: string,
            _directory: string,
            _agent: string,
            _model?: string,
            _modelReasoningEffort?: string,
            _yolo?: boolean,
            _sessionType?: string,
            _worktreeName?: string,
            _resumeSessionId?: string,
            _effort?: string,
            permissionMode?: string
        ) => {
            capturedSpawnPermissionMode = permissionMode
            restartedEngine.handleSessionAlive({
                sid: session.id,
                time: Date.now(),
                permissionMode: permissionMode as never
            })
            return { type: 'success', sessionId: session.id }
        }
        ;(restartedEngine as any).waitForSessionActive = async () => true

        // The web resume body carries the session's current mode ('auto');
        // the engine must still hand a launchable mode to the runner.
        const result = await restartedEngine.resumeSession(session.id, 'default', { permissionMode: 'auto' })

        expect(result).toEqual({ type: 'success', sessionId: session.id })
        expect(capturedSpawnPermissionMode).toBe('request-review')
    })

    it('keeps a launch-only mode when resuming (dsh read-only)', async () => {
        const engine = createEngine()
        const machine = engine.getOrCreateMachine(
            'machine-1',
            { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
            null,
            'default'
        )
        engine.handleMachineAlive({ machineId: machine.id, time: Date.now() })
        const session = engine.getOrCreateSession(
            'resume-dsh-read-only',
            {
                path: '/tmp/project',
                host: 'localhost',
                machineId: machine.id,
                flavor: 'dsh',
                dshSessionId: 'dsh-resume-token',
                preferredPermissionMode: 'read-only'
            },
            { requests: {}, completedRequests: {} },
            'default'
        )

        let capturedSpawnPermissionMode: unknown
        ;(engine as any).rpcGateway.spawnSession = async (...args: unknown[]) => {
            capturedSpawnPermissionMode = args[10]
            return { type: 'error', message: 'stop after launch arguments' }
        }
        await engine.resumeSession(session.id, 'default')

        expect(capturedSpawnPermissionMode).toBe('read-only')
    })
})
