import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { startRunnerControlServer } from './controlServer'

const mocks = vi.hoisted(() => ({
    controlServer: vi.fn(),
    spawnHappyCLI: vi.fn(),
}))

vi.mock('./controlServer', () => ({ startRunnerControlServer: mocks.controlServer }))
vi.mock('./controlClient', () => ({
    isRunnerRunningCurrentlyInstalledHappyVersion: async () => false,
    stopRunner: async () => {},
}))
vi.mock('@/utils/spawnHappyCLI', () => ({ spawnHappyCLI: mocks.spawnHappyCLI }))
vi.mock('@/agent/agentAvailability', () => ({
    getAgentAvailability: () => ({ available: true }),
    agentUnavailableMessage: () => 'unavailable',
}))
vi.mock('@/persistence', async (importOriginal) => ({
    ...await importOriginal<typeof import('@/persistence')>(),
    acquireRunnerLock: async () => ({}),
}))
vi.mock('@/ui/auth', () => ({ authAndSetupMachineIfNeeded: async () => ({ machineId: 'machine-1' }) }))
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), debugLargeJson: vi.fn(), warn: vi.fn() } }))
vi.mock('@/ui/doctor', () => ({ getEnvironmentInfo: () => ({}) }))

import { configuration } from '@/configuration'
import { startRunner } from './run'

describe('runner spawnSession no-PID handling', () => {
    let spawnSession: Parameters<typeof startRunnerControlServer>[0]['spawnSession']
    let home: string

    beforeAll(async () => {
        home = mkdtempSync(join(tmpdir(), 'hapi-runner-nopid-'))
        const originalStateFile = configuration.runnerStateFile
        const captured = new Error('control handlers captured before runner networking')
        mocks.controlServer.mockImplementation(async (handlers) => {
            spawnSession = handlers.spawnSession
            throw captured
        })
        vi.spyOn(process, 'on').mockReturnValue(process)
        vi.spyOn(process, 'exit').mockImplementation(() => {
            throw captured
        })
        vi.stubEnv('HAPI_RUNNER_HANDOFF_FROM_PID', '')
        Object.defineProperty(configuration, 'runnerStateFile', {
            value: join(home, 'runner.json'),
            configurable: true,
        })
        try {
            await expect(startRunner()).rejects.toBe(captured)
            expect(spawnSession!).toBeTypeOf('function')
        } finally {
            Object.defineProperty(configuration, 'runnerStateFile', {
                value: originalStateFile,
                configurable: true,
            })
            vi.restoreAllMocks()
            vi.unstubAllEnvs()
        }
    })

    afterAll(() => {
        rmSync(home, { recursive: true, force: true })
    })

    it('marks childStarted: false when spawnHappyCLI returns no PID so resume stays retryable', async () => {
        const fakeChild = Object.assign(new EventEmitter(), {
            pid: undefined,
            stderr: new EventEmitter(),
            stdout: new EventEmitter(),
        })
        mocks.spawnHappyCLI.mockImplementationOnce(() => {
            setImmediate(() => {
                fakeChild.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }))
            })
            return fakeChild
        })

        const result = await spawnSession({
            directory: home,
            agent: 'hermes',
            existingSessionId: 'hermes-row-1',
            resumeSessionId: 'hermes-native-1',
        })

        expect(result).toEqual({
            type: 'error',
            errorMessage: expect.stringContaining('Failed to spawn HAPI process - no PID returned'),
            childStarted: false,
        })
    })
})
