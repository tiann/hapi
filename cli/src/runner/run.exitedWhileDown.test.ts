import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { startRunnerControlServer } from './controlServer'

const mocks = vi.hoisted(() => ({
    controlServer: vi.fn(),
    getOrCreateMachine: vi.fn(),
    reportExit: vi.fn(),
}))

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
vi.mock('@/utils/process', async importOriginal => ({
    ...await importOriginal<typeof import('@/utils/process')>(),
    isWindows: () => false,
    isProcessAlive: (pid: number) => pid === PID_ALIVE,
    getProcessStartMarker: () => 'generation',
    getProcessThreadGroupId: () => null,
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
                reportExitWhileRunnerDown: mocks.reportExit,
            }),
        }),
    },
}))

import { configuration } from '@/configuration'
import { startRunner } from './run'

const PID_ALIVE = 5000
const PID_GONE = 5001
const alive = { requestedSessionId: 'alive', confirmedSessionId: 'alive', pid: PID_ALIVE, processStartMarker: 'generation' }
const gone = { requestedSessionId: 'reserved', confirmedSessionId: 'gone', pid: PID_GONE, processStartMarker: 'generation' }
const pidReused = { requestedSessionId: 'pid reused', confirmedSessionId: 'pid reused', pid: PID_ALIVE, processStartMarker: 'older generation' }

describe('sessions that died while no runner was watching', () => {
    const exited = new Error('process.exit')
    let home: string
    let recordsFile: string
    let requestShutdown: Parameters<typeof startRunnerControlServer>[0]['requestShutdown']
    const persistedSessions = () => (JSON.parse(readFileSync(recordsFile, 'utf8')) as Array<{ confirmedSessionId: string }>)
        .map((record) => record.confirmedSessionId)

    beforeEach(() => {
        vi.clearAllMocks()
        home = mkdtempSync(join(tmpdir(), 'hapi-exited-while-down-'))
        const stateFile = join(home, 'runner.json')
        recordsFile = `${stateFile}.resume-processes.json`
        writeFileSync(recordsFile, JSON.stringify([gone, pidReused, alive]))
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
        vi.restoreAllMocks()
        vi.unstubAllEnvs()
        rmSync(home, { recursive: true, force: true })
    })

    it('stay recorded until the hub has confirmed them, also if the first start after a boot does not reach it', async () => {
        mocks.getOrCreateMachine.mockRejectedValueOnce(new Error('getaddrinfo EAI_AGAIN'))
        await expect(startRunner()).rejects.toBe(exited)
        expect(mocks.reportExit).not.toHaveBeenCalled()
        expect(persistedSessions()).toEqual(['gone', 'pid reused', 'alive'])

        const confirm: Array<() => void> = []
        mocks.reportExit.mockImplementation(() => new Promise<void>((resolve) => confirm.push(resolve)))
        mocks.getOrCreateMachine.mockResolvedValue({ id: 'machine-1' })
        const running = startRunner()
        await vi.waitFor(() => expect(mocks.reportExit).toHaveBeenCalledTimes(3))
        expect(mocks.reportExit.mock.calls).toEqual([
            [{ sid: 'reserved', pid: PID_GONE, processStartMarker: 'generation' }],
            [{ sid: 'gone', pid: PID_GONE, processStartMarker: 'generation' }],
            [{ sid: 'pid reused', pid: PID_ALIVE, processStartMarker: 'older generation' }],
        ])

        confirm[0]!()
        confirm[2]!()
        await vi.waitFor(() => expect(persistedSessions()).toEqual(['gone', 'alive']))
        confirm[1]!()
        await vi.waitFor(() => expect(persistedSessions()).toEqual(['alive']))

        requestShutdown()
        await expect(running).rejects.toBe(exited)
    })
})
