import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { startRunnerControlServer } from './controlServer'

const mocks = vi.hoisted(() => ({
    controlServer: vi.fn(),
    readRuntimes: vi.fn(),
    findRuntime: vi.fn(),
    reapOrphans: vi.fn<typeof import('./orphanReap')['reapRunnerSpawnedOrphans']>(),
    kill: vi.fn(),
    prepare: vi.fn(),
    spawnHappyCLI: vi.fn(),
    alive: vi.fn(() => true),
    marker: vi.fn((_pid?: number): string | null => 'generation'),
    updateRunnerState: vi.fn(async (update: (state: unknown) => unknown) => update(null)),
}))

vi.mock('./controlServer', () => ({ startRunnerControlServer: mocks.controlServer }))
vi.mock('./controlClient', () => ({
    isRunnerRunningCurrentlyInstalledHappyVersion: async () => false,
    stopRunner: async () => {},
    getInstalledCliMtimeMs: () => undefined,
    waitForRunnerHandoff: async () => false,
    cleanupRunnerState: async () => {},
}))
vi.mock('@/api/api', () => ({
    ApiClient: {
        create: async () => ({
            prepareOpenCodeSessionStop: mocks.prepare,
            getOrCreateMachine: async () => ({ id: 'machine' }),
            machineSyncClient: () => ({
                setRPCHandlers: vi.fn(),
                connect: vi.fn(),
                shutdown: vi.fn(),
                updateRunnerState: mocks.updateRunnerState,
                reportSessionChildExited: vi.fn(),
            }),
        }),
    },
}))
vi.mock('@/persistence', async importOriginal => ({
    ...await importOriginal<typeof import('@/persistence')>(),
    acquireRunnerLock: async () => ({}),
}))
vi.mock('@/ui/auth', () => ({ authAndSetupMachineIfNeeded: async () => ({ machineId: 'machine' }) }))
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), debugLargeJson: vi.fn(), warn: vi.fn() } }))
vi.mock('@/ui/doctor', () => ({ getEnvironmentInfo: () => ({}) }))
vi.mock('@/codex/shared/registry', () => ({
    readRuntimes: mocks.readRuntimes,
    findRuntime: mocks.findRuntime,
    runtimeAuthHash: () => 'test-auth',
    runtimeMayBeAlive: () => true,
}))
vi.mock('@/runner/orphanReap', () => ({
    reapRunnerSpawnedOrphans: mocks.reapOrphans,
    findStopSessionOrphanTargets: vi.fn(),
}))
vi.mock('@/agent/agentAvailability', async importOriginal => ({
    ...await importOriginal<typeof import('@/agent/agentAvailability')>(),
    getAgentAvailability: (agent: string) => ({ agent, available: true, reason: 'ok' }),
}))
vi.mock('@/utils/spawnHappyCLI', () => ({ spawnHappyCLI: mocks.spawnHappyCLI }))
vi.mock('@/utils/process', async importOriginal => ({
    ...await importOriginal<typeof import('@/utils/process')>(),
    isWindows: () => false,
    isProcessAlive: () => mocks.alive(),
    getProcessStartMarker: (pid?: number) => mocks.marker(pid),
    killProcess: mocks.kill,
    killProcessTreeByPid: mocks.kill,
    killProcessByChildProcess: mocks.kill,
}))

import { configuration } from '@/configuration'
import { startRunner } from './run'

describe('runner stop of recovered persisted sessions while the Hub is unavailable', () => {
    let stopSession: Parameters<typeof startRunnerControlServer>[0]['stopSession']
    let spawnSession: Parameters<typeof startRunnerControlServer>[0]['spawnSession']
    let reportSession: Parameters<typeof startRunnerControlServer>[0]['onHappySessionWebhook']
    let home: string

    const startRunnerOnExistingState = async () => {
        const originalStateFile = configuration.runnerStateFile
        const captured = new Error('control handlers captured before runner networking')
        mocks.controlServer.mockImplementation(async handlers => {
            stopSession = handlers.stopSession
            spawnSession = handlers.spawnSession
            reportSession = handlers.onHappySessionWebhook
            throw captured
        })
        vi.spyOn(process, 'on').mockReturnValue(process)
        vi.spyOn(process, 'exit').mockImplementation(() => { throw captured })
        vi.stubEnv('HAPI_RUNNER_HANDOFF_FROM_PID', '')
        Object.defineProperty(configuration, 'runnerStateFile', { value: join(home, 'runner.json'), configurable: true })
        try {
            await expect(startRunner()).rejects.toBe(captured)
        } finally {
            Object.defineProperty(configuration, 'runnerStateFile', { value: originalStateFile, configurable: true })
            vi.restoreAllMocks()
            vi.unstubAllEnvs()
        }
    }

    const startWith = async (records: unknown[]) => {
        home = mkdtempSync(join(tmpdir(), 'hapi-stop-recovered-'))
        writeFileSync(`${join(home, 'runner.json')}.resume-processes.json`, JSON.stringify(records))
        await startRunnerOnExistingState()
    }

    // Starts the real runner lifecycle (including its heartbeat interval) so
    // tests can observe durable PID-lookup updates that arrive between RPCs.
    const startConnected = async (records: unknown[], heartbeatIntervalMs = 25) => {
        const previousStateFile = configuration.runnerStateFile
        const previousHeartbeatInterval = process.env.HAPI_RUNNER_HEARTBEAT_INTERVAL
        home = mkdtempSync(join(tmpdir(), 'hapi-stop-recovered-heartbeat-'))
        writeFileSync(`${join(home, 'runner.json')}.resume-processes.json`, JSON.stringify(records))
        process.env.HAPI_RUNNER_HEARTBEAT_INTERVAL = String(heartbeatIntervalMs)
        const captured = new Error('control handlers captured after runner startup')
        let handlers: Parameters<typeof startRunnerControlServer>[0] | null = null
        mocks.controlServer.mockImplementation(async candidate => {
            handlers = candidate
            stopSession = candidate.stopSession
            spawnSession = candidate.spawnSession
            reportSession = candidate.onHappySessionWebhook
            return { port: 0, stop: async () => {} }
        })
        vi.spyOn(process, 'on').mockReturnValue(process)
        vi.spyOn(process, 'exit').mockImplementation(() => { throw captured })
        vi.stubEnv('HAPI_RUNNER_HANDOFF_FROM_PID', '')
        Object.defineProperty(configuration, 'runnerStateFile', { value: join(home, 'runner.json'), configurable: true })
        const runnerPromise = startRunner()
        await new Promise(resolve => setTimeout(resolve, 100))
        if (typeof reportSession !== 'function') throw new Error('control handlers were not captured')
        return {
            close: async () => {
                // Drop the forced-exit timer; it would fire after process.exit is restored.
                vi.useFakeTimers({ toFake: ['setTimeout'] })
                handlers?.requestShutdown()
                vi.useRealTimers()
                await runnerPromise.catch(() => {})
                Object.defineProperty(configuration, 'runnerStateFile', { value: previousStateFile, configurable: true })
                vi.restoreAllMocks()
                vi.unstubAllEnvs()
                if (previousHeartbeatInterval === undefined) delete process.env.HAPI_RUNNER_HEARTBEAT_INTERVAL
                else process.env.HAPI_RUNNER_HEARTBEAT_INTERVAL = previousHeartbeatInterval
            },
        }
    }

    const persistedResumeRecords = () =>
        JSON.parse(readFileSync(`${join(home, 'runner.json')}.resume-processes.json`, 'utf8'))

    beforeEach(() => {
        vi.clearAllMocks()
        mocks.alive.mockReturnValue(true)
        mocks.marker.mockReturnValue('generation')
        mocks.readRuntimes.mockResolvedValue([])
        mocks.findRuntime.mockResolvedValue(undefined)
        mocks.reapOrphans.mockResolvedValue(null)
        mocks.prepare.mockRejectedValue(new Error('hub unavailable'))
        mocks.kill.mockResolvedValue(true)
    })

    afterEach(() => rmSync(home, { recursive: true, force: true }))

    it('still kills a recovered non-OpenCode process tree without Hub preparation', async () => {
        await startWith([{
            requestedSessionId: 'claude-session', confirmedSessionId: 'claude-session',
            pid: 4242, processStartMarker: 'generation', flavor: 'claude',
        }])
        await expect(stopSession('claude-session')).resolves.toBe('stopped')
        expect(mocks.prepare).not.toHaveBeenCalled()
        expect(mocks.kill).toHaveBeenCalled()
    })

    it('starts a new process to resume a recovered Codex root while a fork keeps the wrapper', async () => {
        await startWith([{
            requestedSessionId: 'root', confirmedSessionId: 'root',
            pid: 4242, processStartMarker: 'generation', flavor: 'codex',
        }])
        mocks.readRuntimes.mockResolvedValue([{
            id: 'runtime', pid: 4242, marker: 'generation', endpoint: 'unused',
            command: 'codex', args: [], codexHome: home,
            hub: configuration.apiUrl, authHash: 'test-auth',
            sessions: {
                root: { threadId: 'thread', namespace: 'test', active: false },
                fork: { threadId: 'fork', namespace: 'test', active: true },
            },
        }])
        mocks.spawnHappyCLI.mockReturnValue(Object.assign(new EventEmitter(), {
            pid: 5252, stdout: new EventEmitter(), stderr: new EventEmitter()
        }))

        await expect(stopSession('root')).resolves.toBe('stopped')
        expect(mocks.kill).not.toHaveBeenCalled()

        const resumed = spawnSession({ directory: home, agent: 'codex', existingSessionId: 'root', resumeSessionId: 'thread' })
        await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1))
        reportSession('root', { hostPid: 5252, startedBy: 'runner', flavor: 'codex' } as Parameters<typeof reportSession>[1])
        await expect(resumed).resolves.toEqual({ type: 'success', sessionId: 'root' })
    })

    it('starts a new process to resume a root whose wrapper a heartbeat verified during the stop', async () => {
        mocks.marker.mockReturnValue(null as unknown as string)
        const runner = await startConnected([{
            requestedSessionId: 'root', confirmedSessionId: 'root',
            pid: 4242, processStartMarker: 'generation', flavor: 'codex',
        }])
        try {
            mocks.readRuntimes.mockImplementation(async () => {
                // The start marker becomes readable here, and heartbeats run before the stop continues.
                mocks.marker.mockReturnValue('generation')
                await new Promise(resolve => setTimeout(resolve, 100))
                return [{
                    id: 'runtime', pid: 4242, marker: 'generation', endpoint: 'unused',
                    command: 'codex', args: [], codexHome: home,
                    hub: configuration.apiUrl, authHash: 'test-auth',
                    sessions: {
                        root: { threadId: 'thread', namespace: 'test', active: false },
                        fork: { threadId: 'fork', namespace: 'test', active: true },
                    },
                }]
            })
            await expect(stopSession('root')).resolves.toBe('stopped')

            mocks.spawnHappyCLI.mockReturnValue(Object.assign(new EventEmitter(), {
                pid: 5252, stdout: new EventEmitter(), stderr: new EventEmitter()
            }))
            const resumed = spawnSession({ directory: home, agent: 'codex', existingSessionId: 'root', resumeSessionId: 'thread' })
            await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1))
            reportSession('root', { hostPid: 5252, startedBy: 'runner', flavor: 'codex' } as Parameters<typeof reportSession>[1])
            await expect(resumed).resolves.toEqual({ type: 'success', sessionId: 'root' })
        } finally {
            await runner.close()
        }
    })

    it('starts a new process to resume a root archived after a heartbeat retargets its wrapper to a fork', async () => {
        const runner = await startConnected([{
            requestedSessionId: 'root', confirmedSessionId: 'root',
            pid: 4242, processStartMarker: 'generation', flavor: 'codex',
        }])
        try {
            mocks.readRuntimes.mockResolvedValue([{
                id: 'runtime', pid: 4242, marker: 'generation', endpoint: 'unused',
                command: 'codex', args: [], codexHome: home,
                hub: configuration.apiUrl, authHash: 'test-auth',
                sessions: {
                    root: { threadId: 'thread', namespace: 'test', active: false },
                    fork: { threadId: 'fork', namespace: 'test', active: true },
                },
            }])

            // The fork's webhook adopts the wrapper and its durable record.
            reportSession('fork', {
                hostPid: 4242, hostStartMarker: 'generation', startedBy: 'runner', flavor: 'codex',
                capabilities: { concurrentClients: true },
            } as unknown as Parameters<typeof reportSession>[1])

            // A heartbeat moves the PID lookup to the fork's session id. Stop
            // for the original root has no tracker or persisted record left to
            // name it, but a resume must still start a new process.
            await new Promise(resolve => setTimeout(resolve, 100))

            await expect(stopSession('root')).resolves.toBe('stopped')

            mocks.spawnHappyCLI.mockReturnValue(Object.assign(new EventEmitter(), {
                pid: 5252, stdout: new EventEmitter(), stderr: new EventEmitter()
            }))
            const resumed = spawnSession({ directory: home, agent: 'codex', existingSessionId: 'root', resumeSessionId: 'thread' })
            await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1))
            reportSession('root', { hostPid: 5252, startedBy: 'runner', flavor: 'codex' } as Parameters<typeof reportSession>[1])
            await expect(resumed).resolves.toEqual({ type: 'success', sessionId: 'root' })
        } finally {
            await runner.close()
        }
    })

    it('starts a new process to resume an archived Codex root after a runner restart while a fork keeps the wrapper', async () => {
        await startWith([{
            requestedSessionId: 'root', confirmedSessionId: 'root',
            pid: 4242, processStartMarker: 'generation', flavor: 'codex',
        }])
        mocks.readRuntimes.mockResolvedValue([{
            id: 'runtime', pid: 4242, marker: 'generation', endpoint: 'unused',
            command: 'codex', args: [], codexHome: home,
            hub: configuration.apiUrl, authHash: 'test-auth',
            sessions: {
                root: { threadId: 'thread', namespace: 'test', active: false },
                fork: { threadId: 'fork', namespace: 'test', active: true },
            },
        }])

        await expect(stopSession('root')).resolves.toBe('stopped')
        expect(mocks.kill).not.toHaveBeenCalled()

        // The wrapper outlives the root, so its record stays on disk for the live PID.
        const persistedRecord = {
            requestedSessionId: 'root', confirmedSessionId: 'root',
            pid: 4242, processStartMarker: 'generation', flavor: 'codex',
        }
        expect(persistedResumeRecords()).toEqual([persistedRecord])

        await startRunnerOnExistingState()
        expect(persistedResumeRecords()).toEqual([persistedRecord])

        mocks.spawnHappyCLI.mockReturnValue(Object.assign(new EventEmitter(), {
            pid: 5252, stdout: new EventEmitter(), stderr: new EventEmitter()
        }))
        const resumed = spawnSession({ directory: home, agent: 'codex', existingSessionId: 'root', resumeSessionId: 'thread' })
        await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1))
        reportSession('root', { hostPid: 5252, startedBy: 'runner', flavor: 'codex' } as Parameters<typeof reportSession>[1])
        await expect(resumed).resolves.toEqual({ type: 'success', sessionId: 'root' })
    })

    it('starts a new process to resume an archived root whose archived webhook arrives after tracking was lost', async () => {
        await startWith([{
            requestedSessionId: 'root', confirmedSessionId: 'root',
            pid: 4242, processStartMarker: 'generation', flavor: 'codex',
        }])
        mocks.readRuntimes.mockResolvedValue([{
            id: 'runtime', pid: 4242, marker: 'generation', endpoint: 'unused',
            command: 'codex', args: [], codexHome: home,
            hub: configuration.apiUrl, authHash: 'test-auth',
            sessions: {
                root: { threadId: 'thread', namespace: 'test', active: false },
                fork: { threadId: 'fork', namespace: 'test', active: true },
            },
        }])

        // Recovered stop: archiving the root leaves the wrapper for the fork.
        await expect(stopSession('root')).resolves.toBe('stopped')
        const persistedRecord = {
            requestedSessionId: 'root', confirmedSessionId: 'root',
            pid: 4242, processStartMarker: 'generation', flavor: 'codex',
        }
        expect(persistedResumeRecords()).toEqual([persistedRecord])

        // The runtime reports the archive after the stop; the runner has no
        // tracked session for this PID, so the webhook must not adopt it.
        reportSession('root', {
            hostPid: 4242, hostStartMarker: 'generation', startedBy: 'runner', flavor: 'codex',
            capabilities: { concurrentClients: true }, lifecycleState: 'archived',
        } as unknown as Parameters<typeof reportSession>[1])

        // A restart must not revive the archived root's spawn result, so
        // resuming the root starts a new wrapper instead of timing out.
        await startRunnerOnExistingState()

        mocks.spawnHappyCLI.mockReturnValue(Object.assign(new EventEmitter(), {
            pid: 5252, stdout: new EventEmitter(), stderr: new EventEmitter()
        }))
        const resumed = spawnSession({ directory: home, agent: 'codex', existingSessionId: 'root', resumeSessionId: 'thread' })
        await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1))
        reportSession('root', { hostPid: 5252, startedBy: 'runner', flavor: 'codex' } as Parameters<typeof reportSession>[1])
        await expect(resumed).resolves.toEqual({ type: 'success', sessionId: 'root' })
    })

    it('keeps the root unreachable when a live fork webhook adopts its wrapper', async () => {
        await startWith([{
            requestedSessionId: 'root', confirmedSessionId: 'root',
            pid: 4242, processStartMarker: 'generation', flavor: 'codex',
        }])
        mocks.readRuntimes.mockResolvedValue([{
            id: 'runtime', pid: 4242, marker: 'generation', endpoint: 'unused',
            command: 'codex', args: [], codexHome: home,
            hub: configuration.apiUrl, authHash: 'test-auth',
            sessions: {
                root: { threadId: 'thread', namespace: 'test', active: false },
                fork: { threadId: 'fork', namespace: 'test', active: true },
            },
        }])
        mocks.spawnHappyCLI.mockReturnValue(Object.assign(new EventEmitter(), {
            pid: 5252, stdout: new EventEmitter(), stderr: new EventEmitter()
        }))

        // A live webhook of the fork re-targets the wrapper record to the row
        // it still serves; the archived root keeps no spawn result to revive.
        reportSession('fork', {
            hostPid: 4242, hostStartMarker: 'generation', startedBy: 'runner', flavor: 'codex',
            capabilities: { concurrentClients: true },
        } as unknown as Parameters<typeof reportSession>[1])
        const [forkRecord] = persistedResumeRecords()
        expect(forkRecord).toMatchObject({
            requestedSessionId: 'fork', confirmedSessionId: 'fork',
            pid: 4242, processStartMarker: 'generation', flavor: 'codex',
        })

        await startRunnerOnExistingState()
        const resumed = spawnSession({ directory: home, agent: 'codex', existingSessionId: 'root', resumeSessionId: 'thread' })
        await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1))
        reportSession('root', { hostPid: 5252, startedBy: 'runner', flavor: 'codex' } as Parameters<typeof reportSession>[1])
        await expect(resumed).resolves.toEqual({ type: 'success', sessionId: 'root' })
    })

    it('starts a new process to resume a root that two wrappers have archived', async () => {
        const record = (pid: number) => ({
            requestedSessionId: 'root', confirmedSessionId: 'root',
            pid, processStartMarker: 'generation', flavor: 'codex',
        })
        const runtime = (id: string, pid: number) => ({
            id, pid, marker: 'generation', endpoint: 'unused',
            command: 'codex', args: [], codexHome: home,
            hub: configuration.apiUrl, authHash: 'test-auth',
            sessions: {
                root: { threadId: 'thread', namespace: 'test', active: false },
                [`${id}-fork`]: { threadId: `${id}-fork`, namespace: 'test', active: true },
            },
        })
        await startWith([record(4242), record(5252)])
        mocks.readRuntimes.mockResolvedValue([runtime('older', 4242), runtime('newer', 5252)])

        await expect(stopSession('root')).resolves.toBe('stopped')
        expect(mocks.kill).not.toHaveBeenCalled()
        expect(persistedResumeRecords()).toEqual([record(4242), record(5252)])

        // Every wrapper has let go of the root, so archiving again changes nothing.
        await expect(stopSession('root')).resolves.toBe('stopped')
        expect(mocks.kill).not.toHaveBeenCalled()

        await startRunnerOnExistingState()
        mocks.spawnHappyCLI.mockReturnValue(Object.assign(new EventEmitter(), {
            pid: 6262, stdout: new EventEmitter(), stderr: new EventEmitter()
        }))
        const resumed = spawnSession({ directory: home, agent: 'codex', existingSessionId: 'root', resumeSessionId: 'thread' })
        await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1))
        reportSession('root', { hostPid: 6262, startedBy: 'runner', flavor: 'codex' } as Parameters<typeof reportSession>[1])
        await expect(resumed).resolves.toEqual({ type: 'success', sessionId: 'root' })
    })

    it('starts a new process after a second archive without a runner restart', async () => {
        await startWith([])
        const runtimes: unknown[] = []
        mocks.readRuntimes.mockImplementation(async () => runtimes)
        const report = (sessionId: string, pid: number, lifecycleState?: 'archived') => reportSession(sessionId, {
            hostPid: pid, startedBy: 'runner', flavor: 'codex',
            capabilities: { concurrentClients: true }, lifecycleState,
        } as unknown as Parameters<typeof reportSession>[1])
        const resumeForkAndArchive = async (pid: number) => {
            mocks.spawnHappyCLI.mockReturnValue(Object.assign(new EventEmitter(), {
                pid, stdout: new EventEmitter(), stderr: new EventEmitter()
            }))
            const spawned = mocks.spawnHappyCLI.mock.calls.length
            const resumed = spawnSession({ directory: home, agent: 'codex', existingSessionId: 'root', resumeSessionId: 'thread' })
            await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(spawned + 1))
            report('root', pid)
            await expect(resumed).resolves.toEqual({ type: 'success', sessionId: 'root' })
            report(`fork-${pid}`, pid)
            runtimes.push({
                id: `runtime-${pid}`, pid, marker: 'generation', endpoint: 'unused',
                command: 'codex', args: [], codexHome: home,
                hub: configuration.apiUrl, authHash: 'test-auth',
                sessions: {
                    root: { threadId: 'thread', namespace: 'test', active: false },
                    [`fork-${pid}`]: { threadId: `fork-${pid}`, namespace: 'test', active: true },
                },
            })
            report('root', pid, 'archived')
            await expect(stopSession('root')).resolves.toBe('stopped')
        }

        await resumeForkAndArchive(4242)
        await resumeForkAndArchive(5252)

        expect(mocks.kill).not.toHaveBeenCalled()
        expect(persistedResumeRecords()).toMatchObject([
            { pid: 4242, requestedSessionId: 'root' },
            { pid: 5252, requestedSessionId: 'root' },
        ])
    })

    it('keeps the mandatory Hub preparation for a recovered OpenCode process', async () => {
        await startWith([{
            requestedSessionId: 'opencode-session', confirmedSessionId: 'opencode-session',
            pid: 4242, processStartMarker: 'generation', flavor: 'opencode',
        }])
        await expect(stopSession('opencode-session')).resolves.toBe('still_alive')
        expect(mocks.kill).not.toHaveBeenCalled()
    })

    it('keeps the mandatory Hub preparation when the recovered flavor is unknown', async () => {
        await startWith([{
            requestedSessionId: 'legacy-session', confirmedSessionId: 'legacy-session',
            pid: 4242, processStartMarker: 'generation',
        }])
        await expect(stopSession('legacy-session')).resolves.toBe('still_alive')
        expect(mocks.kill).not.toHaveBeenCalled()
    })

    it('reports already_gone when a recovered OpenCode process exits during Hub preparation', async () => {
        await startWith([{
            requestedSessionId: 'opencode-session', confirmedSessionId: 'opencode-session',
            pid: 4242, processStartMarker: 'generation', flavor: 'opencode',
        }])
        mocks.prepare.mockImplementation(async () => {
            // The process dies inside the preparation round-trip window; the
            // Hub grants no lease (undefined expiry).
            mocks.alive.mockReturnValue(false)
            return undefined as unknown as boolean
        })
        await expect(stopSession('opencode-session')).resolves.toBe('already_gone')
        expect(mocks.kill).not.toHaveBeenCalled()
    })

    it('refuses to signal a recycled PID after Hub preparation', async () => {
        await startWith([{
            requestedSessionId: 'opencode-session', confirmedSessionId: 'opencode-session',
            pid: 4242, processStartMarker: 'generation', flavor: 'opencode',
        }])
        mocks.prepare.mockImplementation(async () => {
            // The Hub grants no lease; the OS recycles the PID right after
            // preparation's own verification, before the kill signal.
            mocks.marker.mockReturnValueOnce('generation').mockReturnValue('recycled-generation')
            return undefined as unknown as boolean
        })
        await expect(stopSession('opencode-session')).resolves.toBe('unknown')
        expect(mocks.kill).not.toHaveBeenCalled()
    })

    describe('a root archived without a runner stop', () => {
        const runtime = (pid: number, forkActive = true) => ({
            id: `runtime-${pid}`, pid, marker: 'generation', endpoint: 'unused',
            command: 'codex', args: [], codexHome: home,
            hub: configuration.apiUrl, authHash: 'test-auth',
            sessions: {
                root: { threadId: 'thread', namespace: 'test', active: false },
                fork: { threadId: 'fork', namespace: 'test', active: forkActive },
            },
        })
        const rootRecord = {
            requestedSessionId: 'root', confirmedSessionId: 'root',
            pid: 4242, processStartMarker: 'generation', flavor: 'codex',
        }
        const report = (sessionId: string, hostPid: number, lifecycleState?: 'archived') => reportSession(sessionId, {
            hostPid, startedBy: 'runner', flavor: 'codex',
            capabilities: { concurrentClients: true }, lifecycleState,
        } as unknown as Parameters<typeof reportSession>[1])
        const resumeRoot = () => spawnSession({
            directory: home, agent: 'codex', existingSessionId: 'root', resumeSessionId: 'thread'
        })
        const nextChild = (pid: number) => {
            const child = Object.assign(new EventEmitter(), {
                pid, stdout: new EventEmitter(), stderr: new EventEmitter()
            })
            mocks.spawnHappyCLI.mockReturnValue(child)
            return child
        }
        const resumeRootOn = async (pid: number) => {
            const child = nextChild(pid)
            const spawned = mocks.spawnHappyCLI.mock.calls.length
            const resumed = resumeRoot()
            await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(spawned + 1))
            report('root', pid)
            await expect(resumed).resolves.toEqual({ type: 'success', sessionId: 'root' })
            return child
        }

        it.each([
            ['reaches the runner', true],
            ['is lost', false],
        ])('starts a new process to resume it when the archived webhook %s', async (_, delivered) => {
            await startWith([])
            await resumeRootOn(4242)
            report('fork', 4242)
            mocks.readRuntimes.mockResolvedValue([runtime(4242)])
            if (delivered) report('root', 4242, 'archived')

            await resumeRootOn(5252)
            expect(mocks.kill).not.toHaveBeenCalled()
        })

        it('starts a new process to resume it after a runner restart', async () => {
            await startWith([rootRecord])
            mocks.readRuntimes.mockResolvedValue([runtime(4242)])

            await resumeRootOn(5252)
        })

        it('starts one process for two simultaneous resumes', async () => {
            await startWith([rootRecord])
            mocks.readRuntimes.mockResolvedValue([runtime(4242)])
            nextChild(5252)

            const resumed = Promise.all([resumeRoot(), resumeRoot()])
            await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalled())
            report('root', 5252)

            const success = { type: 'success', sessionId: 'root' }
            await expect(resumed).resolves.toEqual([success, success])
            expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
        })

        it('keeps the new process when the old wrapper exits', async () => {
            await startWith([])
            const oldWrapper = await resumeRootOn(4242)
            report('fork', 4242)
            mocks.readRuntimes.mockResolvedValue([runtime(4242)])
            await resumeRootOn(5252)

            oldWrapper.emit('exit', 0, null)

            await expect(resumeRoot()).resolves.toEqual({ type: 'success', sessionId: 'root' })
            expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(2)
        })

        it('keeps the new process when a heartbeat verifies the old wrapper late', async () => {
            let readable = false
            mocks.marker.mockImplementation(pid => pid === 4242 && !readable ? null : 'generation')
            mocks.readRuntimes.mockResolvedValue([runtime(4242)])
            const runner = await startConnected([rootRecord])
            try {
                await resumeRootOn(5252)
                readable = true
                await new Promise(resolve => setTimeout(resolve, 100))

                await expect(resumeRoot()).resolves.toEqual({ type: 'success', sessionId: 'root' })
                expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
            } finally {
                await runner.close()
            }
        })

        it('ignores the record of an earlier process with the same PID', async () => {
            await startWith([])
            await resumeRootOn(4242)
            mocks.readRuntimes.mockResolvedValue([{ ...runtime(4242), marker: 'earlier generation' }])

            await expect(resumeRoot()).resolves.toEqual({ type: 'success', sessionId: 'root' })
            expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
        })

        it('stops the new process and leaves the old wrapper to the fork', async () => {
            await startWith([])
            await resumeRootOn(4242)
            report('fork', 4242)
            mocks.readRuntimes.mockResolvedValue([runtime(4242)])
            await resumeRootOn(5252)

            await expect(stopSession('root')).resolves.toBe('stopped')
            expect(mocks.kill).toHaveBeenCalledTimes(1)
            expect(mocks.kill.mock.calls[0][0]).toMatchObject({ pid: 5252 })
        })

        it('still stops a wrapper that serves nothing else', async () => {
            await startWith([rootRecord])
            mocks.readRuntimes.mockResolvedValue([runtime(4242, false)])

            await expect(stopSession('root')).resolves.toBe('stopped')
            expect(mocks.kill.mock.calls[0][0]).toBe(4242)
        })
    })
})
