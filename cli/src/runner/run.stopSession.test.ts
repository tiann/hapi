import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CodexRuntimeRecord } from '@/codex/shared/registry'
import type { startRunnerControlServer } from './controlServer'

const mocks = vi.hoisted(() => ({
    failScopeWrite: vi.fn(() => false),
    controlServer: vi.fn(),
    readRuntimes: vi.fn(),
    findRuntime: vi.fn(),
    reapOrphans: vi.fn<typeof import('./orphanReap')['reapRunnerSpawnedOrphans']>(),
    kill: vi.fn(),
    spawn: vi.fn(),
    captureScope: vi.fn(),
    refreshScope: vi.fn(),
    stopScope: vi.fn(),
    runtimeAlive: vi.fn(() => true),
    startMarker: vi.fn<() => string | null>(() => 'generation'),
    bootId: vi.fn<() => string | null>(() => null),
    alive: vi.fn<(pid: number) => boolean>(() => true),
}))

vi.mock('node:fs', async importOriginal => {
    const fs = await importOriginal<typeof import('node:fs')>()
    return {
        ...fs,
        renameSync: (...args: Parameters<typeof fs.renameSync>) => {
            if (String(args[1]).endsWith('.detached-scopes.json') && mocks.failScopeWrite()) throw new Error('write failed')
            fs.renameSync(...args)
        },
    }
})

vi.mock('@/utils/spawnHappyCLI', () => ({ spawnHappyCLI: mocks.spawn }))
vi.mock('@/agent/agentAvailability', () => ({ getAgentAvailability: () => ({ available: true }) }))
vi.mock('./detachedScope', async importOriginal => ({
    ...await importOriginal<typeof import('./detachedScope')>(),
    captureDetachedScope: mocks.captureScope,
    refreshDetachedScope: mocks.refreshScope,
    stopDetachedScope: mocks.stopScope,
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
    runtimeMayBeAlive: mocks.runtimeAlive,
}))
vi.mock('@/runner/orphanReap', () => ({
    reapRunnerSpawnedOrphans: mocks.reapOrphans,
    findStopSessionOrphanTargets: vi.fn(),
}))
vi.mock('@/utils/process', async importOriginal => ({
    ...await importOriginal<typeof import('@/utils/process')>(),
    isWindows: () => false,
    isProcessAlive: mocks.alive,
    // Fake child PIDs are process leaders even if /proc assigns the same IDs to unrelated threads.
    getProcessThreadGroupId: (pid: number) => pid,
    getProcessStartMarker: mocks.startMarker,
    getSystemBootId: mocks.bootId,
    killProcess: mocks.kill,
    killProcessTreeByPid: mocks.kill,
    killProcessByChildProcess: mocks.kill,
}))

import { configuration } from '@/configuration'
import { startRunner } from './run'

describe('runner stop confirmation after shared Codex tracking loss', () => {
    let stopSession: (sessionId: string, opts?: { processStartMarker?: string }) => ReturnType<Parameters<typeof startRunnerControlServer>[0]['stopSession']>
    let reportSession: Parameters<typeof startRunnerControlServer>[0]['onHappySessionWebhook']
    let spawnSession: Parameters<typeof startRunnerControlServer>[0]['spawnSession']
    let record: CodexRuntimeRecord
    let home: string
    let reopenRunner: () => Promise<void>

    beforeAll(async () => {
        home = mkdtempSync(join(tmpdir(), 'hapi-stop-confirm-'))
        const originalStateFile = configuration.runnerStateFile
        const captured = new Error('control handlers captured before runner networking')
        mocks.controlServer.mockImplementation(async handlers => {
            stopSession = handlers.stopSession
            reportSession = handlers.onHappySessionWebhook
            spawnSession = handlers.spawnSession
            throw captured
        })
        // Stop startup at control-server registration. Exercise its real closure
        // without installing process handlers, taking a lock, or connecting a hub.
        writeFileSync(join(home, 'runner.json.verified-exits.json'), JSON.stringify([{ id: 'exited' }]))
        reopenRunner = async () => {
            vi.spyOn(process, 'on').mockReturnValue(process)
            vi.spyOn(process, 'exit').mockImplementation(() => { throw captured })
            vi.stubEnv('HAPI_RUNNER_HANDOFF_FROM_PID', '')
            Object.defineProperty(configuration, 'runnerStateFile', { value: join(home, 'runner.json'), configurable: true })
            try {
                await expect(startRunner()).rejects.toBe(captured)
                expect(stopSession!).toBeTypeOf('function')
            } finally {
                Object.defineProperty(configuration, 'runnerStateFile', { value: originalStateFile, configurable: true })
                vi.restoreAllMocks()
                vi.unstubAllEnvs()
            }
        }
        await reopenRunner()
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
        mocks.captureScope.mockReturnValue({ pid: 4243, bootId: randomUUID(), members: { '4243': 'start' } })
        mocks.refreshScope.mockReturnValue('owned')
        mocks.stopScope.mockResolvedValue(false)
        mocks.startMarker.mockReset().mockReturnValue('generation')
        mocks.bootId.mockReset().mockReturnValue(randomUUID())
        mocks.runtimeAlive.mockReset().mockReturnValue(true)
        mocks.alive.mockReset().mockReturnValue(true)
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

    it.skipIf(process.platform !== 'linux')('captures only a runner detached child, keeps its scope after leader exit, and confirms descendants before archive', async () => {
        record.sessions = {}
        const child = Object.assign(new EventEmitter(), {
            pid: 4243, stdout: new EventEmitter(), stderr: new EventEmitter(), unref() {},
        })
        mocks.spawn.mockImplementationOnce(() => {
            setTimeout(() => reportSession('scope-confirmed', { hostPid: 4243, startedBy: 'runner', flavor: 'dsh' } as Parameters<typeof reportSession>[1]), 0)
            return child
        })
        await expect(spawnSession({ directory: home, agent: 'dsh', reservedSessionId: 'scope-requested' })).resolves.toMatchObject({ type: 'success' })
        expect(mocks.captureScope).toHaveBeenCalledExactlyOnceWith(4243, expect.any(String))
        child.emit('exit', 0, null)
        await expect(stopSession('scope-requested')).resolves.toBe('still_alive')
        await expect(stopSession('scope-confirmed')).resolves.toBe('still_alive')
        expect(mocks.stopScope).toHaveBeenCalled()
        mocks.stopScope.mockResolvedValue(true)
        await expect(stopSession('scope-confirmed')).resolves.toBe('stopped')
        await expect(stopSession('scope-requested')).resolves.toBe('already_gone')
    })

    it.skipIf(process.platform !== 'linux').each([undefined, 'old-generation'])('does not signal a stored scope through raw PID marker %s', async marker => {
        record.sessions = {}
        const pid = marker ? 4248 : 4246
        const sessionId = `new-scope-${pid}`
        const child = Object.assign(new EventEmitter(), {
            pid, stdout: new EventEmitter(), stderr: new EventEmitter(), unref() {},
        })
        mocks.spawn.mockImplementationOnce(() => {
            setTimeout(() => reportSession(sessionId, { hostPid: pid, startedBy: 'runner', flavor: 'dsh' } as Parameters<typeof reportSession>[1]), 0)
            return child
        })
        await spawnSession({ directory: home, agent: 'dsh', reservedSessionId: sessionId })
        mocks.stopScope.mockResolvedValue(true)
        vi.clearAllMocks()
        mocks.refreshScope.mockReturnValue('empty')
        await expect(stopSession(`PID-${pid}`, marker ? { processStartMarker: marker } : undefined)).resolves.toBe('unknown')
        expect(mocks.stopScope).not.toHaveBeenCalled()
        expect(mocks.kill).not.toHaveBeenCalled()
        mocks.alive.mockReturnValue(false)
        await expect(stopSession(`PID-${pid}`, { processStartMarker: 'generation' })).resolves.toBe('already_gone')
        expect(mocks.stopScope).toHaveBeenCalled()
    })

    it.skipIf(process.platform !== 'linux').each(['empty', 'owned'])('confirms a %s DSH scope despite an unreadable unrelated Codex record', async state => {
        record.sessions = {}
        const child = Object.assign(new EventEmitter(), {
            pid: state === 'owned' ? 4251 : 4250, stdout: new EventEmitter(), stderr: new EventEmitter(), unref() {},
        })
        mocks.spawn.mockImplementationOnce(() => {
            setTimeout(() => reportSession(`registry-dsh-${state}`, { hostPid: child.pid, startedBy: 'runner', flavor: 'dsh' } as Parameters<typeof reportSession>[1]), 0)
            return child
        })
        await spawnSession({ directory: home, agent: 'dsh', reservedSessionId: `registry-dsh-${state}` })
        child.emit('exit', 0, null)
        mocks.alive.mockReturnValue(false)
        mocks.refreshScope.mockReturnValue(state)
        mocks.stopScope.mockResolvedValue(true)
        if (state === 'owned') {
            record.pid = child.pid
            record.sessions = { sibling: { threadId: 'other', namespace: 'test', active: true } }
            mocks.alive.mockReturnValue(true)
            await stopSession(`registry-dsh-${state}`)
            mocks.alive.mockReturnValue(false)
            expect(mocks.stopScope).not.toHaveBeenCalled()
        }
        mocks.readRuntimes.mockRejectedValue(new Error('malformed unrelated record'))
        await expect(stopSession(`registry-dsh-${state}`)).resolves.toBe(state === 'empty' ? 'already_gone' : 'stopped')
    })

    it.skipIf(process.platform !== 'linux')('ignores stale Codex siblings when reaping a retained DSH scope', async () => {
        record.sessions = {}
        const child = Object.assign(new EventEmitter(), {
            pid: 4261, stdout: new EventEmitter(), stderr: new EventEmitter(), unref() {},
        })
        mocks.spawn.mockImplementationOnce(() => {
            setTimeout(() => reportSession('stale-registry-dsh', { hostPid: child.pid, startedBy: 'runner', flavor: 'dsh' } as Parameters<typeof reportSession>[1]), 0)
            return child
        })
        await spawnSession({ directory: home, agent: 'dsh', reservedSessionId: 'stale-registry-dsh' })
        child.emit('exit', 0, null)
        record.pid = child.pid
        record.sessions = { sibling: { threadId: 'other', namespace: 'test', active: true } }
        mocks.runtimeAlive.mockReturnValue(false)
        mocks.alive.mockReturnValue(false)
        mocks.stopScope.mockResolvedValue(true)
        await expect(stopSession('stale-registry-dsh')).resolves.toBe('stopped')
        expect(mocks.stopScope).toHaveBeenCalled()
    })

    it.skipIf(process.platform !== 'linux')('reaps a DSH scope despite a surviving app-server for a reused wrapper PID', async () => {
        record.sessions = {}
        const child = Object.assign(new EventEmitter(), {
            pid: 4264, stdout: new EventEmitter(), stderr: new EventEmitter(), unref() {},
        })
        mocks.spawn.mockImplementationOnce(() => {
            setTimeout(() => reportSession('orphan-server-dsh', { hostPid: child.pid, startedBy: 'runner', flavor: 'dsh' } as Parameters<typeof reportSession>[1]), 0)
            return child
        })
        await spawnSession({ directory: home, agent: 'dsh', reservedSessionId: 'orphan-server-dsh' })
        child.emit('exit', 0, null)
        record.pid = child.pid
        record.marker = 'previous-wrapper'
        record.serverPid = 5200
        record.serverMarker = 'server-generation'
        record.sessions = { sibling: { threadId: 'other', namespace: 'test', active: true } }
        mocks.runtimeAlive.mockReturnValue(true)
        mocks.alive.mockImplementation(pid => pid === 5200)
        mocks.stopScope.mockResolvedValue(true)
        await expect(stopSession('orphan-server-dsh')).resolves.toBe('stopped')
        expect(mocks.stopScope).toHaveBeenCalled()
    })

    it.skipIf(process.platform !== 'linux')('retries incomplete scope capture after a failed probe before the first webhook', async () => {
        record.sessions = {}
        const child = Object.assign(new EventEmitter(), {
            pid: 4265, stdout: new EventEmitter(), stderr: new EventEmitter(), unref() {},
        })
        mocks.captureScope.mockReturnValueOnce(null)
        mocks.spawn.mockImplementationOnce(() => {
            setTimeout(() => reportSession('retry-scope-dsh', { hostPid: child.pid, startedBy: 'runner', flavor: 'dsh' } as Parameters<typeof reportSession>[1]), 0)
            return child
        })
        await spawnSession({ directory: home, agent: 'dsh', reservedSessionId: 'retry-scope-dsh' })
        expect(mocks.captureScope).toHaveBeenCalledTimes(2)
        expect(mocks.captureScope.mock.calls[1]).toEqual(mocks.captureScope.mock.calls[0])
        child.emit('exit', 0, null)
        mocks.alive.mockReturnValue(false)
        mocks.stopScope.mockResolvedValue(true)
        await expect(stopSession('retry-scope-dsh')).resolves.toBe('stopped')
    })

    it.skipIf(process.platform !== 'linux').each(['marker', 'boot'])('refuses incomplete scope recapture after the launch %s changes', async changed => {
        record.sessions = {}
        // No descendant has supplied an inherited identity.
        mocks.refreshScope.mockReturnValue('unknown')
        const pid = changed === 'marker' ? 4266 : 4267
        const sessionId = `changed-launch-${changed}`
        const child = Object.assign(new EventEmitter(), {
            pid, stdout: new EventEmitter(), stderr: new EventEmitter(), unref() {},
        })
        mocks.captureScope.mockReturnValueOnce(null)
        mocks.spawn.mockImplementationOnce(() => {
            setTimeout(() => {
                if (changed === 'marker') mocks.startMarker.mockReturnValue('replacement-generation')
                else mocks.bootId.mockReturnValue(randomUUID())
                reportSession(sessionId, { hostPid: pid, startedBy: 'runner', flavor: 'dsh' } as Parameters<typeof reportSession>[1])
            }, 0)
            return child
        })
        await spawnSession({ directory: home, agent: 'dsh', reservedSessionId: sessionId })
        child.emit('exit', 0, null)
        mocks.alive.mockReturnValue(false)
        await expect(stopSession(sessionId)).resolves.toBe(changed === 'boot' ? 'already_gone' : 'still_alive')
        expect(mocks.captureScope).toHaveBeenCalledTimes(1)
        expect(mocks.stopScope).not.toHaveBeenCalled()
    })

    it.skipIf(process.platform !== 'linux')('retires naturally empty detached scopes without rescanning later stops', async () => {
        record.sessions = {}
        const child = Object.assign(new EventEmitter(), {
            pid: 4262, stdout: new EventEmitter(), stderr: new EventEmitter(), unref() {},
        })
        mocks.spawn.mockImplementationOnce(() => {
            setTimeout(() => reportSession('natural-dsh', { hostPid: child.pid, startedBy: 'runner', flavor: 'dsh' } as Parameters<typeof reportSession>[1]), 0)
            return child
        })
        await spawnSession({ directory: home, agent: 'dsh', reservedSessionId: 'natural-dsh' })
        child.emit('exit', 0, null)
        mocks.refreshScope.mockReturnValue('empty')
        await expect(stopSession('natural-dsh')).resolves.toBe('already_gone')
        mocks.refreshScope.mockClear()
        await expect(stopSession('natural-dsh')).resolves.toBe('already_gone')
        expect(mocks.refreshScope).not.toHaveBeenCalled()
        mocks.alive.mockReturnValue(false)
        await expect(stopSession('PID-4262', { processStartMarker: 'generation' })).resolves.toBe('already_gone')
    })

    it('does not capture a native scope for an externally started terminal session', () => {
        reportSession('terminal', { hostPid: 4244, startedBy: 'terminal', flavor: 'dsh' } as Parameters<typeof reportSession>[1])
        expect(mocks.captureScope).not.toHaveBeenCalled()
    })

    it.skipIf(process.platform !== 'linux').each(['boot', 'registry'])('fails startup on missing %s evidence', async failure => {
        const child = Object.assign(new EventEmitter(), {
            pid: 4270, stdout: new EventEmitter(), stderr: new EventEmitter(), unref() {},
        })
        if (failure === 'boot') mocks.bootId.mockReturnValue(null)
        else {
            mocks.spawn.mockReturnValueOnce(child)
            mocks.failScopeWrite.mockReturnValueOnce(true)
        }
        await expect(spawnSession({ directory: home, agent: 'dsh', reservedSessionId: 'failed-write' }))
            .resolves.toMatchObject({ type: 'error', errorMessage: expect.stringContaining(failure) })
        if (failure === 'boot') {
            expect(mocks.spawn).not.toHaveBeenCalled()
            expect(mocks.kill).not.toHaveBeenCalled()
            return
        }
        expect(mocks.kill).toHaveBeenCalledWith(child)
        mocks.refreshScope.mockReturnValue('empty')
        child.emit('exit', 1, null)
    })

    it.skipIf(process.platform !== 'linux')('retries a failed webhook write on an unchanged refresh and recovers the alias after restart', async () => {
        record.sessions = {}
        const child = Object.assign(new EventEmitter(), {
            pid: 4271, stdout: new EventEmitter(), stderr: new EventEmitter(), unref() {},
        })
        mocks.spawn.mockImplementationOnce(() => {
            setTimeout(() => {
                mocks.failScopeWrite.mockReturnValueOnce(true)
                reportSession('retry-alias', { hostPid: child.pid, startedBy: 'runner', flavor: 'dsh' } as Parameters<typeof reportSession>[1])
            }, 0)
            return child
        })
        await spawnSession({ directory: home, agent: 'dsh', reservedSessionId: 'retry-original' })
        const registry = () => readFileSync(join(home, 'runner.json.detached-scopes.json'), 'utf8')
        expect(registry()).not.toContain('retry-alias')
        await stopSession('unrelated')
        expect(registry()).toContain('retry-alias')
        child.emit('exit', 0, null)
        mocks.alive.mockReturnValue(false)
        await reopenRunner()
        mocks.stopScope.mockResolvedValue(true)
        await expect(stopSession('retry-alias')).resolves.toBe('stopped')
    })

    it.skipIf(process.platform !== 'linux').each(['exit', 'error'])('checks a missed launch after child %s and PID reuse across restart', async event => {
        record.sessions = {}
        const boot = mocks.bootId()
        const child = Object.assign(new EventEmitter(), {
            pid: 4273, stdout: new EventEmitter(), stderr: new EventEmitter(), unref() {},
        })
        mocks.captureScope.mockReturnValue(null)
        mocks.startMarker.mockReturnValue(null)
        mocks.refreshScope.mockReturnValue('unknown')
        mocks.spawn.mockImplementationOnce(() => {
            mocks.bootId.mockReturnValue(null)
            setTimeout(() => reportSession('short-dsh', { hostPid: child.pid, startedBy: 'runner', flavor: 'dsh' } as Parameters<typeof reportSession>[1]), 0)
            return child
        })
        await spawnSession({ directory: home, agent: 'dsh', reservedSessionId: 'short-dsh' })
        mocks.alive.mockReturnValue(false)
        if (event === 'exit') child.emit('exit', 0, null)
        else child.emit('error', new Error('tracking lost'))
        mocks.bootId.mockReturnValue(boot)
        mocks.alive.mockReturnValue(true)
        await reopenRunner()
        const probe = vi.spyOn(process, 'kill').mockReturnValue(true)
        try {
            await expect(stopSession('short-dsh')).resolves.toBe('still_alive')
            mocks.refreshScope.mockReturnValue('empty')
            probe.mockImplementationOnce(() => { throw Object.assign(new Error(), { code: 'EPERM' }) })
            await expect(stopSession('short-dsh')).resolves.toBe('still_alive')
            if (event === 'error') {
                await expect(stopSession('short-dsh')).resolves.toBe('still_alive')
                probe.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }) })
            }
            await expect(stopSession('short-dsh')).resolves.toBe('already_gone')
            expect(mocks.stopScope).not.toHaveBeenCalled()
            expect(mocks.kill).not.toHaveBeenCalled()
            expect(probe.mock.calls.every(([pid, signal]) => pid === child.pid && signal === 0)).toBe(true)
        } finally { probe.mockRestore() }
    })

    it.skipIf(process.platform !== 'linux').each(['generation', 'previous'])('binds an adopted ID only to its retained generation (%s)', async wrapperStartMarker => {
        record.sessions = {}
        const pid = 4274
        const file = join(home, 'runner.json.detached-scopes.json')
        const scope = { pid, bootId: mocks.bootId(), members: { [pid]: 'start' } }
        writeFileSync(file, JSON.stringify([{ pid, sessionIds: [], wrapperStartMarker, scope }]))
        await reopenRunner()
        const id = 'adopted-' + wrapperStartMarker
        reportSession(id, { hostPid: pid, startedBy: 'runner', flavor: 'dsh', hostStartMarker: 'generation' } as Parameters<typeof reportSession>[1])
        expect(JSON.parse(readFileSync(file, 'utf8'))[0].sessionIds).toEqual(wrapperStartMarker === 'generation' ? [id] : [])
        mocks.alive.mockReturnValue(false)
        await reopenRunner()
        await expect(stopSession('PID-4274')).resolves.toBe('unknown')
        expect(mocks.stopScope).not.toHaveBeenCalled()
        expect(mocks.kill).not.toHaveBeenCalled()
        if (wrapperStartMarker === 'generation') {
            mocks.stopScope.mockResolvedValue(true)
            await stopSession(id)
            expect(mocks.stopScope).toHaveBeenCalledWith(scope)
        }
    })

    it.skipIf(process.platform !== 'linux')('requires a verified replacement and a complete empty scan while the PID remains live', async () => {
        record.sessions = {}
        const entry = { pid: 4275, sessionIds: ['reused'], bootId: mocks.bootId(), scopeId: mocks.bootId(), scope: null, wrapperStartMarker: 'old' }
        writeFileSync(join(home, 'runner.json.detached-scopes.json'), JSON.stringify([entry]))
        await reopenRunner()
        const probe = vi.spyOn(process, 'kill').mockReturnValue(true)
        try {
            mocks.startMarker.mockReturnValue(null)
            mocks.refreshScope.mockReturnValue('empty')
            await expect(stopSession('reused')).resolves.toBe('still_alive')
            mocks.startMarker.mockReturnValue('replacement')
            mocks.refreshScope.mockReturnValue('unknown')
            await expect(stopSession('reused')).resolves.toBe('still_alive')
            mocks.refreshScope.mockReturnValue('empty')
            await expect(stopSession('reused')).resolves.toBe('already_gone')
            expect(mocks.kill).not.toHaveBeenCalled()
            expect(mocks.stopScope).not.toHaveBeenCalled()
            expect(probe.mock.calls.every(([, signal]) => signal === 0)).toBe(true)
        } finally { probe.mockRestore() }
    })

    it.skipIf(process.platform !== 'linux')('recovers an incomplete scope only through verified surviving members on the same boot', async () => {
        record.sessions = {}
        const scopeId = randomUUID()
        const file = join(home, 'runner.json.detached-scopes.json')
        const entry = { pid: 4272, sessionIds: ['incomplete'], bootId: mocks.bootId(), scopeId, scope: null }
        writeFileSync(file, JSON.stringify([entry]))
        mocks.alive.mockReturnValue(false)
        await reopenRunner()
        mocks.refreshScope.mockReturnValue('empty')
        const probe = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(), { code: 'EPERM' }) })
        try {
            await expect(stopSession('incomplete')).resolves.toBe('still_alive')
        } finally { probe.mockRestore() }
        mocks.refreshScope.mockReturnValue('owned')
        mocks.stopScope.mockResolvedValue(true)
        await expect(stopSession('incomplete')).resolves.toBe('stopped')
        expect(mocks.stopScope).toHaveBeenCalledWith(expect.objectContaining({ scopeId, pid: entry.pid }))
    })

    it.skipIf(process.platform !== 'linux')('limits an unreadable scope file to possible DSH targets', async () => {
        writeFileSync(join(home, 'runner.json.detached-scopes.json'), '{')
        await reopenRunner()
        await expect(stopSession('target')).resolves.toBe('stopped')
        record.sessions = {}
        await expect(stopSession('target')).resolves.toBe('already_gone')
        await expect(stopSession('exited')).resolves.toBe('still_alive')
        const other = Object.assign(new EventEmitter(), {
            pid: 4263, stdout: new EventEmitter(), stderr: new EventEmitter(), unref() {},
        })
        mocks.spawn.mockImplementationOnce(() => {
            setTimeout(() => reportSession('exited-cursor', { hostPid: other.pid, startedBy: 'runner', flavor: 'cursor' } as Parameters<typeof reportSession>[1]), 0)
            return other
        })
        await spawnSession({ directory: home, agent: 'cursor', reservedSessionId: 'exited-cursor' })
        other.emit('exit', 0, null)
        await expect(stopSession('exited-cursor')).resolves.toBe('already_gone')
        await reopenRunner()
        await expect(stopSession('exited-cursor')).resolves.toBe('already_gone')
        mocks.spawn.mockClear()
        await expect(spawnSession({ directory: home, agent: 'dsh', reservedSessionId: 'unreadable-dsh' }))
            .resolves.toMatchObject({ type: 'error' })
        expect(mocks.spawn).not.toHaveBeenCalled()
        mocks.alive.mockReturnValue(false)
        mocks.stopScope.mockResolvedValue(true)
        await expect(stopSession('unreadable-dsh')).resolves.toBe('still_alive')
        expect(mocks.kill).not.toHaveBeenCalled()
    })
})
