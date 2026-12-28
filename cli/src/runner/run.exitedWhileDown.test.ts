import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os, { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { startRunnerControlServer } from './controlServer'
import type { Moment } from '@/utils/process'

const mocks = vi.hoisted(() => ({
    controlServer: vi.fn(),
    getOrCreateMachine: vi.fn(),
    reportExit: vi.fn(),
    stopLeftovers: vi.fn(),
    probeLeftovers: vi.fn(),
}))
/** PID -> start marker */
const processes = vi.hoisted(() => new Map<number, string>())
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
vi.mock('@/modules/common/cursorModelsPrewarm', () => ({ scheduleCursorModelsPrewarm: () => {} }))
vi.mock('@/runner/orphanReap', () => ({
    reapRunnerSpawnedOrphans: async () => null,
    findStopSessionOrphanTargets: vi.fn(),
}))
vi.mock('@/codex/shared/registry', () => ({ readRuntimes: async () => [], findRuntime: async () => undefined }))
vi.mock('@/utils/process', async importOriginal => ({
    ...await importOriginal<typeof import('@/utils/process')>(),
    isWindows: () => process.platform === 'win32',
    isProcessAlive: (pid: number) => processes.has(pid),
    isZombie: (pid: number) => zombies.has(pid),
    getSystemBootId: () => BOOT,
    probeProcessLiveness: (pid: number) => pid === PID_UNCLEAR ? 'unknown' : processes.has(pid) ? 'alive' : 'exited',
    getProcessStartMarker: (pid: number) => processes.get(pid) ?? null,
    getProcessThreadGroupId: () => null,
    stopLeftoverProcesses: mocks.stopLeftovers,
    probeLeftoverProcesses: mocks.probeLeftovers,
}))
vi.mock('@/api/api', () => ({
    ApiClient: {
        create: async () => ({
            getOrCreateMachine: mocks.getOrCreateMachine,
            machineSyncClient: () => ({
                setRPCHandlers: vi.fn(),
                connect: vi.fn(),
                shutdown: vi.fn(),
                updateRunnerState: async () => {},
                reportExitUntilConfirmed: mocks.reportExit,
            }),
        }),
    },
}))

import { configuration } from '@/configuration'
import { startRunner } from './run'

const PID_ALIVE = 5000
const PID_GONE = 5001
const PID_UNCLEAR = 5002
const BOOT = '11111111-1111-4111-8111-111111111111'
const EARLIER_BOOT = '22222222-2222-4222-8222-222222222222'
const alive = { requestedSessionId: 'alive', confirmedSessionId: 'alive', pid: PID_ALIVE, processStartMarker: 'generation' }
const unclear = { requestedSessionId: 'unclear', confirmedSessionId: 'unclear', pid: PID_UNCLEAR, processStartMarker: 'generation' }
const gone = { requestedSessionId: 'reserved', confirmedSessionId: 'gone', pid: PID_GONE, processStartMarker: 'generation' }
const pidReused = { requestedSessionId: 'pid reused', confirmedSessionId: 'pid reused', pid: PID_ALIVE, processStartMarker: 'older generation', bootId: EARLIER_BOOT }

describe('sessions that died while no runner was watching', () => {
    const exited = new Error('process.exit')
    let home: string
    let recordsFile: string
    let verifiedExitsFile: string
    let requestShutdown: Parameters<typeof startRunnerControlServer>[0]['requestShutdown']
    const persistedSessions = () => (JSON.parse(readFileSync(recordsFile, 'utf8')) as Array<{ confirmedSessionId: string }>)
        .map((record) => record.confirmedSessionId)
    const verifiedExits = () => JSON.parse(readFileSync(verifiedExitsFile, 'utf8'))
    const leftoversFile = (pid?: number) => `${join(home, 'runner.json')}.leftovers.${pid ? `${pid}-generation.json` : ''}`

    beforeEach(() => {
        // Every shutdown leaves a timer that would end the process during a later test.
        vi.useFakeTimers({ toFake: ['setTimeout'], shouldAdvanceTime: true })
        vi.clearAllMocks()
        processes.clear()
        processes.set(PID_ALIVE, 'generation')
        zombies.clear()
        mocks.stopLeftovers.mockResolvedValue(true)
        mocks.probeLeftovers.mockReturnValue('none')
        home = mkdtempSync(join(tmpdir(), 'hapi-exited-while-down-'))
        const stateFile = join(home, 'runner.json')
        recordsFile = `${stateFile}.resume-processes.json`
        verifiedExitsFile = `${stateFile}.verified-exits.json`
        writeFileSync(recordsFile, JSON.stringify([gone, pidReused, alive, unclear]))
        Object.defineProperty(configuration, 'runnerStateFile', { value: stateFile, configurable: true })
        vi.spyOn(process, 'on').mockReturnValue(process)
        vi.spyOn(process, 'exit').mockImplementation(() => { throw exited })
        vi.stubEnv('HAPI_RUNNER_HANDOFF_FROM_PID', '')
        vi.stubEnv('HAPI_RUNNER_HEARTBEAT_INTERVAL', '3600000')
        mocks.controlServer.mockImplementation(async (handlers: Parameters<typeof startRunnerControlServer>[0]) => {
            requestShutdown = handlers.requestShutdown
            return { port: 0, stop: async () => {} }
        })
    })

    afterEach(() => {
        vi.useRealTimers()
        vi.restoreAllMocks()
        vi.unstubAllEnvs()
        rmSync(home, { recursive: true, force: true })
    })

    it('stay recorded until the hub has confirmed them, also if the first start after a boot does not reach it', async () => {
        mocks.getOrCreateMachine.mockRejectedValueOnce(new Error('getaddrinfo EAI_AGAIN'))
        await expect(startRunner()).rejects.toBe(exited)
        expect(mocks.reportExit).not.toHaveBeenCalled()
        expect(persistedSessions()).toEqual(['gone', 'pid reused', 'alive', 'unclear'])
        expect(verifiedExits()).toEqual(['reserved', 'gone'])

        processes.set(PID_GONE, 'another process')
        const confirm = new Map<string, () => void>()
        mocks.reportExit.mockImplementation(({ sid }) => new Promise<void>((resolve) => confirm.set(sid, resolve)))
        mocks.getOrCreateMachine.mockResolvedValue({ id: 'machine-1' })
        const running = startRunner()
        await vi.waitFor(() => expect(mocks.reportExit).toHaveBeenCalledTimes(3))
        expect(mocks.reportExit.mock.calls.map(([notice]) => notice)).toEqual(expect.arrayContaining([
            { sid: 'reserved', pid: PID_GONE, processStartMarker: 'generation', whileRunnerDown: true, killed: true },
            { sid: 'gone', pid: PID_GONE, processStartMarker: 'generation', whileRunnerDown: true, killed: true },
            { sid: 'pid reused', pid: PID_ALIVE, processStartMarker: 'older generation', whileRunnerDown: true },
        ]))

        confirm.get('reserved')!()
        confirm.get('pid reused')!()
        await vi.waitFor(() => expect(persistedSessions()).toEqual(['gone', 'alive', 'unclear']))
        confirm.get('gone')!()
        await vi.waitFor(() => expect(persistedSessions()).toEqual(['alive', 'unclear']))
        expect(verifiedExits()).toEqual(['reserved', 'gone'])

        requestShutdown()
        await expect(running).rejects.toBe(exited)
    })

    it('stay recorded, but are not reported, if something that they left may be running, unless that was before a reboot', async () => {
        mocks.stopLeftovers.mockResolvedValue(false)
        const killed = (id: string, bootId?: string) => ({ ...gone, requestedSessionId: id, confirmedSessionId: id, bootId })
        writeFileSync(recordsFile, JSON.stringify([
            { ...killed('same boot', BOOT), lastSeen: { time: 1234, uptime: 0 } },
            killed('boot unknown'),
            killed('earlier boot', EARLIER_BOOT),
            pidReused,
        ]))
        mocks.reportExit.mockReturnValue(new Promise<void>(() => {}))
        mocks.getOrCreateMachine.mockResolvedValue({ id: 'machine-1' })
        const running = startRunner()
        await vi.waitFor(() => expect(mocks.reportExit).toHaveBeenCalledTimes(2))
        expect(mocks.reportExit.mock.calls.map(([notice]) => notice.sid)).toEqual(['earlier boot', 'pid reused'])
        expect(persistedSessions()).toEqual(['same boot', 'boot unknown', 'earlier boot', 'pid reused'])
        expect(verifiedExits()).toEqual(['same boot', 'boot unknown', 'earlier boot'])
        await vi.waitFor(() => expect(mocks.stopLeftovers.mock.calls).toEqual([
            [PID_GONE, { lastSeen: { time: 1234, uptime: 0 }, sessionIds: ['same boot'] }, expect.anything()],
            [PID_GONE, { sessionIds: ['boot unknown'] }, expect.anything()]
        ]))

        requestShutdown()
        await expect(running).rejects.toBe(exited)
    })

    it('are recognized although nobody has collected their processes', async () => {
        writeFileSync(recordsFile, JSON.stringify([alive]))
        zombies.add(PID_ALIVE)
        mocks.reportExit.mockResolvedValue(undefined)
        mocks.getOrCreateMachine.mockResolvedValue({ id: 'machine-1' })
        const running = startRunner()
        await vi.waitFor(() => expect(mocks.reportExit).toHaveBeenCalledExactlyOnceWith({
            sid: 'alive', pid: PID_ALIVE, processStartMarker: 'generation', whileRunnerDown: true, killed: true
        }))
        requestShutdown()
        await expect(running).rejects.toBe(exited)
    })

    it('stay dead for the next runner if they were killed, even if their PID is in use again', async () => {
        writeFileSync(recordsFile, JSON.stringify([
            { ...alive, killed: true, bootId: BOOT },
            { ...gone, killed: true, bootId: EARLIER_BOOT },
            unclear,
        ]))
        writeFileSync(leftoversFile(PID_ALIVE), '[[123,1000]]')
        writeFileSync(leftoversFile(PID_GONE), '[[123,1000]]')
        let found: unknown
        mocks.stopLeftovers.mockImplementation(async (_pid, _child, leftovers) => {
            found = leftovers.read()
            return false
        })
        let confirm!: () => void
        mocks.reportExit.mockReturnValue(new Promise<void>((resolve) => { confirm = resolve }))
        mocks.getOrCreateMachine.mockResolvedValue({ id: 'machine-1' })
        const running = startRunner()
        await vi.waitFor(() => expect(mocks.reportExit).toHaveBeenCalledTimes(2))
        expect(mocks.reportExit.mock.calls.map(([{ sid, killed }]) => [sid, killed])).toEqual([['reserved', true], ['gone', true]])
        expect(mocks.stopLeftovers).toHaveBeenCalledExactlyOnceWith(PID_ALIVE, { sessionIds: ['alive'] }, expect.anything())
        expect(found).toEqual([[123, 1000]])
        expect(persistedSessions()).toEqual(['alive', 'gone', 'unclear'])

        confirm()
        await vi.waitFor(() => expect(persistedSessions()).toEqual(['alive', 'unclear']))
        expect(readdirSync(home).filter((name) => join(home, name).startsWith(leftoversFile()))).toEqual([basename(leftoversFile(PID_ALIVE))])

        requestShutdown()
        await expect(running).rejects.toBe(exited)
    })

    it('do not hold up the others while something that they left is being stopped', async () => {
        let finish!: (isGone: boolean) => void
        mocks.stopLeftovers.mockReturnValue(new Promise((resolve) => { finish = resolve }))
        mocks.reportExit.mockResolvedValue(undefined)
        mocks.getOrCreateMachine.mockResolvedValue({ id: 'machine-1' })
        const running = startRunner()
        await vi.waitFor(() => expect(mocks.reportExit).toHaveBeenCalledTimes(1))
        await vi.waitFor(() => expect(persistedSessions()).toEqual(['gone', 'alive', 'unclear']))

        finish(true)
        await vi.waitFor(() => expect(persistedSessions()).toEqual(['alive', 'unclear']))
        expect(mocks.reportExit.mock.calls.map(([notice]) => notice.sid)).toEqual(['pid reused', 'reserved', 'gone'])

        requestShutdown()
        await expect(running).rejects.toBe(exited)
    })

    it('are reported as killed if the machine was not restarted, also by a later start', async () => {
        const died = (id: string, record: { pid?: number; bootId?: string; lastSeen?: Moment }) => ({ ...gone, requestedSessionId: id, confirmedSessionId: id, ...record })
        const justNow = { time: Date.now(), uptime: os.uptime() }
        const longAgo = { time: 1234, uptime: 0 }
        mocks.probeLeftovers.mockImplementation((pid) => pid === PID_GONE + 10 ? 'left' : 'none')
        writeFileSync(leftoversFile(PID_GONE + 20), '[[123,1000]]')
        writeFileSync(recordsFile, JSON.stringify([
            died('same boot', { bootId: BOOT, lastSeen: longAgo }),
            died('earlier boot', { bootId: EARLIER_BOOT, lastSeen: justNow }),
            died('seen since the boot', { lastSeen: justNow }),
            died('seen before the boot', { lastSeen: longAgo }),
            died('seen before the boot, although the clock was set back', { lastSeen: { ...justNow, uptime: os.uptime() + 1000 } }),
            died('its agent is still running', { pid: PID_GONE + 10, lastSeen: longAgo }),
            died('its command may still be running', { pid: PID_GONE + 20, lastSeen: longAgo }),
            died('boot unknown', {}),
        ]))
        mocks.getOrCreateMachine.mockRejectedValueOnce(new Error('getaddrinfo EAI_AGAIN'))
        await expect(startRunner()).rejects.toBe(exited)

        mocks.reportExit.mockReturnValue(new Promise<void>(() => {}))
        mocks.getOrCreateMachine.mockResolvedValue({ id: 'machine-1' })
        const running = startRunner()
        await vi.waitFor(() => expect(mocks.reportExit).toHaveBeenCalledTimes(8))
        expect(Object.fromEntries(mocks.reportExit.mock.calls.map(([{ sid, killed }]) => [sid, killed]))).toEqual({
            'same boot': true,
            'earlier boot': undefined,
            'seen since the boot': true,
            'seen before the boot': undefined,
            'seen before the boot, although the clock was set back': undefined,
            'its agent is still running': true,
            'its command may still be running': true,
            'boot unknown': true
        })

        requestShutdown()
        await expect(running).rejects.toBe(exited)
    })

    it.each([
        { platform: 'linux', isExit: false },
        { platform: 'darwin', isExit: true },
        { platform: 'win32', isExit: true },
    ])('on $platform, a different start time alone proves the exit of a live PID: $isExit', async ({ platform, isExit }) => {
        vi.spyOn(process, 'platform', 'get').mockReturnValue(platform as NodeJS.Platform)
        const reused = (id: string, bootId?: string) => ({ ...pidReused, requestedSessionId: id, confirmedSessionId: id, bootId })
        writeFileSync(recordsFile, JSON.stringify([
            reused('same boot', BOOT),
            reused('boot unknown'),
            { ...gone, requestedSessionId: 'gone' },
        ]))
        mocks.reportExit.mockResolvedValue(undefined)
        mocks.getOrCreateMachine.mockResolvedValue({ id: 'machine-1' })
        const reported = isExit ? ['same boot', 'boot unknown', 'gone'] : ['gone']
        const running = startRunner()
        await vi.waitFor(() => expect(mocks.reportExit).toHaveBeenCalledTimes(reported.length))
        expect(mocks.reportExit.mock.calls.map(([notice]) => notice.sid)).toEqual(reported)
        // Only of this process: others that it started may still be running.
        expect(mocks.stopLeftovers.mock.calls.map(([, { sessionIds }]) => sessionIds)).toEqual(reported.map((sid) => [sid]))
        await vi.waitFor(() => expect(persistedSessions()).toEqual([]))

        requestShutdown()
        await expect(running).rejects.toBe(exited)
    })
})
