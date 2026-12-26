import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
    acquireRunnerLock: vi.fn(),
    releaseRunnerLock: vi.fn(),
    installedMtime: vi.fn<() => number>(),
}))

vi.mock('./controlServer', () => ({ startRunnerControlServer: async () => ({ port: 0, stop: async () => {} }) }))
vi.mock('./controlClient', () => ({
    isRunnerRunningCurrentlyInstalledHappyVersion: async () => false,
    stopRunner: async () => {},
    getInstalledCliMtimeMs: mocks.installedMtime,
    waitForRunnerHandoff: async () => false,
    cleanupRunnerState: async () => {},
}))
vi.mock('@/persistence', async importOriginal => ({
    ...await importOriginal<typeof import('@/persistence')>(),
    acquireRunnerLock: mocks.acquireRunnerLock,
    releaseRunnerLock: mocks.releaseRunnerLock,
}))
vi.mock('@/ui/auth', () => ({ authAndSetupMachineIfNeeded: async () => ({ machineId: 'machine' }) }))
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), debugLargeJson: vi.fn(), warn: vi.fn() } }))
vi.mock('@/ui/doctor', () => ({ getEnvironmentInfo: () => ({}) }))
vi.mock('@/modules/common/cursorModelsPrewarm', () => ({ scheduleCursorModelsPrewarm: () => {} }))
vi.mock('@/utils/spawnHappyCLI', () => ({ spawnHappyCLI: vi.fn() }))
vi.mock('@/api/api', () => ({
    ApiClient: {
        create: async () => ({
            getOrCreateMachine: async () => ({ id: 'machine-1' }),
            machineSyncClient: () => ({
                setRPCHandlers: vi.fn(),
                connect: vi.fn(),
                shutdown: vi.fn(),
                updateRunnerState: async () => {},
                reportSessionChildExited: vi.fn(),
            }),
        }),
    },
}))

import { configuration } from '@/configuration'
import { startRunner } from './run'

const home = mkdtempSync(join(tmpdir(), 'hapi-handoff-lock-'))

afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
})

it('exits with an error when a failed handoff cannot take the lock back', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
    vi.spyOn(process, 'on').mockReturnValue(process)
    vi.stubEnv('HAPI_RUNNER_HANDOFF_FROM_PID', '')
    vi.stubEnv('HAPI_RUNNER_HEARTBEAT_INTERVAL', '10')
    vi.stubEnv('HAPI_DISABLE_VERSION_HANDOFF', '')
    Object.defineProperty(configuration, 'runnerStateFile', { value: join(home, 'runner.json'), configurable: true })
    mocks.installedMtime.mockReturnValueOnce(1).mockReturnValue(2)
    mocks.acquireRunnerLock.mockResolvedValueOnce({}).mockRejectedValue(new Error('read-only file system'))

    // The runner keeps waiting for a shutdown request, so its promise stays pending.
    void startRunner()

    await vi.waitFor(() => expect(exit).toHaveBeenCalled())
    expect(mocks.releaseRunnerLock).toHaveBeenCalledOnce()
    expect(mocks.acquireRunnerLock).toHaveBeenCalledTimes(2)
    expect(exit.mock.calls).toEqual([[1]])
})
