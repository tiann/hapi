import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WindowsProcessTable } from '@/utils/windowsProcessStop'
import type { startRunnerControlServer } from './controlServer'

const mocks = vi.hoisted(() => ({
    controlServer: vi.fn(),
    isWindows: vi.fn(() => false),
    isProcessAlive: vi.fn<(pid: number) => boolean>(),
    startMarker: vi.fn<(pid: number) => string | null>(),
    windowsTable: vi.fn<(timeout?: number, pids?: number[]) => Promise<WindowsProcessTable | null>>(),
    killTree: vi.fn<() => Promise<boolean>>(),
    readRuntimes: vi.fn<() => Promise<[]>>(async () => []),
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
    killProcess: mocks.killTree,
    killProcessByChildProcess: mocks.killTree,
    killProcessTreeByPid: mocks.killTree,
}))
vi.mock('@/utils/windowsProcessStop', async importOriginal => ({
    ...await importOriginal<typeof import('@/utils/windowsProcessStop')>(),
    readWindowsProcessTable: mocks.windowsTable,
}))
vi.mock('@/codex/shared/registry', async importOriginal => ({
    ...await importOriginal<typeof import('@/codex/shared/registry')>(),
    readRuntimes: mocks.readRuntimes,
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
const OLD_PIDS = {
    gone: 5001, twice: 5002, reused: 5003, handedOver: 5004, alive: 5005,
    windows: 5006, failing: 5007, overtaken: 5008, pruned: 5009, samePid: 5010, toTerminal: 5011, lateReport: 5012,
    stopped: 5013, shared: 5014, opening: 5015, replaced: 5016, remarked: 5017, archived: 5018,
    pruning: 5019, stopping: 5020, onRecord: 5021, ended: 5022,
}
type SessionId = keyof typeof OLD_PIDS

const processTable = (pids: number[]): WindowsProcessTable =>
    new Map(pids.map(pid => [pid, { parentPid: 1, marker: 'generation', name: '', commandLine: '' }]))

describe('process of an earlier runner that ends without an exit event', () => {
    let handlers: RunnerHandlers
    let runnerPromise: Promise<void>
    let heartbeat: () => Promise<void>
    let home: string
    let nextPid = 6000
    const stopped = new Error('runner stopped')

    const start = (sessionId: string, agent: 'codex' | 'claude' = 'codex') =>
        handlers.spawnSession({ directory: home, agent, existingSessionId: sessionId })
    const report = (sessionId: string, pid: number, startedBy: 'runner' | 'terminal', more = {}) => handlers.onHappySessionWebhook(sessionId, {
        path: home, host: 'localhost', machineId: 'machine', hostPid: pid, startedBy, flavor: 'codex', lifecycleState: 'running', ...more,
    } as never)
    const createChild = (pid = nextPid++) => Object.assign(new EventEmitter(), { pid })
    const createReportingChild = (args: string[], pid?: number) => {
        const child = createChild(pid)
        // By then, the runner waits for the new process to report itself.
        setImmediate(() => report(args[args.indexOf('--existing-session-id') + 1], child.pid, 'runner'))
        return child
    }
    // During a stop, a new process gets the PID.
    const replaceDuringStop = async (sessionId: SessionId, waiting: () => void, goOn: () => void) => {
        const pid = OLD_PIDS[sessionId]
        const stop = handlers.stopSession(sessionId)
        await vi.waitFor(waiting)
        mocks.startMarker.mockImplementation(other => other === pid ? 'another generation' : 'generation')
        mocks.spawnHappyCLI.mockImplementationOnce((args: string[]) => createReportingChild(args, pid))
        const result = await start(`after ${sessionId}`)
        goOn()
        const stopResult = await stop

        await expect(start(`after ${sessionId}`)).resolves.toEqual(result)
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
        expect(handlers.getChildren()).toContainEqual(expect.objectContaining({ happySessionId: `after ${sessionId}`, pid }))
        expect(mocks.reportChildExit).not.toHaveBeenCalled()
        return stopResult
    }
    const replaceDuringKill = (sessionId: SessionId) => {
        const kill = Promise.withResolvers<boolean>()
        mocks.killTree.mockReturnValue(kill.promise)
        // The Windows helper needs the marker to leave a new process alone.
        return replaceDuringStop(sessionId, () => expect(mocks.killTree.mock.lastCall?.at(-1)).toBe('generation'), () => kill.resolve(true))
    }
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
        vi.stubEnv('HAPI_RUNNER_WEBHOOK_TIMEOUT_MS', '')
        mocks.isWindows.mockReturnValue(false)
        mocks.isProcessAlive.mockReturnValue(true)
        mocks.startMarker.mockReturnValue('generation')
        mocks.spawnHappyCLI.mockImplementation((args: string[]) => createReportingChild(args))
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

    it('starts a new process when the PID belongs to the new process of another session', async () => {
        mocks.spawnHappyCLI.mockImplementationOnce((args: string[]) => createReportingChild(args, OLD_PIDS.handedOver))
        await start('other')
        expect(mocks.reportChildExit).toHaveBeenCalledExactlyOnceWith({ sid: 'handedOver', pid: OLD_PIDS.handedOver, processStartMarker: 'generation' })

        await start('handedOver')
        await start('other')
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(2)
    })

    it('starts no second process next to one that is alive', async () => {
        await expect(start('alive')).resolves.toEqual({ type: 'success', sessionId: 'alive' })
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()
    })

    it('says that nothing was started when the process cannot be identified', async () => {
        mocks.startMarker.mockReturnValue(null)
        await expect(start('alive')).resolves.toEqual({ type: 'error', errorMessage: expect.any(String), childStarted: false })
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()
    })

    it('keeps the old result for a repeated start of a new session, which the hub would delete otherwise', async () => {
        mocks.startMarker.mockReturnValue(null)
        await expect(handlers.spawnSession({ directory: home, agent: 'codex', reservedSessionId: 'alive' }))
            .resolves.toEqual({ type: 'success', sessionId: 'alive' })
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()
    })

    it('ignores a terminal session under the PID of an old process until the end of that one was noticed', async () => {
        const pid = OLD_PIDS.toTerminal
        report('terminal', pid, 'terminal')
        await expect(start('toTerminal')).resolves.toEqual({ type: 'success', sessionId: 'toTerminal' })
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()

        mocks.startMarker.mockImplementation(other => other === pid ? 'another generation' : 'generation')
        report('terminal', pid, 'terminal')
        expect(handlers.getChildren()).not.toContainEqual(expect.objectContaining({ pid }))
        await start('toTerminal')
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)

        report('terminal', pid, 'terminal')
        await heartbeat()
        expect(handlers.getChildren()).toContainEqual(expect.objectContaining({ happySessionId: 'terminal', pid }))
        expect(mocks.reportChildExit).not.toHaveBeenCalled()
    })

    it('still lists all sessions of a process that was started in a terminal', async () => {
        const pid = 7003
        report('first', pid, 'terminal', { capabilities: { concurrentClients: true } })
        report('second', pid, 'terminal', { capabilities: { concurrentClients: true } })
        expect(handlers.getChildren().filter(child => child.pid === pid).map(child => child.happySessionId)).toEqual(['first', 'second'])
    })

    it('takes a failed query on Windows as no proof', async () => {
        mocks.isWindows.mockReturnValue(true)
        mocks.windowsTable.mockResolvedValue(null)
        await expect(start('windows')).resolves.toMatchObject({ type: 'error', childStarted: false })
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()

        mocks.windowsTable.mockResolvedValue(new Map())
        await expect(start('windows')).resolves.toEqual({ type: 'success', sessionId: 'windows' })
        expect(mocks.windowsTable).toHaveBeenLastCalledWith(expect.any(Number), [OLD_PIDS.windows])
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)

        // The new process sends an exit event, so it needs no query.
        await start('windows')
        expect(mocks.windowsTable).toHaveBeenCalledTimes(2)
    })

    it('gives requests during a start the result of that start', async () => {
        const laterQueries = Promise.withResolvers<WindowsProcessTable>()
        mocks.isWindows.mockReturnValue(true)
        mocks.windowsTable.mockResolvedValueOnce(new Map()).mockReturnValue(laterQueries.promise)
        const child = createChild()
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

    it('starts only one new process when the heartbeat notices the end during a request', async () => {
        const firstQuery = Promise.withResolvers<WindowsProcessTable>()
        mocks.isWindows.mockReturnValue(true)
        mocks.windowsTable.mockReturnValueOnce(firstQuery.promise)
            .mockImplementationOnce(async (_timeout, pids) => processTable(pids!.filter(pid => pid !== OLD_PIDS.overtaken)))
        mocks.spawnHappyCLI.mockImplementation(() => {
            const child = createChild()
            setImmediate(() => child.emit('exit', 1, null))
            return child
        })

        const first = start('overtaken')
        await heartbeat()
        const second = start('overtaken')
        await Promise.race([second, sleep(50)]) // Time for a process of its own to start and end.
        firstQuery.resolve(new Map())

        await expect(second).resolves.toEqual(await first)
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
    })

    it('is noticed by the heartbeat without a start', async () => {
        endProcessOf('pruned')
        await heartbeat()
        expect(mocks.reportChildExit).toHaveBeenCalledExactlyOnceWith({ sid: 'pruned', pid: OLD_PIDS.pruned, processStartMarker: 'generation' })
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()
    })

    it('starts new processes for a session that was opened in the old one later, and for its first one', async () => {
        report('opened later', OLD_PIDS.shared, 'runner', { hostStartMarker: 'generation', capabilities: { concurrentClients: true } })
        await heartbeat()
        await start('opened later')
        await start('shared')
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()

        endProcessOf('shared')
        await expect(start('opened later')).resolves.toEqual({ type: 'success', sessionId: 'opened later' })
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
        expect(mocks.reportChildExit.mock.calls.map(([notice]) => notice.sid).sort()).toEqual(['opened later', 'shared'])
        expect(mocks.reportChildExit.mock.invocationCallOrder[1]).toBeLessThan(mocks.spawnHappyCLI.mock.invocationCallOrder[0])

        await start('shared')
        await start('opened later')
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(2)
    })

    it('starts a new process for a session that is only known from its own report', async () => {
        const pid = 7001
        report('reported', pid, 'runner', { hostStartMarker: 'generation' })
        await heartbeat()
        await start('reported')
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()

        mocks.isProcessAlive.mockImplementation(other => other !== pid)
        await heartbeat()
        await start('reported')
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
    })

    it('starts a new process for a session that is only known from its own report when a new one has the PID', async () => {
        const pid = 7002
        report('reported before', pid, 'runner', { hostStartMarker: 'generation' })
        await heartbeat()
        mocks.startMarker.mockImplementation(other => other === pid ? 'another generation' : 'generation')
        mocks.spawnHappyCLI.mockImplementationOnce(() => {
            setImmediate(() => report('without an ID', pid, 'runner'))
            return createChild(pid)
        })
        await expect(handlers.spawnSession({ directory: home })).resolves.toEqual({ type: 'success', sessionId: 'without an ID' })
        expect(mocks.reportChildExit).toHaveBeenCalledExactlyOnceWith({ sid: 'reported before', pid, processStartMarker: 'generation' })

        await start('reported before')
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(2)
        await heartbeat()
        expect(handlers.getChildren()).toContainEqual(expect.objectContaining({ happySessionId: 'without an ID', pid }))
    })

    it('starts a new process when the old one opens another session and ends while a request waits for Windows', async () => {
        const query = Promise.withResolvers<WindowsProcessTable>()
        mocks.isWindows.mockReturnValue(true)
        mocks.windowsTable.mockReturnValueOnce(query.promise)
        const request = start('opening')
        report('opened during the query', OLD_PIDS.opening, 'runner', { hostStartMarker: 'generation', capabilities: { concurrentClients: true } })
        query.resolve(new Map())

        await expect(request).resolves.toEqual({ type: 'success', sessionId: 'opening' })
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
        expect(mocks.reportChildExit.mock.calls.map(([notice]) => notice.sid).sort()).toEqual(['opened during the query', 'opening'])
    })

    it('starts a new process when a session reports itself from another one with the PID while a request waits for Windows', async () => {
        const query = Promise.withResolvers<WindowsProcessTable>()
        mocks.isWindows.mockReturnValue(true)
        mocks.windowsTable.mockReturnValueOnce(query.promise)
        const request = start('replaced')
        mocks.startMarker.mockReturnValue('another generation')
        report('newcomer', OLD_PIDS.replaced, 'runner', { hostStartMarker: 'another generation' })
        query.resolve(new Map())

        await expect(request).resolves.toEqual({ type: 'success', sessionId: 'replaced' })
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
        expect(mocks.reportChildExit).not.toHaveBeenCalled()
        expect(handlers.getChildren()).toContainEqual(expect.objectContaining({ happySessionId: 'newcomer', pid: OLD_PIDS.replaced }))
    })

    it('starts no second process for a session that reports itself with another start marker', async () => {
        mocks.startMarker.mockReturnValue('another generation')
        report('remarked', OLD_PIDS.remarked, 'runner', { hostStartMarker: 'another generation' })
        await expect(start('remarked')).resolves.toEqual({ type: 'success', sessionId: 'remarked' })
        expect(mocks.spawnHappyCLI).not.toHaveBeenCalled()
    })

    it('leaves a new process alone that got the PID while the heartbeat waited for Windows', async () => {
        const heartbeatQuery = Promise.withResolvers<WindowsProcessTable>()
        const kill = Promise.withResolvers<boolean>()
        mocks.isWindows.mockReturnValue(true)
        mocks.windowsTable.mockReturnValueOnce(heartbeatQuery.promise).mockResolvedValueOnce(new Map())
        const pruning = heartbeat()
        const otherPids = mocks.windowsTable.mock.lastCall![1]!.filter(pid => pid !== OLD_PIDS.samePid)

        // The new process does not report itself in time. The runner drops its session, but cannot end it.
        vi.stubEnv('HAPI_RUNNER_WEBHOOK_TIMEOUT_MS', '1')
        mocks.killTree.mockReturnValue(kill.promise)
        mocks.spawnHappyCLI.mockReturnValue(createChild(OLD_PIDS.samePid))
        const request = start('samePid', 'claude')
        await vi.waitFor(() => expect(mocks.killTree).toHaveBeenCalled())
        heartbeatQuery.resolve(processTable(otherPids))
        await pruning
        kill.resolve(false)
        const result = await request

        expect(result.type).toBe('error')
        expect(mocks.reportChildExit).toHaveBeenCalledTimes(1)
        mocks.windowsTable.mockResolvedValue(processTable([OLD_PIDS.samePid]))
        await expect(start('samePid', 'claude')).resolves.toEqual(result)
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
    })

    it('leaves a terminal session alone that got the PID while a request waited for Windows', async () => {
        const query = Promise.withResolvers<WindowsProcessTable>()
        const pid = OLD_PIDS.pruning
        mocks.isWindows.mockReturnValue(true)
        mocks.windowsTable.mockReturnValueOnce(query.promise)
            .mockImplementationOnce(async (_timeout, pids) => processTable(pids!.filter(other => other !== pid)))
        const request = start('pruning')
        await heartbeat()
        report('terminal', pid, 'terminal')
        query.resolve(new Map())

        await expect(request).resolves.toEqual({ type: 'success', sessionId: 'pruning' })
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
        expect(mocks.reportChildExit).toHaveBeenCalledExactlyOnceWith({ sid: 'pruning', pid, processStartMarker: 'generation' })
        expect(handlers.getChildren()).toContainEqual(expect.objectContaining({ happySessionId: 'terminal', pid }))
    })

    it('registers a terminal session under the PID of a process that the runner has stopped', async () => {
        report('stopped', OLD_PIDS.stopped, 'runner', { hostStartMarker: 'generation' })
        mocks.killTree.mockResolvedValue(true)
        await expect(handlers.stopSession('stopped')).resolves.toBe('stopped')
        report('terminal', OLD_PIDS.stopped, 'terminal')

        expect(handlers.getChildren()).toContainEqual(expect.objectContaining({ happySessionId: 'terminal', pid: OLD_PIDS.stopped }))
        await start('stopped')
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
    })

    it('starts a new process after the runner has stopped the old one, although its PID is in use again', async () => {
        report('archived', OLD_PIDS.archived, 'runner', { hostStartMarker: 'generation' })
        mocks.killTree.mockResolvedValue(true)
        await expect(handlers.stopSession('archived')).resolves.toBe('stopped')
        await start('archived')
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
        expect(mocks.reportChildExit).not.toHaveBeenCalled()
    })

    it('does not stop a new process that got the PID before the old one was stopped', async () => {
        report('ended', OLD_PIDS.ended, 'runner', { hostStartMarker: 'generation' })
        const secondRead = Promise.withResolvers<[]>()
        mocks.readRuntimes.mockResolvedValueOnce([]).mockReturnValueOnce(secondRead.promise)
        await expect(replaceDuringStop('ended', () => expect(mocks.readRuntimes).toHaveBeenCalledTimes(2), () => secondRead.resolve([])))
            .resolves.toBe('already_gone')
        expect(mocks.killTree).not.toHaveBeenCalled()
    })

    it('leaves a new process alone that got the PID while the runner was still stopping the old one', async () => {
        report('stopping', OLD_PIDS.stopping, 'runner', { hostStartMarker: 'generation' })
        await expect(replaceDuringKill('stopping')).resolves.toBe('stopped')
    })

    it('leaves a new process alone that got the PID while the runner was still stopping one that it only had on record', async () => {
        await expect(replaceDuringKill('onRecord')).resolves.toBe('stopped')
    })

    it('ignores late reports of a terminal session that had the PID before the new process', async () => {
        endProcessOf('lateReport')
        mocks.startMarker.mockReturnValue(null)
        const child = createChild()
        mocks.spawnHappyCLI.mockReturnValue(child)
        const request = start('lateReport')
        await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalled())
        report('terminal', child.pid, 'terminal')
        report('terminal', child.pid, 'terminal', { lifecycleState: 'archived', capabilities: { concurrentClients: true } })
        report('lateReport', child.pid, 'runner')

        await expect(request).resolves.toEqual({ type: 'success', sessionId: 'lateReport' })
        await start('lateReport')
        expect(mocks.spawnHappyCLI).toHaveBeenCalledTimes(1)
        expect(mocks.reportChildExit).toHaveBeenCalledTimes(1) // The old process.
    })

    it('ignores the late report of a terminal session for a new process without an ID', async () => {
        const child = createChild()
        mocks.spawnHappyCLI.mockReturnValue(child)
        const request = handlers.spawnSession({ directory: home })
        await vi.waitFor(() => expect(mocks.spawnHappyCLI).toHaveBeenCalled())
        report('terminal', child.pid, 'terminal')
        report('new', child.pid, 'runner')
        await expect(request).resolves.toEqual({ type: 'success', sessionId: 'new' })
    })
})
