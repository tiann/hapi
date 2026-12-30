import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiMachineClient } from '@/api/apiMachine'
import type { getProcessStartMarker, LeftoverProcess, Moment, probeLeftoverProcesses, stopLeftoverProcesses } from '@/utils/process'
import type { startRunnerControlServer } from './controlServer'

const mocks = vi.hoisted(() => ({
    controlServer: vi.fn(),
    spawnHappyCLI: vi.fn(),
    reportExit: vi.fn(),
    reportExitUntilConfirmed: vi.fn<ApiMachineClient['reportExitUntilConfirmed']>(),
    startMarker: vi.fn<typeof getProcessStartMarker>(() => 'generation'),
    stopLeftovers: vi.fn<typeof stopLeftoverProcesses>(),
    probeLeftovers: vi.fn<typeof probeLeftoverProcesses>(),
    isWindows: vi.fn(),
}))
const dead = vi.hoisted(() => new Set<number>())
const zombies = vi.hoisted(() => new Set<number>())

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
    isWindows: mocks.isWindows,
    isProcessAlive: (pid: number) => !dead.has(pid),
    isZombie: (pid: number) => zombies.has(pid),
    probeProcessLiveness: (pid: number) => dead.has(pid) ? 'exited' : 'alive',
    getProcessStartMarker: mocks.startMarker,
    getProcessThreadGroupId: () => null,
    killProcessTreeByPid: async () => true,
    killProcessByChildProcess: async () => true,
    stopLeftoverProcesses: mocks.stopLeftovers,
    probeLeftoverProcesses: mocks.probeLeftovers,
}))
vi.mock('@/utils/windowsProcessStop', async importOriginal => ({
    ...await importOriginal<typeof import('@/utils/windowsProcessStop')>(),
    readWindowsProcessTable: async (_timeoutMs: number, pids: number[]) => new Map(pids.map((pid) => [pid, { marker: mocks.startMarker(pid) }])),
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
const PID_REUSED = 5001
const PID_CLOCK_SET = 5002
const PID_ZOMBIE = 5003

describe('a session process that is killed', () => {
    const stopped = new Error('process.exit')
    let handlers: Parameters<typeof startRunnerControlServer>[0]
    let runner: Promise<void>
    let home: string
    let recordsFile: string
    let nextPid = 6000
    const records = () => JSON.parse(readFileSync(recordsFile, 'utf8')) as Array<{ pid: number; lastSeen?: Moment; exited?: true }>
    const recordedPids = () => records().map(({ pid }) => pid)

    beforeAll(async () => {
        home = mkdtempSync(join(tmpdir(), 'hapi-killed-child-'))
        Object.defineProperty(configuration, 'runnerStateFile', { value: join(home, 'runner.json'), configurable: true })
        recordsFile = `${configuration.runnerStateFile}.resume-processes.json`
        writeFileSync(recordsFile, JSON.stringify([
            { requestedSessionId: 'recovered', confirmedSessionId: 'recovered', pid: PID_RECOVERED, processStartMarker: 'generation' },
            { requestedSessionId: 'reused', confirmedSessionId: 'reused', pid: PID_REUSED, processStartMarker: 'generation' },
            { requestedSessionId: 'clock set', confirmedSessionId: 'clock set', pid: PID_CLOCK_SET, processStartMarker: 'generation' },
            { requestedSessionId: 'zombie', confirmedSessionId: 'zombie', pid: PID_ZOMBIE, processStartMarker: 'generation' },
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
        mocks.startMarker.mockReturnValue('generation')
        mocks.stopLeftovers.mockResolvedValue(true)
        mocks.probeLeftovers.mockReturnValue('left')
        mocks.isWindows.mockReturnValue(false)
        mocks.reportExitUntilConfirmed.mockResolvedValue(undefined)
    })

    async function start(sessionId: string) {
        const child = Object.assign(new EventEmitter(), { pid: nextPid++ })
        mocks.spawnHappyCLI.mockReturnValue(child)
        const spawned = handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: sessionId })
        await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveReturnedWith(child))
        handlers.onHappySessionWebhook(sessionId, { path: home, host: 'localhost', machineId: 'machine', hostPid: child.pid, startedBy: 'runner' })
        await expect(spawned).resolves.toEqual({ type: 'success', sessionId })
        return child
    }

    const killNotice = (sid: string, pid: number) => ({
        sid, pid, processStartMarker: 'generation', time: expect.any(Number), killed: true
    })

    it('is reported once nothing that it started is running any more, and only then started again', async () => {
        let finish!: (isGone: boolean) => void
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
        expect(mocks.stopLeftovers).toHaveBeenCalledExactlyOnceWith(child.pid, expect.objectContaining({ sessionIds: ['own'] }), expect.anything())
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()
        expect(mocks.reportExitUntilConfirmed).not.toHaveBeenCalled()

        finish(true)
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

    it('was alive when the runner last looked, not when it noticed the kill', async () => {
        const child = await start('watched')
        const lookedAt: number[] = []
        mocks.startMarker.mockImplementation((pid) => {
            if (pid === child.pid) lookedAt.push(Date.now())
            // Its PID may have a new owner by the time the answer is there.
            for (const askedAt = Date.now(); Date.now() === askedAt;);
            return 'generation'
        })
        await vi.waitFor(() => expect(lookedAt.length).toBeGreaterThan(1))
        child.emit('exit', null, 'SIGKILL')
        const lastSeen = records().find(({ pid }) => pid === child.pid)!.lastSeen!
        expect(lastSeen.time).toBeLessThanOrEqual(lookedAt.at(-1)!)
        expect(lastSeen.time).toBeGreaterThan(lookedAt[0]!)
        await vi.waitFor(() => expect(mocks.stopLeftovers).toHaveBeenCalled())
        expect(mocks.stopLeftovers.mock.calls[0]![1].lastSeen).toEqual(lastSeen)
    })

    it.each([
        { sessionId: 'recovered', pid: PID_RECOVERED, processes: dead },
        // As in a container whose first process does not collect the others.
        { sessionId: 'zombie', pid: PID_ZOMBIE, processes: zombies }
    ])('is noticed by the heartbeat if an earlier runner started it ($sessionId)', async ({ sessionId, pid, processes }) => {
        const testedAt = Date.now()
        await vi.waitFor(() => expect(records().find((record) => record.pid === pid)!.lastSeen!.time).toBeGreaterThan(testedAt))
        const killedAt = Date.now()
        processes.add(pid)
        await vi.waitFor(() => expect(mocks.reportExitUntilConfirmed).toHaveBeenCalledExactlyOnceWith(killNotice(sessionId, pid)))
        const [stoppedPid, { lastSeen }] = mocks.stopLeftovers.mock.calls[0]!
        expect(stoppedPid).toBe(pid)
        expect(lastSeen!.time).toBeLessThanOrEqual(killedAt)
        expect(lastSeen!.time).toBeGreaterThan(testedAt)
    })

    it('is not assumed because a child of this runner has ended, before it is known how', async () => {
        const child = await start('not collected yet')
        zombies.add(child.pid)
        await new Promise((resolve) => setTimeout(resolve, 60))
        expect(mocks.stopLeftovers).not.toHaveBeenCalled()
        child.emit('exit', 1, null)
        expect(mocks.reportExit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sid: 'not collected yet' }))
        expect(mocks.reportExitUntilConfirmed).not.toHaveBeenCalled()
    })

    it('is not assumed on Linux because a start time has changed, which happens whenever the clock is set', async () => {
        const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
        expect(recordedPids()).toContain(PID_CLOCK_SET)
        mocks.startMarker.mockImplementation((pid) => pid === PID_CLOCK_SET ? 'another generation' : 'generation')
        await vi.waitFor(() => expect(recordedPids()).not.toContain(PID_CLOCK_SET))
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(mocks.stopLeftovers).not.toHaveBeenCalled()
        expect(mocks.reportExitUntilConfirmed).not.toHaveBeenCalled()
        platform.mockRestore()
    })

    it('stays closed on Windows until its agent is gone, although another process has its PID by now', async () => {
        const isRecorded = (state: object) => expect(records()).toContainEqual(expect.objectContaining({ pid: PID_REUSED, ...state }))
        isRecorded({})
        const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
        mocks.isWindows.mockReturnValue(true)
        mocks.stopLeftovers.mockResolvedValue(false)
        mocks.startMarker.mockImplementation((pid) => pid === PID_REUSED ? 'another generation' : 'generation')
        await vi.waitFor(() => isRecorded({ killed: true }))
        await expect(handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'reused' })).resolves.toMatchObject({ type: 'error' })
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()
        expect(mocks.reportExitUntilConfirmed).not.toHaveBeenCalled()

        mocks.stopLeftovers.mockResolvedValue(true)
        await vi.waitFor(() => expect(mocks.reportExitUntilConfirmed).toHaveBeenCalledExactlyOnceWith(killNotice('reused', PID_REUSED)))
        platform.mockRestore()
    })

    it('is neither reported nor started again until its agent is known to be gone', async () => {
        mocks.stopLeftovers.mockResolvedValue(false)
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

        mocks.stopLeftovers.mockResolvedValue(true)
        await vi.waitFor(() => expect(mocks.reportExitUntilConfirmed).toHaveBeenCalledExactlyOnceWith(killNotice('stuck', child.pid)))
        await start('stuck')
        expect(mocks.reportExit).not.toHaveBeenCalled()
    })

    it('stays closed until everything that was found is gone', async () => {
        const found: LeftoverProcess[] = [[123, 1000], [456, 2000]]
        mocks.stopLeftovers.mockImplementation(async (_pid, _child, leftovers) => {
            leftovers.write(found)
            return false
        })
        const child = await start('commands left')
        child.emit('exit', null, 'SIGKILL')
        await expect(handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'commands left' })).resolves.toMatchObject({
            type: 'error',
            errorMessage: expect.stringContaining('End PID 123, 456, then try again')
        })
        expect(records()).toContainEqual(expect.objectContaining({ pid: child.pid, killed: true }))
        expect(mocks.stopLeftovers.mock.lastCall![2].read()).toEqual(found)

        mocks.stopLeftovers.mockResolvedValue(true)
        await vi.waitFor(() => expect(mocks.reportExitUntilConfirmed).toHaveBeenCalledOnce())
    })

    it('is handled in the same way if its start marker could not be read', async () => {
        mocks.startMarker.mockReturnValue(null)
        mocks.stopLeftovers.mockResolvedValue(false)
        const child = await start('unmarked')
        expect(recordedPids()).not.toContain(child.pid)
        child.emit('exit', null, 'SIGKILL')
        await expect(handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'unmarked' })).resolves.toMatchObject({ type: 'error' })
        expect(records()).toContainEqual(expect.objectContaining({ pid: child.pid, requestedSessionId: 'unmarked', killed: true }))
        expect(mocks.stopLeftovers.mock.calls[0]![1].lastSeen).toBeUndefined()

        mocks.startMarker.mockReturnValue('generation')
        mocks.stopLeftovers.mockResolvedValue(true)
        await vi.waitFor(() => expect(mocks.reportExitUntilConfirmed).toHaveBeenCalledExactlyOnceWith({
            sid: 'unmarked', pid: child.pid, time: expect.any(Number), killed: true
        }))
        expect(mocks.reportExit).not.toHaveBeenCalled()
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

    it('may be one on Windows, too, that exits with a code but leaves processes running', async () => {
        const killed = await start('killed on Windows')
        const finished = await start('finished on Windows')
        mocks.isWindows.mockReturnValue(true)
        mocks.stopLeftovers.mockResolvedValue(false)
        mocks.probeLeftovers.mockImplementation((pid) => pid === killed.pid ? 'left' : 'none')
        killed.emit('exit', 1, null)
        finished.emit('exit', 1, null)
        expect(mocks.reportExit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sid: 'finished on Windows' }))
        await expect(handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'killed on Windows' })).resolves.toMatchObject({
            type: 'error',
            errorMessage: expect.stringContaining(`End what PID ${killed.pid} started`)
        })

        mocks.stopLeftovers.mockResolvedValue(true)
        await vi.waitFor(() => expect(mocks.reportExitUntilConfirmed).toHaveBeenCalledExactlyOnceWith(killNotice('killed on Windows', killed.pid)))
    })
})
