import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CodexRuntimeRecord } from '@/codex/shared/registry'
import type { startRunnerControlServer } from './controlServer'

// Exercise the real runner closure end to end so the test can observe what
// reportSessionChildExited receives after a stop and a later child exit.

const mocks = vi.hoisted(() => ({
    controlServer: vi.fn(),
    readRuntimes: vi.fn(),
    findRuntime: vi.fn(),
    reapOrphans: vi.fn<typeof import('./orphanReap')['reapRunnerSpawnedOrphans']>(),
    kill: vi.fn(),
    isProcessAlive: vi.fn<(pid: number) => boolean>(() => true),
    probeProcessLiveness: vi.fn<(pid: number) => 'alive' | 'exited' | 'unknown'>(() => 'alive'),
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
vi.mock('@/ui/logger', () => ({
    logger: {
        debug: (...args: unknown[]) => { if (process.env.HAPI_TEST_VERBOSE) console.log('[runner]', ...args) },
        debugLargeJson: (...args: unknown[]) => { if (process.env.HAPI_TEST_VERBOSE) console.log('[runner:json]', ...args) },
        warn: (...args: unknown[]) => { if (process.env.HAPI_TEST_VERBOSE) console.log('[runner:warn]', ...args) },
    },
}))
vi.mock('@/ui/doctor', () => ({ getEnvironmentInfo: () => ({}) }))
vi.mock('@/agent/agentAvailability', () => ({ getAgentAvailability: () => ({ available: true }), agentUnavailableMessage: () => '' }))
vi.mock('@/modules/common/cursorModelsPrewarm', () => ({ scheduleCursorModelsPrewarm: () => {} }))
vi.mock('@/codex/shared/registry', () => ({
    readRuntimes: mocks.readRuntimes,
    findRuntime: mocks.findRuntime,
    runtimeAuthHash: () => 'test-auth',
    runtimeMayBeAlive: () => true,
}))
vi.mock('@/runner/orphanReap', () => ({
    reapRunnerSpawnedOrphans: mocks.reapOrphans,
    findStopSessionOrphanTargets: vi.fn(),
    listWindowsProcessesWithCommandLine: vi.fn(),
}))
vi.mock('@/utils/process', async importOriginal => ({
    ...await importOriginal<typeof import('@/utils/process')>(),
    isWindows: () => false,
    isProcessAlive: mocks.isProcessAlive,
    probeProcessLiveness: mocks.probeProcessLiveness,
    getProcessStartMarker: () => 'generation',
    // The probe reads /proc/<pid>/status on Linux: a busy shared host can have
    // an unrelated non-leader task owning PID_GONE's TID, which would classify
    // the durable record as exited (dropping it without a tombstone) before
    // the stop even runs. Keep generation probing deterministic here.
    getProcessThreadGroupId: () => null,
    killProcess: mocks.kill,
    killProcessTreeByPid: mocks.kill,
    killProcessByChildProcess: mocks.kill,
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

const PID_GONE = 5000

function makeFakeChild(pid: number): EventEmitter & { pid: number } {
    const child = new EventEmitter() as EventEmitter & { pid: number }
    child.pid = pid
    return child
}

describe('runner intentional-stop marker cleanup', () => {
    let handlers: RunnerHandlers
    let runnerPromise: Promise<void>
    let home: string
    let captured: Error

    beforeAll(async () => {
        home = mkdtempSync(join(tmpdir(), 'hapi-intentional-stop-'))
        captured = new Error('runner stopped after control handlers captured')
        handlers = {} as RunnerHandlers
        mocks.controlServer.mockImplementation(async (capturedHandlers: RunnerHandlers) => {
            handlers = capturedHandlers
            return { port: 0, stop: async () => {} }
        })
        vi.spyOn(process, 'on').mockReturnValue(process)
        vi.spyOn(process, 'exit').mockImplementation(() => { throw captured })
        vi.stubEnv('HAPI_RUNNER_HANDOFF_FROM_PID', '')
        vi.stubEnv('HAPI_RUNNER_HEARTBEAT_INTERVAL', '3600000')
        vi.stubEnv('HAPI_DISABLE_VERSION_HANDOFF', '1')
        Object.defineProperty(configuration, 'runnerStateFile', { value: join(home, 'runner.json'), configurable: true })
        // A runner restart recovers this durable record: PID_GONE once hosted
        // 'sess-gone' and the generation probe verifies it as alive.
        writeFileSync(`${configuration.runnerStateFile}.resume-processes.json`, JSON.stringify([
            { requestedSessionId: 'sess-gone', pid: PID_GONE, processStartMarker: 'generation' },
        ]))
        runnerPromise = startRunner()
        await vi.waitFor(() => expect(handlers.stopSession).toBeTypeOf('function'))
    })

    afterAll(async () => {
        handlers.requestShutdown()
        await expect(runnerPromise).rejects.toBe(captured)
        vi.restoreAllMocks()
        vi.unstubAllEnvs()
        rmSync(home, { recursive: true, force: true })
    })

    beforeEach(() => {
        vi.clearAllMocks()
        mocks.readRuntimes.mockResolvedValue([])
        mocks.findRuntime.mockResolvedValue(undefined)
        mocks.reapOrphans.mockResolvedValue(null)
        mocks.kill.mockResolvedValue(true)
        mocks.isProcessAlive.mockImplementation(() => true)
        mocks.probeProcessLiveness.mockImplementation(() => 'alive')
        mocks.spawnHappyCLI.mockImplementation(() => { throw new Error('no child queued for spawn') })
    })

    // The spawn registers its child asynchronously (workspace validation runs
    // first), so the confirming webhook is retried until the awaiter resolves.
    async function confirmSpawn(spawnPromise: Promise<unknown>, sessionId: string, pid: number): Promise<void> {
        const metadata = {
            path: home,
            host: 'localhost',
            machineId: 'machine',
            hostPid: pid,
            startedBy: 'runner',
            lifecycleState: 'running',
        }
        let settled = false
        void spawnPromise.then(() => { settled = true }, () => { settled = true })
        const deadline = Date.now() + 4_000
        while (!settled && Date.now() < deadline) {
            handlers.onHappySessionWebhook(sessionId, metadata as never)
            await new Promise(resolve => setTimeout(resolve, 10))
        }
        if (!settled) throw new Error(`Spawn ${sessionId} was not confirmed by webhook`)
    }

    it('reports a reused pid unexpected exit after a stop that returned already_gone', async () => {
        // The process is already dead when the stop runs: the runner reports
        // already_gone without any exit event for it.
        mocks.isProcessAlive.mockImplementation((pid: number) => pid !== PID_GONE)
        await expect(handlers.stopSession('sess-gone')).resolves.toBe('already_gone')

        // A later spawn reuses the OS pid for a new session and dies on its own.
        const reusedChild = makeFakeChild(PID_GONE)
        mocks.spawnHappyCLI.mockImplementation(() => reusedChild)
        const spawnPromise = handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'sess-new' })
        await confirmSpawn(spawnPromise, 'sess-new', PID_GONE)
        await expect(spawnPromise).resolves.toEqual({ type: 'success', sessionId: 'sess-new' })

        reusedChild.emit('exit', 1, null)
        await vi.waitFor(() => expect(mocks.reportChildExit).toHaveBeenCalledTimes(1))
        expect(mocks.reportChildExit).toHaveBeenCalledWith(
            expect.objectContaining({ sid: 'sess-new', pid: PID_GONE })
        )
    })

    it('still suppresses the exit of a child the stop killed intentionally', async () => {
        const child = makeFakeChild(6100)
        mocks.spawnHappyCLI.mockImplementation(() => child)
        const spawnPromise = handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'sess-live' })
        await confirmSpawn(spawnPromise, 'sess-live', 6100)
        await expect(spawnPromise).resolves.toEqual({ type: 'success', sessionId: 'sess-live' })

        await expect(handlers.stopSession('sess-live')).resolves.toBe('stopped')
        expect(mocks.kill).toHaveBeenCalled()

        // The killed child's own exit event must not reach the hub as an
        // unexpected death: the stop flow already ends the session.
        child.emit('exit', 0, null)
        await Promise.resolve()
        expect(mocks.reportChildExit).not.toHaveBeenCalled()
    })

    it('releases the intentional marker when a stop preserves the shared wrapper for siblings', async () => {
        const wrapper = makeFakeChild(6200)
        mocks.spawnHappyCLI.mockImplementation(() => wrapper)
        const spawnPromise = handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'wrapper-main' })
        await confirmSpawn(spawnPromise, 'wrapper-main', 6200)
        await expect(spawnPromise).resolves.toEqual({ type: 'success', sessionId: 'wrapper-main' })
        for (const root of ['root-a', 'sibling-b']) {
            handlers.onHappySessionWebhook(root, {
                path: home,
                host: 'localhost',
                machineId: 'machine',
                hostPid: 6200,
                startedBy: 'runner',
                lifecycleState: 'running',
                capabilities: { concurrentClients: true },
            } as never)
        }

        // Archiving the primary root keeps the wrapper alive for the sibling.
        mocks.readRuntimes.mockResolvedValue([{
            id: 'runtime', pid: 6200, marker: 'generation', endpoint: 'unused',
            command: 'codex', args: [], codexHome: home,
            hub: configuration.apiUrl, authHash: 'test-auth',
            sessions: {
                'root-a': { threadId: 'a', namespace: 'test', active: false },
                'sibling-b': { threadId: 'b', namespace: 'test', active: true },
            },
        }])
        await expect(handlers.stopSession('root-a')).resolves.toBe('stopped')
        expect(mocks.kill).not.toHaveBeenCalled()

        // The surviving wrapper later crashes on its own: the sibling's death
        // must still be reported, not suppressed by the root's stop marker.
        wrapper.emit('exit', 1, null)
        await vi.waitFor(() => expect(mocks.reportChildExit).toHaveBeenCalledWith(
            expect.objectContaining({ sid: 'sibling-b', pid: 6200 })
        ))
    })

    it('reports childStarted:false when the OS process never gets a PID', async () => {
        // A spawn ENOENT or similar OS-level failure never produces a PID -
        // no child could have started, unlike a timeout or RPC-level
        // ambiguity further up the call chain. The hub's archive-metadata
        // rollback for a resumed archived session depends on this signal.
        const noPidChild = new EventEmitter() as EventEmitter & { pid?: number }
        mocks.spawnHappyCLI.mockImplementation(() => noPidChild)
        const result = await handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'sess-no-pid' })
        expect(result).toMatchObject({ type: 'error', childStarted: false })
        expect((result as { errorMessage?: string }).errorMessage).toMatch(/no PID returned/i)
    })

    it('reports childStarted:false when the launcher throws synchronously before a PID exists', async () => {
        // A throw from spawnHappyCLI itself (as opposed to the child it
        // returns never getting a PID) also means no OS process exists -
        // the outer catch wraps the whole spawn+webhook-wait flow, so it
        // must only claim childStarted:false when nothing has been
        // assigned a pid yet, not for a later throw against an already-
        // running child.
        mocks.spawnHappyCLI.mockImplementation(() => { throw new Error('launcher threw synchronously') })
        const result = await handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'sess-launcher-throw' })
        expect(result).toMatchObject({ type: 'error', childStarted: false })
        expect((result as { errorMessage?: string }).errorMessage).toMatch(/launcher threw synchronously/i)
    })

    it('reports childExited:true when the wrapper exits before its startup webhook', async () => {
        // The 'exit' event is a confirmed fact distinct from the no-PID
        // case above: this OS process DID run, then genuinely stopped,
        // before ever confirming via webhook. The hub's archive-metadata
        // rollback treats this the same as a confirmed pre-exec rejection.
        const child = makeFakeChild(7100)
        mocks.spawnHappyCLI.mockImplementation(() => child)
        const spawnPromise = handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'sess-exit-before-webhook' })
        // The spawn registers its exit listener asynchronously (workspace
        // validation runs first), so retry the emit until it lands - same
        // pattern as confirmSpawn() above, just for the exit event instead
        // of the webhook.
        let settled = false
        void spawnPromise.then(() => { settled = true }, () => { settled = true })
        const deadline = Date.now() + 4_000
        while (!settled && Date.now() < deadline) {
            child.emit('exit', 1, null)
            await new Promise(resolve => setTimeout(resolve, 10))
        }
        if (!settled) throw new Error('Spawn did not settle after emitting exit')
        const result = await spawnPromise
        expect(result).toMatchObject({ type: 'error', childExited: true })
    })

    it('reports childExited:true when webhook-timeout cleanup verifies the process is dead', async () => {
        // The webhook-timeout handler kills the tree and then rechecks
        // process liveness directly - a confirmed fact, unlike the timeout
        // itself (which says nothing about whether the process is gone).
        // Set the env var directly rather than via vi.stubEnv, since
        // vi.unstubAllEnvs() in a finally here would also clobber the
        // shared beforeAll stubs this whole file's runner instance relies on.
        const previous = process.env.HAPI_RUNNER_WEBHOOK_TIMEOUT_MS
        process.env.HAPI_RUNNER_WEBHOOK_TIMEOUT_MS = '50'
        try {
            const child = makeFakeChild(7300)
            mocks.spawnHappyCLI.mockImplementation(() => child)
            mocks.isProcessAlive.mockImplementation(() => false)
            mocks.probeProcessLiveness.mockImplementation(() => 'exited')
            const result = await handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'sess-webhook-timeout-dead' })
            expect(result).toMatchObject({ type: 'error', childExited: true })
            expect((result as { errorMessage?: string }).errorMessage).toMatch(/timeout/i)
        } finally {
            if (previous === undefined) delete process.env.HAPI_RUNNER_WEBHOOK_TIMEOUT_MS
            else process.env.HAPI_RUNNER_WEBHOOK_TIMEOUT_MS = previous
        }
    })

    it('does not report childExited when webhook-timeout cleanup cannot confirm the process is dead', async () => {
        // The still-alive case must stay ambiguous - no childExited field
        // at all, same as before this round's fix.
        const previous = process.env.HAPI_RUNNER_WEBHOOK_TIMEOUT_MS
        process.env.HAPI_RUNNER_WEBHOOK_TIMEOUT_MS = '50'
        try {
            const child = makeFakeChild(7301)
            mocks.spawnHappyCLI.mockImplementation(() => child)
            mocks.isProcessAlive.mockImplementation(() => true)
            mocks.probeProcessLiveness.mockImplementation(() => 'alive')
            const result = await handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'sess-webhook-timeout-alive' })
            expect(result.type).toBe('error')
            expect((result as { childExited?: boolean }).childExited).toBeUndefined()
        } finally {
            if (previous === undefined) delete process.env.HAPI_RUNNER_WEBHOOK_TIMEOUT_MS
            else process.env.HAPI_RUNNER_WEBHOOK_TIMEOUT_MS = previous
        }
    })

    it('does not report childExited when Windows liveness is unknown after webhook-timeout cleanup', async () => {
        // probeProcessLiveness returns 'unknown' on Windows when tasklist
        // fails AND the signal-0 fallback is also unreliable there - that
        // is NOT a confirmed exit, even though isProcessAlive's own lossy
        // boolean view collapses it the same way as a confirmed 'exited'.
        const previous = process.env.HAPI_RUNNER_WEBHOOK_TIMEOUT_MS
        process.env.HAPI_RUNNER_WEBHOOK_TIMEOUT_MS = '50'
        try {
            const child = makeFakeChild(7302)
            mocks.spawnHappyCLI.mockImplementation(() => child)
            mocks.isProcessAlive.mockImplementation(() => false)
            mocks.probeProcessLiveness.mockImplementation(() => 'unknown')
            const result = await handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'sess-webhook-timeout-unknown' })
            expect(result.type).toBe('error')
            expect((result as { childExited?: boolean }).childExited).toBeUndefined()
        } finally {
            if (previous === undefined) delete process.env.HAPI_RUNNER_WEBHOOK_TIMEOUT_MS
            else process.env.HAPI_RUNNER_WEBHOOK_TIMEOUT_MS = previous
        }
    })

    it('does not report childExited when tree-kill cleanup cannot verify the full process tree', async () => {
        // The root pid can report confirmed-exited while collectProcessTree
        // itself scan_failed (e.g. no pgrep on a minimal container) -
        // killProcessTree then signals only the known root and always
        // returns false, because grandchildren were never enumerated or
        // verified. Reporting childExited off the root alone would let an
        // unverified agent subprocess keep running while the hub treats
        // this attempt as confirmed-not-running.
        const previous = process.env.HAPI_RUNNER_WEBHOOK_TIMEOUT_MS
        process.env.HAPI_RUNNER_WEBHOOK_TIMEOUT_MS = '50'
        try {
            const child = makeFakeChild(7303)
            mocks.spawnHappyCLI.mockImplementation(() => child)
            mocks.kill.mockResolvedValue(false)
            mocks.isProcessAlive.mockImplementation(() => false)
            mocks.probeProcessLiveness.mockImplementation(() => 'exited')
            const result = await handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'sess-webhook-timeout-tree-unverified' })
            expect(result.type).toBe('error')
            expect((result as { childExited?: boolean }).childExited).toBeUndefined()
        } finally {
            if (previous === undefined) delete process.env.HAPI_RUNNER_WEBHOOK_TIMEOUT_MS
            else process.env.HAPI_RUNNER_WEBHOOK_TIMEOUT_MS = previous
        }
    })
})