import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { startRunnerControlServer } from './controlServer'

const mocks = vi.hoisted(() => ({
    controlServer: vi.fn(),
    spawnHappyCLI: vi.fn(),
    reportExit: vi.fn(),
    stopLeftovers: vi.fn<(pid: number, aliveAt: number) => Promise<boolean>>(),
}))
const dead = vi.hoisted(() => new Set<number>())

vi.mock('./controlServer', () => ({ startRunnerControlServer: mocks.controlServer }))
vi.mock('./controlClient', () => ({
    isRunnerRunningCurrentlyInstalledHappyVersion: async () => false,
    stopRunner: async () => {},
    getInstalledCliMtimeMs: () => undefined,
    cleanupRunnerState: async () => {},
}))
vi.mock('@/persistence', async importOriginal => ({
    ...await importOriginal<typeof import('@/persistence')>(),
    acquireRunnerLock: async () => ({}),
    releaseRunnerLock: async () => {},
}))
vi.mock('@/ui/auth', () => ({ authAndSetupMachineIfNeeded: async () => ({ machineId: 'machine' }) }))
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), debugLargeJson: vi.fn(), warn: vi.fn() } }))
vi.mock('@/ui/doctor', () => ({ getEnvironmentInfo: () => ({}) }))
vi.mock('@/agent/agentAvailability', () => ({ getAgentAvailability: () => ({ available: true }), agentUnavailableMessage: () => '' }))
vi.mock('@/modules/common/cursorModelsPrewarm', () => ({ scheduleCursorModelsPrewarm: () => {} }))
vi.mock('@/codex/shared/registry', () => ({ readRuntimes: async () => [], findRuntime: async () => undefined }))
vi.mock('@/runner/orphanReap', () => ({
    reapRunnerSpawnedOrphans: async () => null,
    findStopSessionOrphanTargets: vi.fn(),
}))
vi.mock('@/utils/process', async importOriginal => ({
    ...await importOriginal<typeof import('@/utils/process')>(),
    isWindows: () => false,
    isProcessAlive: (pid: number) => !dead.has(pid),
    probeProcessLiveness: (pid: number) => dead.has(pid) ? 'exited' : 'alive',
    getProcessStartMarker: () => 'generation',
    getProcessThreadGroupId: () => null,
    killProcessTreeByPid: async () => true,
    killProcessByChildProcess: async () => true,
    stopLeftoverProcesses: mocks.stopLeftovers,
}))
vi.mock('@/utils/spawnHappyCLI', () => ({ spawnHappyCLI: mocks.spawnHappyCLI }))
vi.mock('@/api/api', () => ({
    ApiClient: {
        create: async () => ({
            getOrCreateMachine: async () => ({ id: 'machine-1' }),
            machineSyncClient: () => ({
                setRPCHandlers: vi.fn(),
                connect: vi.fn(),
                shutdown: vi.fn(),
                updateRunnerState: async () => {},
                reportSessionChildExited: mocks.reportExit,
            }),
        }),
    },
}))

import { configuration } from '@/configuration'
import { startRunner } from './run'

const PID_RECOVERED = 5000

describe('a session process that is killed', () => {
    const stopped = new Error('process.exit')
    let handlers: Parameters<typeof startRunnerControlServer>[0]
    let runner: Promise<void>
    let home: string
    let recordsFile: string
    let nextPid = 6000
    const records = () => JSON.parse(readFileSync(recordsFile, 'utf8')) as Array<{ pid: number; aliveAt?: number }>
    const recordedPids = () => records().map(({ pid }) => pid)

    beforeAll(async () => {
        home = mkdtempSync(join(tmpdir(), 'hapi-killed-child-'))
        Object.defineProperty(configuration, 'runnerStateFile', { value: join(home, 'runner.json'), configurable: true })
        recordsFile = `${configuration.runnerStateFile}.resume-processes.json`
        writeFileSync(recordsFile, JSON.stringify([
            { requestedSessionId: 'recovered', confirmedSessionId: 'recovered', pid: PID_RECOVERED, processStartMarker: 'generation' },
        ]))
        vi.spyOn(process, 'on').mockReturnValue(process)
        vi.spyOn(process, 'exit').mockImplementation(() => { throw stopped })
        vi.stubEnv('HAPI_RUNNER_HANDOFF_FROM_PID', '')
        vi.stubEnv('HAPI_RUNNER_HEARTBEAT_INTERVAL', '20')
        vi.stubEnv('HAPI_DISABLE_VERSION_HANDOFF', '1')
        mocks.controlServer.mockImplementation(async (captured: typeof handlers) => {
            handlers = captured
            return { port: 0, stop: async () => {} }
        })
        runner = startRunner()
        await vi.waitFor(() => expect(handlers).toBeDefined())
    })

    afterAll(async () => {
        handlers.requestShutdown()
        await expect(runner).rejects.toBe(stopped)
        vi.restoreAllMocks()
        vi.unstubAllEnvs()
        rmSync(home, { recursive: true, force: true })
    })

    beforeEach(() => {
        vi.clearAllMocks()
        mocks.stopLeftovers.mockResolvedValue(true)
    })

    async function start(sessionId: string) {
        const child = Object.assign(new EventEmitter(), { pid: nextPid++ })
        mocks.spawnHappyCLI.mockReturnValue(child)
        const spawned = handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: sessionId })
        await vi.waitFor(() => expect(recordedPids()).toContain(child.pid))
        handlers.onHappySessionWebhook(sessionId, { path: home, host: 'localhost', machineId: 'machine', hostPid: child.pid, startedBy: 'runner' })
        await expect(spawned).resolves.toEqual({ type: 'success', sessionId })
        return child
    }

    it('is reported once nothing that it started is running any more, and only then started again', async () => {
        let finish!: (isGone: boolean) => void
        mocks.stopLeftovers.mockReturnValue(new Promise((resolve) => { finish = resolve }))
        const child = await start('own')
        const killedAt = Date.now()
        child.emit('exit', null, 'SIGKILL')
        expect(mocks.stopLeftovers).toHaveBeenCalledExactlyOnceWith(child.pid, expect.any(Number))
        expect(mocks.stopLeftovers.mock.calls[0]![1]).toBeGreaterThanOrEqual(killedAt)

        mocks.spawnHappyCLI.mockClear()
        const restarted = start('own')
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()
        expect(mocks.reportExit).not.toHaveBeenCalled()
        expect(recordedPids()).toContain(child.pid)

        finish(true)
        await restarted
        expect(mocks.reportExit).toHaveBeenCalledExactlyOnceWith({ sid: 'own', pid: child.pid, processStartMarker: 'generation', killed: true })
        expect(recordedPids()).not.toContain(child.pid)
    })

    it('is noticed by the heartbeat if an earlier runner started it', async () => {
        const testedAt = Date.now()
        await vi.waitFor(() => expect(records()[0]!.aliveAt).toBeGreaterThan(testedAt))
        const killedAt = Date.now()
        dead.add(PID_RECOVERED)
        await vi.waitFor(() => expect(mocks.reportExit).toHaveBeenCalledExactlyOnceWith(
            { sid: 'recovered', pid: PID_RECOVERED, processStartMarker: 'generation', killed: true }
        ))
        const [pid, aliveAt] = mocks.stopLeftovers.mock.calls[0]!
        expect(pid).toBe(PID_RECOVERED)
        expect(aliveAt).toBeLessThanOrEqual(killedAt)
        expect(aliveAt).toBeGreaterThan(testedAt)
    })

    it('is not reported as killed if something of it may still be running', async () => {
        mocks.stopLeftovers.mockResolvedValue(false)
        const child = await start('left')
        child.emit('exit', null, 'SIGKILL')
        await vi.waitFor(() => expect(mocks.reportExit).toHaveBeenCalledExactlyOnceWith({ sid: 'left', pid: child.pid, processStartMarker: 'generation' }))
    })

    it('differs from one that exits by itself or that the runner stops', async () => {
        const crashed = await start('crashed')
        crashed.emit('exit', 1, null)
        expect(mocks.reportExit).toHaveBeenCalledExactlyOnceWith({ sid: 'crashed', pid: crashed.pid, processStartMarker: 'generation' })

        const archived = await start('archived')
        await expect(handlers.stopSession('archived')).resolves.toBe('stopped')
        archived.emit('exit', null, 'SIGTERM')
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(mocks.reportExit).toHaveBeenCalledOnce()
        expect(mocks.stopLeftovers).not.toHaveBeenCalled()
    })
})
