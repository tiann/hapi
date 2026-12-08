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
    runtimeMayBeAlive: vi.fn<typeof import('@/codex/shared/registry')['runtimeMayBeAlive']>(() => true),
    realRuntimeMayBeAlive: undefined as undefined | typeof import('@/codex/shared/registry')['runtimeMayBeAlive'],
    reapOrphans: vi.fn<typeof import('./orphanReap')['reapRunnerSpawnedOrphans']>(),
    kill: vi.fn(),
    isWindows: vi.fn(() => false),
    isProcessAlive: vi.fn<(pid: number) => boolean>(() => true),
    processGroupMayBeAlive: vi.fn<(pid: number) => boolean | 'unknown'>(() => false),
    readLinuxProcessExecutionState: vi.fn<(pid: number) => 'executing' | 'zombie' | 'unreadable'>(() => 'executing'),
    setRPCHandlers: vi.fn(),
}))

vi.mock('./controlServer', () => ({ startRunnerControlServer: mocks.controlServer }))
vi.mock('./controlClient', () => ({
    isRunnerRunningCurrentlyInstalledHappyVersion: async () => false,
    stopRunner: async () => {},
    getInstalledCliMtimeMs: () => 1_700_000_000_000,
    cleanupRunnerState: async () => {},
    waitForRunnerHandoff: async () => {},
}))
vi.mock('@/api/api', () => ({
    ApiClient: {
        create: async () => ({
            getOrCreateMachine: async () => ({ id: 'machine' }),
            machineSyncClient: () => ({
                setRPCHandlers: mocks.setRPCHandlers,
                connect: () => {},
            }),
        }),
    },
}))
vi.mock('@/persistence', async importOriginal => ({
    ...await importOriginal<typeof import('@/persistence')>(),
    acquireRunnerLock: async () => ({}),
}))
vi.mock('@/ui/auth', () => ({ authAndSetupMachineIfNeeded: async () => ({ machineId: 'machine' }) }))
vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn(),
        debugLargeJson: vi.fn(),
        warn: vi.fn(),
        logFilePath: '/tmp/hapi-stop-confirm-runner.log',
    },
}))
vi.mock('@/ui/doctor', () => ({ getEnvironmentInfo: () => ({}) }))
vi.mock('@/codex/shared/registry', async importOriginal => {
    const actual = await importOriginal<typeof import('@/codex/shared/registry')>()
    mocks.realRuntimeMayBeAlive = actual.runtimeMayBeAlive
    return {
        readRuntimes: mocks.readRuntimes,
        findRuntime: mocks.findRuntime,
        runtimeAuthHash: () => 'test-auth',
        runtimeMayBeAlive: mocks.runtimeMayBeAlive,
    }
})
vi.mock('@/runner/orphanReap', () => ({
    reapRunnerSpawnedOrphans: mocks.reapOrphans,
    findStopSessionOrphanTargets: vi.fn(),
}))
vi.mock('@/utils/process', async importOriginal => ({
    ...await importOriginal<typeof import('@/utils/process')>(),
    isWindows: mocks.isWindows,
    isProcessAlive: mocks.isProcessAlive,
    processGroupMayBeAlive: mocks.processGroupMayBeAlive,
    readLinuxProcessExecutionState: mocks.readLinuxProcessExecutionState,
    getProcessStartMarker: () => 'generation',
    killProcess: mocks.kill,
    killProcessTreeByPid: mocks.kill,
    killProcessByChildProcess: mocks.kill,
}))

import { configuration } from '@/configuration'
import { startRunner } from './run'

describe('runner stop confirmation after shared Codex tracking loss', () => {
    // Production stopSession / ProbeSessionExit take an optional processStartMarker.
    // Capture both from the real runner closures (control HTTP + machine RPC).
    type StopOrProbe = (
        sessionId: string,
        opts?: { processStartMarker?: string },
    ) => Promise<'stopped' | 'already_gone' | 'still_alive' | 'unknown'>
    let stopSession: StopOrProbe
    let probeSessionExit: StopOrProbe
    let reportSession: Parameters<typeof startRunnerControlServer>[0]['onHappySessionWebhook']
    let record: CodexRuntimeRecord
    let home: string

    beforeAll(async () => {
        home = mkdtempSync(join(tmpdir(), 'hapi-stop-confirm-'))
        const originalStateFile = configuration.runnerStateFile
        const captured = new Error('handlers captured before runner connect')
        mocks.controlServer.mockImplementation(async handlers => {
            stopSession = handlers.stopSession as StopOrProbe
            reportSession = handlers.onHappySessionWebhook
            return { port: 1, stop: async () => {} }
        })
        mocks.setRPCHandlers.mockImplementation((handlers: { probeSessionExit: StopOrProbe }) => {
            probeSessionExit = handlers.probeSessionExit
            throw captured
        })
        // Capture stop + probe closures, then abort before hub connect / process handlers.
        vi.spyOn(process, 'on').mockReturnValue(process)
        vi.spyOn(process, 'exit').mockImplementation(() => { throw captured })
        vi.stubEnv('HAPI_RUNNER_HANDOFF_FROM_PID', '')
        Object.defineProperty(configuration, 'runnerStateFile', { value: join(home, 'runner.json'), configurable: true })
        writeFileSync(join(home, 'runner.json.verified-exits.json'), JSON.stringify(['exited']))
        try {
            await expect(startRunner()).rejects.toBe(captured)
            expect(stopSession!).toBeTypeOf('function')
            expect(probeSessionExit!).toBeTypeOf('function')
        } finally {
            Object.defineProperty(configuration, 'runnerStateFile', { value: originalStateFile, configurable: true })
            vi.restoreAllMocks()
            vi.unstubAllEnvs()
        }
    })

    afterAll(() => rmSync(home, { recursive: true, force: true }))

    beforeEach(() => {
        vi.clearAllMocks()
        mocks.isWindows.mockReturnValue(false)
        mocks.isProcessAlive.mockImplementation(() => true)
        mocks.processGroupMayBeAlive.mockReturnValue(false)
        mocks.readLinuxProcessExecutionState.mockReturnValue('executing')
        mocks.runtimeMayBeAlive.mockImplementation(() => true)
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
        await expect(stopSession('exited')).resolves.toBe('already_gone')
        await expect(stopSession('target')).resolves.toBe('unknown')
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

    it('keeps raw PID confirmation fail-closed without a start marker', async () => {
        await expect(stopSession('PID-42')).resolves.toBe('unknown')
        expect(mocks.kill).not.toHaveBeenCalled()
    })

    it('refuses raw-PID already_gone while the process group may still be alive (#2658)', async () => {
        mocks.isProcessAlive.mockReturnValue(false)
        mocks.processGroupMayBeAlive.mockReturnValue(true)
        await expect(stopSession('PID-42', { processStartMarker: 'generation' })).resolves.toBe('still_alive')
        expect(mocks.processGroupMayBeAlive).toHaveBeenCalledWith(42)
        expect(mocks.kill).not.toHaveBeenCalled()
    })

    it('refuses raw-PID already_gone when process-group probe is unknown (#2658)', async () => {
        mocks.isProcessAlive.mockReturnValue(false)
        mocks.processGroupMayBeAlive.mockReturnValue('unknown')
        await expect(stopSession('PID-42', { processStartMarker: 'generation' })).resolves.toBe('unknown')
        expect(mocks.kill).not.toHaveBeenCalled()
    })

    it('allows raw-PID already_gone only after process-group proof (#2658)', async () => {
        mocks.isProcessAlive.mockReturnValue(false)
        mocks.processGroupMayBeAlive.mockReturnValue(false)
        await expect(stopSession('PID-42', { processStartMarker: 'generation' })).resolves.toBe('already_gone')
        expect(mocks.processGroupMayBeAlive).toHaveBeenCalledWith(42)
    })

    it('Windows markerless StopSession returns already_gone for a dead PID', async () => {
        mocks.isWindows.mockReturnValue(true)
        mocks.isProcessAlive.mockReturnValue(false)
        await expect(stopSession('PID-42')).resolves.toBe('already_gone')
        expect(mocks.kill).not.toHaveBeenCalled()
    })

    it('Windows StopSession with marker returns already_gone for a dead PID without a group probe', async () => {
        mocks.isWindows.mockReturnValue(true)
        mocks.isProcessAlive.mockReturnValue(false)
        await expect(stopSession('PID-42', { processStartMarker: 'generation' })).resolves.toBe('already_gone')
        expect(mocks.processGroupMayBeAlive).not.toHaveBeenCalled()
        expect(mocks.kill).not.toHaveBeenCalled()
    })

    it('Windows ProbeSessionExit returns unknown for a dead wrapper (#2660)', async () => {
        mocks.isWindows.mockReturnValue(true)
        mocks.isProcessAlive.mockReturnValue(false)
        mocks.readRuntimes.mockResolvedValue([])
        await expect(probeSessionExit('PID-77', { processStartMarker: 'generation' }))
            .resolves.toBe('unknown')
        expect(mocks.processGroupMayBeAlive).not.toHaveBeenCalled()
    })

    it('ProbeSessionExit falls through when Codex registry is unreadable (#2658)', async () => {
        // Registry read error is no-evidence, not "cannot prove exit".
        mocks.isProcessAlive.mockReturnValue(false)
        mocks.processGroupMayBeAlive.mockReturnValue(false)
        mocks.readRuntimes.mockRejectedValue(new Error('corrupt registry'))
        await expect(probeSessionExit('PID-42', { processStartMarker: 'generation' }))
            .resolves.toBe('already_gone')
        expect(mocks.readRuntimes).toHaveBeenCalledWith({ strict: false })
        expect(mocks.processGroupMayBeAlive).toHaveBeenCalledWith(42)
    })

    it('ProbeSessionExit skips Codex registry for a known non-Codex generation (#2658)', async () => {
        // Terminal webhook registers tracking without the untracked-runner
        // adoption path (which needs a matching hostStartMarker).
        reportSession('claude-sess', {
            hostPid: 42,
            flavor: 'claude',
            startedBy: 'terminal',
            path: '/tmp',
            host: 'test',
            machineId: 'machine',
        } as Parameters<typeof reportSession>[1])
        mocks.isProcessAlive.mockReturnValue(false)
        mocks.processGroupMayBeAlive.mockReturnValue(false)
        mocks.readRuntimes.mockRejectedValue(new Error('corrupt registry'))
        await expect(probeSessionExit('PID-42', { processStartMarker: 'generation' }))
            .resolves.toBe('already_gone')
        expect(mocks.readRuntimes).not.toHaveBeenCalled()
    })

    it('ProbeSessionExit still blocks while a matching Codex runtime is live (#2658)', async () => {
        // Fresh PID — prior tests may have registered flavor tracking on 42.
        const live = { ...record, pid: 99 }
        mocks.isProcessAlive.mockReturnValue(false)
        mocks.readRuntimes.mockResolvedValue([live])
        await expect(probeSessionExit('PID-99', { processStartMarker: 'generation' }))
            .resolves.toBe('still_alive')
        expect(mocks.processGroupMayBeAlive).not.toHaveBeenCalled()
    })

    it('ProbeSessionExit continues past an unreaped Linux zombie wrapper (#2658)', async () => {
        // kill(0) succeeds on a zombie, but execution state says not executing —
        // fall through to owned-runtime + process-group checks.
        mocks.isProcessAlive.mockReturnValue(true)
        mocks.readLinuxProcessExecutionState.mockReturnValue('zombie')
        mocks.readRuntimes.mockResolvedValue([])
        mocks.processGroupMayBeAlive.mockReturnValue(false)
        await expect(probeSessionExit('PID-42', { processStartMarker: 'generation' }))
            .resolves.toBe('already_gone')
        expect(mocks.readLinuxProcessExecutionState).toHaveBeenCalledWith(42)
        expect(mocks.processGroupMayBeAlive).toHaveBeenCalledWith(42)
    })

    it('ProbeSessionExit does not let a zombie Codex wrapper registry entry block exit (#2659)', async () => {
        // Registry kill(0) alone would claim the unreaped wrapper is alive.
        const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
        Object.defineProperty(process, 'platform', { ...platform, value: 'linux' })
        try {
            mocks.runtimeMayBeAlive.mockImplementation(mocks.realRuntimeMayBeAlive!)
            mocks.isProcessAlive.mockReturnValue(true)
            mocks.readLinuxProcessExecutionState.mockReturnValue('zombie')
            mocks.readRuntimes.mockResolvedValue([{ ...record, pid: 55 }])
            mocks.processGroupMayBeAlive.mockReturnValue(false)
            await expect(probeSessionExit('PID-55', { processStartMarker: 'generation' }))
                .resolves.toBe('already_gone')
            expect(mocks.runtimeMayBeAlive).toHaveBeenCalled()
            expect(mocks.processGroupMayBeAlive).toHaveBeenCalledWith(55)
        } finally {
            Object.defineProperty(process, 'platform', platform)
        }
    })

    it('ProbeSessionExit keeps the latch when Linux wrapper state is unreadable (#2658)', async () => {
        mocks.isProcessAlive.mockReturnValue(true)
        mocks.readLinuxProcessExecutionState.mockReturnValue('unreadable')
        await expect(probeSessionExit('PID-42', { processStartMarker: 'generation' }))
            .resolves.toBe('unknown')
        expect(mocks.processGroupMayBeAlive).not.toHaveBeenCalled()
    })
})
