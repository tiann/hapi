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
    kill: vi.fn(),
    isWindows: vi.fn(() => false),
    isProcessAlive: vi.fn<(pid: number) => boolean>(() => true),
    processGroupMayBeAlive: vi.fn<(pid: number) => boolean | 'unknown'>(() => false),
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
    findStopSessionOrphanTargets: vi.fn(),
}))
vi.mock('@/utils/process', async importOriginal => ({
    ...await importOriginal<typeof import('@/utils/process')>(),
    isWindows: mocks.isWindows,
    isProcessAlive: mocks.isProcessAlive,
    processGroupMayBeAlive: mocks.processGroupMayBeAlive,
    getProcessStartMarker: () => 'generation',
    killProcess: mocks.kill,
    killProcessTreeByPid: mocks.kill,
    killProcessByChildProcess: mocks.kill,
}))

import { configuration } from '@/configuration'
import { startRunner } from './run'

describe('runner stop confirmation after shared Codex tracking loss', () => {
    // Production stopSession (apiMachine / ProbeSessionExit) takes an optional
    // processStartMarker. controlServer's HTTP handler narrows to sessionId-only —
    // type the capture as the real runner closure, not the HTTP surface.
    type StopSession = (
        sessionId: string,
        opts?: { processStartMarker?: string },
    ) => Promise<'stopped' | 'already_gone' | 'still_alive' | 'unknown'>
    let stopSession: StopSession
    let reportSession: Parameters<typeof startRunnerControlServer>[0]['onHappySessionWebhook']
    let record: CodexRuntimeRecord
    let home: string

    beforeAll(async () => {
        home = mkdtempSync(join(tmpdir(), 'hapi-stop-confirm-'))
        const originalStateFile = configuration.runnerStateFile
        const captured = new Error('control handlers captured before runner networking')
        mocks.controlServer.mockImplementation(async handlers => {
            stopSession = handlers.stopSession as StopSession
            reportSession = handlers.onHappySessionWebhook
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
        mocks.isWindows.mockReturnValue(false)
        mocks.isProcessAlive.mockImplementation(() => true)
        mocks.processGroupMayBeAlive.mockReturnValue(false)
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

    it('Windows markerless StopSession returns already_gone for a dead PID (#2658)', async () => {
        // Archive hostPid fallback has no start marker; ordinary cleanup must
        // not strand as archive-cleanup-unconfirmed (ProbeSessionExit still
        // requires generation tombstones when a marker is present).
        mocks.isWindows.mockReturnValue(true)
        mocks.isProcessAlive.mockReturnValue(false)
        await expect(stopSession('PID-42')).resolves.toBe('already_gone')
        expect(mocks.kill).not.toHaveBeenCalled()
    })

    it('Windows StopSession with marker never authorises from exit evidence (#2660)', async () => {
        // Platform scope: Windows exit evidence neither blocks Archive nor
        // authorises Probe/Stop generation clear — markered already_gone stays
        // withheld even when the OS pid is dead.
        mocks.isWindows.mockReturnValue(true)
        mocks.isProcessAlive.mockReturnValue(false)
        await expect(stopSession('PID-42', { processStartMarker: 'generation' })).resolves.toBe('unknown')
    })
})
