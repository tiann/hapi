import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CodexRuntimeRecord } from '@/codex/shared/registry'
import type { startRunnerControlServer } from './controlServer'

const mocks = vi.hoisted(() => ({
    controlServer: vi.fn(),
    readRuntimes: vi.fn(),
    findRuntime: vi.fn(),
    reapOrphans: vi.fn<typeof import('./orphanReap')['reapRunnerSpawnedOrphans']>(),
    findOrphanTargets: vi.fn<typeof import('./orphanReap')['findStopSessionOrphanTargets']>(),
    kill: vi.fn(),
    windows: vi.fn(() => false),
    startMarker: vi.fn(() => 'generation'),
    threadGroupId: vi.fn((pid: number) => pid),
    bootId: vi.fn(() => 'boot'),
    windowTable: vi.fn(),
}))

vi.mock('./controlServer', () => ({ startRunnerControlServer: mocks.controlServer }))
vi.mock('./controlClient', () => ({
    isRunnerRunningCurrentlyInstalledHappyVersion: async () => false,
    stopRunner: async () => {},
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
    findStopSessionOrphanTargets: mocks.findOrphanTargets,
}))
vi.mock('@/utils/process', async importOriginal => ({
    ...await importOriginal<typeof import('@/utils/process')>(),
    isWindows: mocks.windows,
    isProcessAlive: () => true,
    getProcessStartMarker: mocks.startMarker,
    getProcessThreadGroupId: mocks.threadGroupId,
    getSystemBootId: mocks.bootId,
    killProcess: mocks.kill,
    killProcessTreeByPid: mocks.kill,
    killProcessByChildProcess: mocks.kill,
}))
vi.mock('@/utils/windowsProcessStop', async importOriginal => ({
    ...await importOriginal<typeof import('@/utils/windowsProcessStop')>(),
    readWindowsProcessTable: mocks.windowTable,
}))

import { configuration } from '@/configuration'
import { classifyObservedRecoveredProcessGeneration, startRunner } from './run'

describe('persisted session heartbeat generation', () => {
    it('classifies Windows persisted sessions from the heartbeat snapshot without per-PID probes', () => {
        mocks.windows.mockReturnValue(true)
        mocks.startMarker.mockClear()
        mocks.threadGroupId.mockClear()
        mocks.bootId.mockClear()
        try {
            expect(classifyObservedRecoveredProcessGeneration(
                42,
                { processStartMarker: 'generation', bootId: 'recorded-boot' },
                { alive: true, startMarker: 'generation' },
            )).toBe('verified')
            expect(mocks.startMarker).not.toHaveBeenCalled()
            expect(mocks.threadGroupId).not.toHaveBeenCalled()
            expect(mocks.bootId).not.toHaveBeenCalled()
        } finally {
            mocks.windows.mockReturnValue(false)
        }
    })
})

describe('runner stop confirmation after shared Codex tracking loss', () => {
    let stopSession: Parameters<typeof startRunnerControlServer>[0]['stopSession']
    let reportSession: Parameters<typeof startRunnerControlServer>[0]['onHappySessionWebhook']
    let getChildren: Parameters<typeof startRunnerControlServer>[0]['getChildren']
    let record: CodexRuntimeRecord
    let home: string

    beforeAll(async () => {
        home = mkdtempSync(join(tmpdir(), 'hapi-stop-confirm-'))
        const originalStateFile = configuration.runnerStateFile
        const captured = new Error('control handlers captured before runner networking')
        mocks.controlServer.mockImplementation(async handlers => {
            stopSession = handlers.stopSession
            reportSession = handlers.onHappySessionWebhook
            getChildren = handlers.getChildren
            throw captured
        })
        // Stop startup at control-server registration. Exercise its real closure
        // without installing process handlers, taking a lock, or connecting a hub.
        vi.spyOn(process, 'on').mockReturnValue(process)
        vi.spyOn(process, 'exit').mockImplementation(() => { throw captured })
        vi.stubEnv('HAPI_RUNNER_HANDOFF_FROM_PID', '')
        Object.defineProperty(configuration, 'runnerStateFile', { value: join(home, 'runner.json'), configurable: true })
        writeFileSync(join(home, 'runner.json.verified-exits.json'), JSON.stringify(['exited']))
        try {
            await expect(startRunner()).rejects.toBe(captured)
            expect(stopSession!).toBeTypeOf('function')
        } finally {
            Object.defineProperty(configuration, 'runnerStateFile', { value: originalStateFile, configurable: true })
            vi.restoreAllMocks()
            vi.unstubAllEnvs()
        }
    })

    afterAll(() => rmSync(home, { recursive: true, force: true }))

    beforeEach(() => {
        vi.clearAllMocks()
        record = {
            id: 'runtime', pid: 42, marker: 'generation', endpoint: 'unused',
            command: 'codex', args: [], codexHome: home,
            hub: configuration.apiUrl, authHash: 'test-auth',
            sessions: { target: { threadId: 'thread', namespace: 'test', active: false } },
        }
        mocks.readRuntimes.mockResolvedValue([record])
        mocks.findRuntime.mockResolvedValue(undefined)
        mocks.reapOrphans.mockResolvedValue(null)
    })

    it('confirms the last inactive root without tracking or an exit tombstone', async () => {
        await expect(stopSession('target')).resolves.toBe('stopped')
        expect(mocks.reapOrphans).toHaveBeenCalledWith('target', expect.any(Object))
        expect(mocks.kill).not.toHaveBeenCalled()
    })

    it('also confirms an inactive root while preserving a live sibling', async () => {
        record.sessions.sibling = { threadId: 'other', namespace: 'test', active: true }
        await expect(stopSession('target')).resolves.toBe('stopped')
        expect(mocks.kill).not.toHaveBeenCalled()
    })

    it('does not treat an active root as stopped when runtime control is unavailable', async () => {
        record.sessions.target.active = true
        await expect(stopSession('target')).resolves.toBe('still_alive')
        expect(mocks.reapOrphans).not.toHaveBeenCalled()
    })

    it('does not infer success from an absent binding', async () => {
        record.sessions = {}
        await expect(stopSession('target')).resolves.toBe('unknown')
    })

    it('lets verified exit confirm stop despite an unrelated protected wrapper', async () => {
        record.sessions = {}
        reportSession('other', { hostPid: 4242, startedBy: 'terminal', capabilities: { concurrentClients: true } } as Parameters<typeof reportSession>[1])
        expect(getChildren()).toEqual(expect.arrayContaining([expect.objectContaining({ pid: 4242, happySessionId: 'other' })]))
        await expect(stopSession('exited')).resolves.toBe('already_gone')
        await expect(stopSession('target')).resolves.toBe('unknown')
    })

    it('never signals a wrapper that registers during an orphan-only stop scan', async () => {
        const sessionId = 'registers-during-scan'
        const pid = 4243
        record.sessions = {}
        mocks.findOrphanTargets.mockImplementationOnce(async (id, shouldSkip) => {
            reportSession(id, { hostPid: pid, startedBy: 'terminal' } as Parameters<typeof reportSession>[1])
            expect(getChildren()).toEqual(expect.arrayContaining([expect.objectContaining({ pid, happySessionId: id })]))
            expect(shouldSkip(id, pid)).toBe(true)
            return []
        })
        mocks.reapOrphans.mockImplementationOnce(async (id, options) => {
            const target = { pid, startMarker: 'generation', needsPublicationDrain: false } as const
            expect(await options?.findTargets?.(id)).toEqual([])
            // A registration during discovery must also veto a candidate that
            // has already left discovery when preparation or signalling runs.
            expect(await options?.prepare?.(target)).toBe(false)
            expect(await options?.killTree?.(pid)).toBe(false)
            return 'still_alive'
        })
        await expect(stopSession(sessionId)).resolves.toBe('still_alive')
        expect(mocks.kill).not.toHaveBeenCalled()
    })

    it('lets the verified descendant phase through after a replacement registers during the tree stop', async () => {
        const pid = 4245
        const sessionId = 'replacement-during-tree-stop'
        record.sessions = {}
        const decisions: Array<[string | undefined, boolean]> = []
        mocks.kill.mockImplementationOnce(async (_pid, _force, _report, _deadline, _extra, canSignal) => {
            // The old wrapper exits after the tree snapshot and a new wrapper
            // registers under its reused PID.
            reportSession(`replacement-${pid}`, { hostPid: pid, startedBy: 'terminal' } as Parameters<typeof reportSession>[1])
            decisions.push(['root', canSignal?.('root') ?? false])
            decisions.push(['verified-rebound-descendant', canSignal?.('verified-rebound-descendant') ?? false])
            return false
        })
        mocks.reapOrphans.mockImplementationOnce(async (_id, options) => {
            await options?.killTree?.(pid)
            return 'still_alive'
        })
        await expect(stopSession(sessionId)).resolves.toBe('still_alive')
        // The replacement keeps its own signals vetoed; a child the OS proves
        // belongs to the original generation can still be reaped.
        expect(decisions).toEqual([['root', false], ['verified-rebound-descendant', true]])
    })

    it('reports an argv-matched runner generation adopted during discovery as still alive', async () => {
        const pid = 4244
        const sessionId = 'adopted-during-stop'
        record.sessions[sessionId] = { ...record.sessions.target }
        const { reapRunnerSpawnedOrphans } = await vi.importActual<typeof import('./orphanReap')>('./orphanReap')
        const target = { pid, startMarker: 'generation', needsPublicationDrain: false } as const
        mocks.findOrphanTargets.mockImplementationOnce(async (id, shouldSkip) => {
            reportSession(id, { hostPid: pid, startedBy: 'runner', hostStartMarker: 'generation' } as Parameters<typeof reportSession>[1])
            expect(getChildren()).toEqual(expect.arrayContaining([expect.objectContaining({ pid, happySessionId: id })]))
            return shouldSkip(id, pid) ? [] : [target]
        })
        mocks.reapOrphans.mockImplementationOnce((id, options) => reapRunnerSpawnedOrphans(id, {
            ...options, getStartMarker: () => 'generation', isAlive: () => true,
        }))
        await expect(stopSession(sessionId)).resolves.toBe('still_alive')
        expect(mocks.kill).not.toHaveBeenCalled()
    })

    it('still refuses when the orphan sweep cannot establish exit', async () => {
        mocks.reapOrphans.mockResolvedValue('still_alive')
        await expect(stopSession('target')).resolves.toBe('still_alive')
    })

    it('does not use a binding from another hub or auth namespace', async () => {
        record.hub = 'another-hub'
        await expect(stopSession('target')).resolves.toBe('unknown')
        record.hub = configuration.apiUrl
        record.authHash = 'another-auth'
        await expect(stopSession('target')).resolves.toBe('unknown')
    })

    it.each(['ESRCH', 'EPERM'])('rechecks a changed raw binding without signalling a replacement (%s)', async code => {
        const pid = code === 'ESRCH' ? 45454 : 45455;
        mocks.threadGroupId.mockReturnValueOnce(pid);
        record.sessions = {};
        const scan = Promise.withResolvers<CodexRuntimeRecord[]>();
        const scanStarted = Promise.withResolvers<void>();
        // First registry probe is for the logical root; the second follows
        // capturePidBinding in the raw PID path.
        mocks.readRuntimes.mockResolvedValueOnce([]).mockImplementationOnce(() => {
            scanStarted.resolve();
            return scan.promise;
        });
        const stop = stopSession(`PID-${pid}`);
        await scanStarted.promise;
        reportSession(`replacement-${code}`, { hostPid: pid, startedBy: 'terminal' } as Parameters<typeof reportSession>[1]);
        const killProbe = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(code), { code }); });
        try {
            scan.resolve([]);
            await expect(stop).resolves.toBe(code === 'ESRCH' ? 'already_gone' : 'unknown');
            expect(killProbe).toHaveBeenCalledWith(pid, 0);
            expect(mocks.kill).not.toHaveBeenCalled();
        } finally {
            killProbe.mockRestore();
        }
    })

    it('keeps raw PID confirmation fail-closed without a start marker', async () => {
        await expect(stopSession('PID-42')).resolves.toBe('unknown')
        expect(mocks.kill).not.toHaveBeenCalled()
    })

    it('confirms an exited raw PID through the bounded asynchronous Windows probe', async () => {
        const pid = 45457
        mocks.windows.mockReturnValue(true)
        mocks.windowTable.mockResolvedValue(new Map())
        record.sessions = {}
        const scan = Promise.withResolvers<CodexRuntimeRecord[]>()
        const scanStarted = Promise.withResolvers<void>()
        mocks.readRuntimes.mockResolvedValueOnce([]).mockImplementationOnce(() => {
            scanStarted.resolve()
            return scan.promise
        })
        try {
            const stop = stopSession(`PID-${pid}`)
            await scanStarted.promise
            reportSession(`windows-replacement-${pid}`, { hostPid: pid, startedBy: 'terminal' } as Parameters<typeof reportSession>[1])
            scan.resolve([])
            await expect(stop).resolves.toBe('already_gone')
            // A bounded async snapshot, not the synchronous tasklist probe that
            // can block the Runner event loop for ten seconds.
            expect(mocks.windowTable).toHaveBeenCalledWith(5_000, [pid])
        } finally {
            mocks.windows.mockReturnValue(false)
        }
    })
})
