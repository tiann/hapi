import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WindowsProcessTable } from '@/utils/windowsProcessStop'
import type { startRunnerControlServer } from './controlServer'

const mocks = vi.hoisted(() => ({
    controlServer: vi.fn(),
    isWindows: vi.fn(() => false),
    isProcessAlive: vi.fn<(pid: number) => boolean>(),
    startMarker: vi.fn<(pid: number) => string | null>(),
    windowsTable: vi.fn<(timeout?: number, pids?: number[]) => Promise<WindowsProcessTable | null>>(),
    spawnHappyCLI: vi.fn(),
    reportChildExit: vi.fn(),
}))

vi.mock('./controlServer', () => ({ startRunnerControlServer: mocks.controlServer }))
vi.mock('./controlClient', () => ({
    isRunnerRunningCurrentlyInstalledHappyVersion: async () => false,
    stopRunner: async () => {},
    getInstalledCliMtimeMs: () => undefined,
    waitForRunnerHandoff: async () => false,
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
vi.mock('@/utils/process', async importOriginal => ({
    ...await importOriginal<typeof import('@/utils/process')>(),
    isWindows: mocks.isWindows,
    isProcessAlive: mocks.isProcessAlive,
    getProcessStartMarker: mocks.startMarker,
    getProcessThreadGroupId: () => null,
}))
vi.mock('@/utils/windowsProcessStop', async importOriginal => ({
    ...await importOriginal<typeof import('@/utils/windowsProcessStop')>(),
    readWindowsProcessTable: mocks.windowsTable,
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
                reportSessionChildExited: mocks.reportChildExit,
            }),
        }),
    },
}))

import { configuration } from '@/configuration'
import { startRunner } from './run'

type RunnerHandlers = Parameters<typeof startRunnerControlServer>[0]

const HEARTBEAT_MS = 3_600_000
const OLD_PIDS = { gone: 5001, twice: 5002, reused: 5003, alive: 5004, windows: 5005, pruned: 5006, failing: 5007, samePid: 5008 }
type SessionId = keyof typeof OLD_PIDS

describe('process of an earlier runner that ends without an exit event', () => {
    let handlers: RunnerHandlers
    let runnerPromise: Promise<void>
    let heartbeat: () => Promise<void>
    let home: string
    let nextPid = 6000
    const stopped = new Error('runner stopped')

    const start = (sessionId: SessionId) => handlers.spawnSession({ directory: home, agent: 'codex', existingSessionId: sessionId })
    const endProcessOf = (sessionId: SessionId) => mocks.isProcessAlive.mockImplementation(pid => pid !== OLD_PIDS[sessionId])

    beforeAll(async () => {
        home = mkdtempSync(join(tmpdir(), 'hapi-unnoticed-exit-'))
        mocks.controlServer.mockImplementation(async (captured: RunnerHandlers) => {
            handlers = captured
            return { port: 0, stop: async () => {} }
        })
        mocks.isProcessAlive.mockReturnValue(true)
        mocks.startMarker.mockReturnValue('generation')
        vi.spyOn(process, 'on').mockReturnValue(process)
        vi.spyOn(process, 'exit').mockImplementation(() => { throw stopped })
        vi.stubEnv('HAPI_RUNNER_HANDOFF_FROM_PID', '')
        vi.stubEnv('HAPI_RUNNER_HEARTBEAT_INTERVAL', String(HEARTBEAT_MS))
        vi.stubEnv('HAPI_DISABLE_VERSION_HANDOFF', '1')
        Object.defineProperty(configuration, 'runnerStateFile', { value: join(home, 'runner.json'), configurable: true })
        writeFileSync(`${configuration.runnerStateFile}.resume-processes.json`, JSON.stringify(
            Object.entries(OLD_PIDS).map(([sessionId, pid]) => ({
                requestedSessionId: sessionId, confirmedSessionId: sessionId, pid, processStartMarker: 'generation', flavor: 'codex',
            }))))
        const intervals = vi.spyOn(globalThis, 'setInterval')
        runnerPromise = startRunner()
        heartbeat = await vi.waitFor(() => {
            const call = intervals.mock.calls.find(([, ms]) => ms === HEARTBEAT_MS)
            expect(call).toBeDefined()
            return call![0] as unknown as () => Promise<void>
        })
        intervals.mockRestore()
    })

    afterAll(async () => {
        handlers.requestShutdown()
        await expect(runnerPromise).rejects.toBe(stopped)
        vi.restoreAllMocks()
        vi.unstubAllEnvs()
        rmSync(home, { recursive: true, force: true })
    })

    beforeEach(() => {
        vi.clearAllMocks()
        mocks.windowsTable.mockReset()
        mocks.isWindows.mockReturnValue(false)
        mocks.isProcessAlive.mockReturnValue(true)
        mocks.startMarker.mockReturnValue('generation')
        mocks.spawnHappyCLI.mockImplementation((args: string[]) => {
            const pid = nextPid++
            const sessionId = args[args.indexOf('--existing-session-id') + 1]
            // By then, the runner waits for the new process to report itself.
            setImmediate(() => handlers.onHappySessionWebhook(sessionId, {
                path: home, host: 'localhost', machineId: 'machine', hostPid: pid, startedBy: 'runner', lifecycleState: 'running',
            } as never))
            return Object.assign(new EventEmitter(), { pid })
        })
    })

    it('starts a new process, after the hub was told about the end of the old one', async () => {
        endProcessOf('gone')
        await expect(start('gone')).resolves.toEqual({ type: 'success', sessionId: 'gone' })
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
        expect(mocks.reportChildExit).toHaveBeenCalledExactlyOnceWith({ sid: 'gone', pid: OLD_PIDS.gone, processStartMarker: 'generation' })
        expect(mocks.reportChildExit.mock.invocationCallOrder[0]).toBeLessThan(mocks.spawnHappyCLI.mock.invocationCallOrder[0])
    })

    it('starts only one new process for requests at the same time and later ones', async () => {
        endProcessOf('twice')
        await Promise.all([start('twice'), start('twice')])
        await start('twice')
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
    })

    it('starts a new process when the PID belongs to another one now', async () => {
        mocks.startMarker.mockReturnValue('another generation')
        await start('reused')
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
    })

    it('starts no second process next to one that is alive or cannot be identified', async () => {
        await expect(start('alive')).resolves.toEqual({ type: 'success', sessionId: 'alive' })
        mocks.startMarker.mockReturnValue(null)
        await expect(start('alive')).resolves.toEqual({ type: 'success', sessionId: 'alive' })
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()
    })

    it('takes a failed query on Windows as no proof', async () => {
        mocks.isWindows.mockReturnValue(true)
        mocks.windowsTable.mockResolvedValue(null)
        await start('windows')
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()

        mocks.windowsTable.mockResolvedValue(new Map())
        await start('windows')
        expect(mocks.windowsTable).toHaveBeenLastCalledWith(expect.any(Number), [OLD_PIDS.windows])
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
    })

    it('gives requests during a start the result of that start', async () => {
        const laterQueries = Promise.withResolvers<WindowsProcessTable>()
        mocks.isWindows.mockReturnValue(true)
        mocks.windowsTable.mockResolvedValueOnce(new Map()).mockReturnValue(laterQueries.promise)
        const child = Object.assign(new EventEmitter(), { pid: nextPid++ })
        mocks.spawnHappyCLI.mockReturnValue(child)

        const requests = [start('failing'), start('failing')]
        await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalled())
        requests.push(start('failing'))
        child.emit('exit', 1, null)
        const result = await requests[0]
        laterQueries.resolve(new Map())

        expect(result.type).toBe('error')
        await expect(Promise.all(requests)).resolves.toEqual([result, result, result])
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
    })

    it('is noticed by the heartbeat without a start', async () => {
        endProcessOf('pruned')
        await heartbeat()
        expect(mocks.reportChildExit).toHaveBeenCalledExactlyOnceWith({ sid: 'pruned', pid: OLD_PIDS.pruned, processStartMarker: 'generation' })
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()
    })

    it('leaves a new process alone that got the PID while the heartbeat waited for Windows', async () => {
        const heartbeatQuery = Promise.withResolvers<WindowsProcessTable>()
        mocks.isWindows.mockReturnValue(true)
        mocks.windowsTable.mockReturnValueOnce(heartbeatQuery.promise).mockResolvedValue(new Map())
        const pruning = heartbeat()
        const listed = mocks.windowsTable.mock.lastCall![1]!.filter(pid => pid !== OLD_PIDS.samePid)

        nextPid = OLD_PIDS.samePid
        await start('samePid')
        heartbeatQuery.resolve(new Map(listed.map(pid => [pid, { parentPid: 1, marker: 'generation', name: '', commandLine: '' }])))
        await pruning

        expect(mocks.reportChildExit).toHaveBeenCalledTimes(1)
        await start('samePid')
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
    })
})
