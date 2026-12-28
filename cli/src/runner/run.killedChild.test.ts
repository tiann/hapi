import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiMachineClient } from '@/api/apiMachine'
import type { LeftoverState, stopLeftoverProcesses } from '@/utils/process'
import type { startRunnerControlServer } from './controlServer'

const mocks = vi.hoisted(() => ({
    controlServer: vi.fn(),
    spawnHappyCLI: vi.fn(),
    reportExit: vi.fn(),
    reportExitUntilConfirmed: vi.fn<ApiMachineClient['reportExitUntilConfirmed']>(),
    stopLeftovers: vi.fn<typeof stopLeftoverProcesses>(),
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
                reportExitUntilConfirmed: mocks.reportExitUntilConfirmed,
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
    const records = () => JSON.parse(readFileSync(recordsFile, 'utf8')) as Array<{ pid: number; aliveAt?: number; exited?: true }>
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
        mocks.stopLeftovers.mockResolvedValue('none')
        mocks.reportExitUntilConfirmed.mockResolvedValue(undefined)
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

    const killNotice = (sid: string, pid: number) => ({
        sid, pid, processStartMarker: 'generation', time: expect.any(Number), killed: true
    })

    it('is reported once nothing that it started is running any more, and only then started again', async () => {
        let finish!: (state: LeftoverState) => void
        mocks.stopLeftovers.mockReturnValue(new Promise((resolve) => { finish = resolve }))
        let confirm!: () => void
        mocks.reportExitUntilConfirmed.mockReturnValue(new Promise((resolve) => { confirm = resolve }))
        const child = await start('own')
        const killedAt = Date.now()
        child.emit('exit', null, 'SIGKILL')
        const killedBy = Date.now()

        mocks.spawnHappyCLI.mockClear()
        const restarted = start('own')
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(mocks.stopLeftovers).toHaveBeenCalledExactlyOnceWith(child.pid, { aliveAt: expect.any(Number), sessionIds: ['own'] })
        expect(mocks.stopLeftovers.mock.calls[0]![1].aliveAt).toBeLessThanOrEqual(killedBy)
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()
        expect(mocks.reportExitUntilConfirmed).not.toHaveBeenCalled()

        finish('none')
        await restarted
        expect(mocks.reportExitUntilConfirmed).toHaveBeenCalledExactlyOnceWith(killNotice('own', child.pid))
        const { time } = mocks.reportExitUntilConfirmed.mock.calls[0]![0]
        expect(time).toBeGreaterThanOrEqual(killedAt)
        expect(time).toBeLessThanOrEqual(killedBy)
        expect(records()).toContainEqual(expect.objectContaining({ pid: child.pid, exited: true }))

        confirm()
        await vi.waitFor(() => expect(recordedPids()).not.toContain(child.pid))
        expect(mocks.reportExit).not.toHaveBeenCalled()
    })

    it('is noticed by the heartbeat if an earlier runner started it', async () => {
        const testedAt = Date.now()
        await vi.waitFor(() => expect(records()[0]!.aliveAt).toBeGreaterThan(testedAt))
        const killedAt = Date.now()
        dead.add(PID_RECOVERED)
        await vi.waitFor(() => expect(mocks.reportExitUntilConfirmed).toHaveBeenCalledExactlyOnceWith(killNotice('recovered', PID_RECOVERED)))
        const [pid, { aliveAt }] = mocks.stopLeftovers.mock.calls[0]!
        expect(pid).toBe(PID_RECOVERED)
        expect(aliveAt).toBeLessThanOrEqual(killedAt)
        expect(aliveAt).toBeGreaterThan(testedAt)
    })

    it('is neither reported nor started again until its agent could be stopped', async () => {
        mocks.stopLeftovers.mockResolvedValue('running')
        const child = await start('stuck')
        child.emit('exit', null, 'SIGKILL')
        mocks.spawnHappyCLI.mockClear()
        await expect(handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'stuck' })).resolves.toEqual({
            type: 'error',
            errorMessage: expect.stringContaining(`End process group ${child.pid}`),
            childStarted: false
        })
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()
        expect(records()).toContainEqual(expect.objectContaining({ pid: child.pid }))
        expect(records()).not.toContainEqual(expect.objectContaining({ pid: child.pid, exited: true }))
        expect(mocks.reportExitUntilConfirmed).not.toHaveBeenCalled()
        await start('another')

        mocks.stopLeftovers.mockResolvedValue('none')
        await vi.waitFor(() => expect(mocks.reportExitUntilConfirmed).toHaveBeenCalledExactlyOnceWith(killNotice('stuck', child.pid)))
        await start('stuck')
        expect(mocks.reportExit).not.toHaveBeenCalled()
    })

    it('is not reported as killed if what it left may belong to another process', async () => {
        mocks.stopLeftovers.mockResolvedValue('unknown')
        const child = await start('left')
        child.emit('exit', null, 'SIGKILL')
        await vi.waitFor(() => expect(mocks.reportExit).toHaveBeenCalledExactlyOnceWith({ sid: 'left', pid: child.pid, processStartMarker: 'generation' }))
        expect(mocks.reportExitUntilConfirmed).not.toHaveBeenCalled()
        expect(recordedPids()).not.toContain(child.pid)
        await start('left')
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
