import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CodexRuntimeRecord } from '@/codex/shared/registry'
import type { startRunnerControlServer } from './controlServer'
import { getCursorCatalogProfileDir } from '@/modules/common/cursorModelsSharedCache'

// Exercise the real runner closure end to end so the test can observe what
// reportSessionChildExited receives after a stop and a later child exit.

const mocks = vi.hoisted(() => ({
    controlServer: vi.fn(),
    readRuntimes: vi.fn(),
    findRuntime: vi.fn(),
    reapOrphans: vi.fn<typeof import('./orphanReap')['reapRunnerSpawnedOrphans']>(),
    kill: vi.fn(),
    isProcessAlive: vi.fn<(pid: number) => boolean>(() => true),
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
vi.mock('@/agent/grokCommand', () => ({ identifyGrokAliases: async () => {} }))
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

    it('wires HAPI_CURSOR_RESOLVE_CWD into the spawned session child\'s env', async () => {
        // The entire trusted-cwd mechanism every Cursor spawn site relies on
        // (getCursorResolveCwd, absolutizeEnvPath, cursorSpawnEnv) is only as
        // real as this one wire: pinCursorResolveCwdToProcess() is called
        // here, in spawnSessionOnce, but nothing short of actually spawning
        // a session and inspecting its env proves the value reaches the
        // child rather than silently staying local to the runner process.
        const child = makeFakeChild(6400)
        mocks.spawnHappyCLI.mockImplementation(() => child)
        const spawnPromise = handlers.spawnSession({ directory: home, agent: 'claude', existingSessionId: 'sess-cursor-resolve-cwd' })
        await confirmSpawn(spawnPromise, 'sess-cursor-resolve-cwd', 6400)
        await expect(spawnPromise).resolves.toEqual({ type: 'success', sessionId: 'sess-cursor-resolve-cwd' })

        const spawnOptions = mocks.spawnHappyCLI.mock.calls.at(-1)?.[1] as { env?: Record<string, string> } | undefined
        expect(spawnOptions?.env?.HAPI_CURSOR_RESOLVE_CWD).toBe(process.cwd())

        child.emit('exit', 0, null)
    })

    it('wires CURSOR_CONFIG_DIR as an already-resolved absolute path, against the session\'s own workspace, into a FRESH spawned session child\'s env', async () => {
        // Resolved against the session's own workspace for a fresh spawn,
        // same rule as reopen below (tiann/hapi#3217's original fix used the
        // runner's own invoked cwd here instead, reasoning that no single
        // static rule could make both directions correct -- that framing was
        // corrected: the only reason fresh-spawn needed the runner's cwd was
        // to match scheduleCursorModelsPrewarm's in-memory warm cache, and a
        // miss there is not a correctness bug, just a redundant discovery
        // round). This proves the ALREADY-RESOLVED absolute value actually
        // reaches the child, not just this runner process's own resolution.
        // reservedSessionId (not existingSessionId): a Hub-preallocated id
        // for a session that has never actually started is still a FRESH
        // spawn, not a reopen (see SpawnSessionOptions' own doc comment).
        const previousConfigDir = process.env.CURSOR_CONFIG_DIR
        process.env.CURSOR_CONFIG_DIR = 'cursor-home-relative'
        try {
            const expectedProfileDir = getCursorCatalogProfileDir({ cwd: home })
            const child = makeFakeChild(6500)
            mocks.spawnHappyCLI.mockImplementation(() => child)
            const spawnPromise = handlers.spawnSession({ directory: home, agent: 'cursor', reservedSessionId: 'sess-cursor-config-dir' })
            await confirmSpawn(spawnPromise, 'sess-cursor-config-dir', 6500)
            await expect(spawnPromise).resolves.toEqual({ type: 'success', sessionId: 'sess-cursor-config-dir' })

            const spawnOptions = mocks.spawnHappyCLI.mock.calls.at(-1)?.[1] as { env?: Record<string, string> } | undefined
            expect(spawnOptions?.env?.CURSOR_CONFIG_DIR).toBe(expectedProfileDir)
            expect(spawnOptions?.env?.CURSOR_CONFIG_DIR).not.toBe('cursor-home-relative')

            child.emit('exit', 0, null)
        } finally {
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir
        }
    })

    it('wires CURSOR_CONFIG_DIR resolved against the session\'s OWN workspace when reopening an existing session', async () => {
        // Same rule as the fresh-spawn test above: an existing session's
        // Cursor process already stored its data under a profile resolved
        // against ITS OWN workspace. Forcing the runner's own profile on
        // resume would point Cursor at a different session store than the
        // one this session's data actually lives in.
        const previousConfigDir = process.env.CURSOR_CONFIG_DIR
        process.env.CURSOR_CONFIG_DIR = 'cursor-home-relative'
        try {
            const expectedProfileDir = getCursorCatalogProfileDir({ cwd: home })
            const child = makeFakeChild(6501)
            mocks.spawnHappyCLI.mockImplementation(() => child)
            const spawnPromise = handlers.spawnSession({ directory: home, agent: 'cursor', existingSessionId: 'sess-cursor-config-dir-resume' })
            await confirmSpawn(spawnPromise, 'sess-cursor-config-dir-resume', 6501)
            await expect(spawnPromise).resolves.toEqual({ type: 'success', sessionId: 'sess-cursor-config-dir-resume' })

            const spawnOptions = mocks.spawnHappyCLI.mock.calls.at(-1)?.[1] as { env?: Record<string, string> } | undefined
            expect(spawnOptions?.env?.CURSOR_CONFIG_DIR).toBe(expectedProfileDir)

            child.emit('exit', 0, null)
        } finally {
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir
        }
    })

    it('resolves the SAME CURSOR_CONFIG_DIR when creating and later reopening the same Cursor session', async () => {
        // The two tests above each exercise their own branch independently
        // (fresh-spawn via reservedSessionId, reopen via existingSessionId)
        // with different session ids -- neither proves the SAME session's
        // value survives a real create-then-reopen round trip, which is
        // exactly the sequence a bot review on #1753 named as untested.
        const previousConfigDir = process.env.CURSOR_CONFIG_DIR
        process.env.CURSOR_CONFIG_DIR = 'cursor-home-relative'
        try {
            const sessionId = 'sess-cursor-config-dir-roundtrip'
            const firstChild = makeFakeChild(6502)
            mocks.spawnHappyCLI.mockImplementation(() => firstChild)
            const createPromise = handlers.spawnSession({ directory: home, agent: 'cursor', reservedSessionId: sessionId })
            await confirmSpawn(createPromise, sessionId, 6502)
            await expect(createPromise).resolves.toEqual({ type: 'success', sessionId })
            const createdProfileDir = (mocks.spawnHappyCLI.mock.calls.at(-1)?.[1] as { env?: Record<string, string> } | undefined)?.env?.CURSOR_CONFIG_DIR
            firstChild.emit('exit', 0, null)

            const secondChild = makeFakeChild(6503)
            mocks.spawnHappyCLI.mockImplementation(() => secondChild)
            const reopenPromise = handlers.spawnSession({ directory: home, agent: 'cursor', existingSessionId: sessionId })
            await confirmSpawn(reopenPromise, sessionId, 6503)
            await expect(reopenPromise).resolves.toEqual({ type: 'success', sessionId })
            const reopenedProfileDir = (mocks.spawnHappyCLI.mock.calls.at(-1)?.[1] as { env?: Record<string, string> } | undefined)?.env?.CURSOR_CONFIG_DIR

            expect(reopenedProfileDir).toBe(createdProfileDir)
            secondChild.emit('exit', 0, null)
        } finally {
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir
        }
    })

    it('leaves CURSOR_CONFIG_DIR out of the spawned env when only the MCP alias is configured', async () => {
        // The legacy stream-json launcher reads CURSOR_CONFIG_DIR verbatim
        // and has no concept of HAPI_CURSOR_MCP_CONFIG_DIR -- stamping an
        // alias-resolved value here points its native --resume at a
        // directory a pre-existing chat was never stored under, silently
        // losing resumed chat history for any operator who configured only
        // the alias. Native CURSOR_CONFIG_DIR unset + only the alias set is
        // the one case this must NOT stamp.
        const previousConfigDir = process.env.CURSOR_CONFIG_DIR
        const previousAlias = process.env.HAPI_CURSOR_MCP_CONFIG_DIR
        delete process.env.CURSOR_CONFIG_DIR
        process.env.HAPI_CURSOR_MCP_CONFIG_DIR = 'cursor-mcp-alias-relative'
        try {
            const child = makeFakeChild(6504)
            mocks.spawnHappyCLI.mockImplementation(() => child)
            const spawnPromise = handlers.spawnSession({ directory: home, agent: 'cursor', reservedSessionId: 'sess-mcp-alias-only' })
            await confirmSpawn(spawnPromise, 'sess-mcp-alias-only', 6504)
            await expect(spawnPromise).resolves.toEqual({ type: 'success', sessionId: 'sess-mcp-alias-only' })

            const spawnOptions = mocks.spawnHappyCLI.mock.calls.at(-1)?.[1] as { env?: Record<string, string> } | undefined
            expect(spawnOptions?.env?.CURSOR_CONFIG_DIR).toBeUndefined()

            child.emit('exit', 0, null)
        } finally {
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir
            if (previousAlias === undefined) delete process.env.HAPI_CURSOR_MCP_CONFIG_DIR
            else process.env.HAPI_CURSOR_MCP_CONFIG_DIR = previousAlias
        }
    })

    it('does not stamp CURSOR_CONFIG_DIR into a non-Cursor agent child\'s env', async () => {
        // With a relative value, a Claude child that later changes into
        // another workspace and invokes Cursor itself would otherwise
        // inherit THIS session's pinned profile instead of resolving fresh
        // from its own new workspace -- the override only makes sense when
        // the runner is actually launching Cursor. All the CURSOR_CONFIG_DIR
        // tests above exercise a Cursor child specifically; this is the
        // counterpart the bot review on #1753 asked for: assert a Claude
        // child does not have it stamped at all.
        const previousConfigDir = process.env.CURSOR_CONFIG_DIR
        process.env.CURSOR_CONFIG_DIR = 'cursor-home-relative'
        try {
            const child = makeFakeChild(6505)
            mocks.spawnHappyCLI.mockImplementation(() => child)
            const spawnPromise = handlers.spawnSession({ directory: home, agent: 'claude', reservedSessionId: 'sess-claude-no-cursor-stamp' })
            await confirmSpawn(spawnPromise, 'sess-claude-no-cursor-stamp', 6505)
            await expect(spawnPromise).resolves.toEqual({ type: 'success', sessionId: 'sess-claude-no-cursor-stamp' })

            const spawnOptions = mocks.spawnHappyCLI.mock.calls.at(-1)?.[1] as { env?: Record<string, string> } | undefined
            expect(spawnOptions?.env?.CURSOR_CONFIG_DIR).toBe('cursor-home-relative')

            child.emit('exit', 0, null)
        } finally {
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir
        }
    })

    it('resolves the SAME CURSOR_CONFIG_DIR across creation and reopen for a new directory beneath a symlink', async () => {
        // A relative CURSOR_CONFIG_DIR resolves through realpath. Resolving
        // it at this function's own entry (before workspace creation) meant
        // realpath failed and fell back to the unresolved, symlink spelling
        // for a directory that does not exist yet -- then succeeded and
        // resolved through the symlink's real target once the directory
        // existed on reopen, pinning two different profiles for the same
        // session. Resolving against spawnDirectory AFTER creation/
        // validation closes this: the directory exists by the time this
        // runs on BOTH the fresh-spawn and the reopen call.
        const previousConfigDir = process.env.CURSOR_CONFIG_DIR
        process.env.CURSOR_CONFIG_DIR = '../cursor-profile'
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-symlink-create-'))
        const realBase = join(root, 'real-base')
        mkdirSync(realBase, { recursive: true })
        const linkBase = join(root, 'link-base')
        symlinkSync(realBase, linkBase)
        const missingDir = join(linkBase, 'new-project')
        try {
            const sessionId = 'sess-symlink-create-reopen'
            const firstChild = makeFakeChild(6506)
            mocks.spawnHappyCLI.mockImplementation(() => firstChild)
            const createPromise = handlers.spawnSession({ directory: missingDir, agent: 'cursor', reservedSessionId: sessionId })
            await confirmSpawn(createPromise, sessionId, 6506)
            await expect(createPromise).resolves.toEqual({ type: 'success', sessionId })
            const createdProfileDir = (mocks.spawnHappyCLI.mock.calls.at(-1)?.[1] as { env?: Record<string, string> } | undefined)?.env?.CURSOR_CONFIG_DIR
            firstChild.emit('exit', 0, null)

            const secondChild = makeFakeChild(6507)
            mocks.spawnHappyCLI.mockImplementation(() => secondChild)
            const reopenPromise = handlers.spawnSession({ directory: missingDir, agent: 'cursor', existingSessionId: sessionId })
            await confirmSpawn(reopenPromise, sessionId, 6507)
            await expect(reopenPromise).resolves.toEqual({ type: 'success', sessionId })
            const reopenedProfileDir = (mocks.spawnHappyCLI.mock.calls.at(-1)?.[1] as { env?: Record<string, string> } | undefined)?.env?.CURSOR_CONFIG_DIR

            expect(reopenedProfileDir).toBe(createdProfileDir)
            expect(createdProfileDir).toBe(join(realpathSync(realBase), 'cursor-profile'))
            secondChild.emit('exit', 0, null)
        } finally {
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir
            rmSync(root, { recursive: true, force: true })
        }
    })
})