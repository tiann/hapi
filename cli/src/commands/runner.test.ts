import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
    checkIfRunnerRunningMock,
    readRunnerStateMock,
    listRunnerSessionsMock,
    stopRunnerMock,
    stopRunnerSessionMock,
    spawnHappyCLIMock,
    startRunnerMock,
    getLatestRunnerLogMock,
    runDoctorCommandMock,
    initializeTokenMock,
    existsSyncMock,
    statSyncMock
} = vi.hoisted(() => ({
    checkIfRunnerRunningMock: vi.fn(),
    readRunnerStateMock: vi.fn(async (): Promise<{ pid: number; startTime: string } | null> => null),
    listRunnerSessionsMock: vi.fn(async () => []),
    stopRunnerMock: vi.fn(async (): Promise<'unverified' | void> => {}),
    stopRunnerSessionMock: vi.fn(async (_sessionId: string): Promise<'stopped' | 'already_gone' | 'still_alive'> => 'stopped'),
    spawnHappyCLIMock: vi.fn((): { unref: () => void; pid?: number; exitCode?: number | null } => ({ unref: vi.fn() })),
    startRunnerMock: vi.fn(async () => {}),
    getLatestRunnerLogMock: vi.fn(async () => null),
    runDoctorCommandMock: vi.fn(async () => {}),
    initializeTokenMock: vi.fn(async () => {}),
    existsSyncMock: vi.fn(() => true),
    statSyncMock: vi.fn(() => ({ isDirectory: () => true }))
}))

vi.mock('node:fs', async () => {
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
    return {
        ...actual,
        existsSync: existsSyncMock,
        statSync: statSyncMock
    }
})

vi.mock('@/runner/controlClient', () => ({
    checkIfRunnerRunning: checkIfRunnerRunningMock,
    listRunnerSessions: listRunnerSessionsMock,
    stopRunner: stopRunnerMock,
    stopRunnerSession: stopRunnerSessionMock
}))

vi.mock('@/persistence', () => ({ readRunnerState: readRunnerStateMock }))

vi.mock('@/utils/spawnHappyCLI', () => ({
    spawnHappyCLI: spawnHappyCLIMock
}))

vi.mock('@/runner/run', () => ({
    startRunner: startRunnerMock
}))

vi.mock('@/ui/logger', () => ({
    getLatestRunnerLog: getLatestRunnerLogMock
}))

vi.mock('@/ui/doctor', () => ({
    runDoctorCommand: runDoctorCommandMock
}))

vi.mock('@/ui/tokenInit', () => ({
    initializeToken: initializeTokenMock
}))

import { runnerCommand } from './runner'

function createContext(commandArgs: string[]) {
    return {
        args: ['runner', ...commandArgs],
        commandArgs
    }
}

describe('runnerCommand start', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        existsSyncMock.mockReturnValue(true)
        statSyncMock.mockReturnValue({ isDirectory: () => true })
    })

    it('stops an existing runner before starting a new detached runner', async () => {
        const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)
        checkIfRunnerRunningMock
            .mockResolvedValueOnce(true)
            .mockResolvedValueOnce(false)
            .mockResolvedValueOnce(true)

        try {
            await expect(runnerCommand.run(createContext(['start', '--workspace-root', '/workspace']))).rejects.toThrow('process.exit:0')

            expect(stopRunnerMock).toHaveBeenCalledOnce()
            expect(spawnHappyCLIMock).toHaveBeenCalledWith(['runner', 'start-sync', '--workspace-root', '/workspace'], {
                detached: true,
                stdio: 'ignore',
                env: process.env
            })
            expect(stopRunnerMock.mock.invocationCallOrder[0]).toBeLessThan(spawnHappyCLIMock.mock.invocationCallOrder[0])
            expect(consoleLogSpy).toHaveBeenCalledWith('Existing runner detected, stopping it before starting a new one...')
            expect(consoleLogSpy).toHaveBeenCalledWith('Runner started successfully')
        } finally {
            consoleLogSpy.mockRestore()
            exitSpy.mockRestore()
        }
    })

    it('starts directly when no runner is already running', async () => {
        const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)
        checkIfRunnerRunningMock
            .mockResolvedValueOnce(false)
            .mockResolvedValueOnce(true)

        try {
            await expect(runnerCommand.run(createContext(['start']))).rejects.toThrow('process.exit:0')

            expect(stopRunnerMock).not.toHaveBeenCalled()
            expect(spawnHappyCLIMock).toHaveBeenCalledOnce()
            expect(consoleLogSpy).toHaveBeenCalledWith('Runner started successfully')
        } finally {
            consoleLogSpy.mockRestore()
            exitSpy.mockRestore()
        }
    })
})

describe('runnerCommand start without verifiable ownership', () => {
    it.each([
        ['succeeds once its own child has registered', 4321, 'new', null, 'process.exit:0'],
        ['fails when the state belongs to another process', 9999, 'new', null, 'process.exit:1'],
        ['fails when an old state has the same PID as its child', 4321, 'old', null, 'process.exit:1'],
        ['fails when its child has exited', 4321, 'new', 1, 'process.exit:1'],
    ] as const)('%s', async (_name, registeredPid, startTime, exitCode, expected) => {
        vi.useFakeTimers()
        vi.spyOn(console, 'log').mockImplementation(() => {})
        vi.spyOn(console, 'error').mockImplementation(() => {})
        vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)
        checkIfRunnerRunningMock.mockReset().mockResolvedValue(false)
        spawnHappyCLIMock.mockReturnValueOnce({ unref: vi.fn(), pid: 4321, exitCode })
        readRunnerStateMock
            .mockResolvedValueOnce({ pid: 4321, startTime: 'old' })
            .mockResolvedValue({ pid: registeredPid, startTime })

        try {
            const result = expect(runnerCommand.run(createContext(['start']))).rejects.toThrow(expected)
            await vi.runAllTimersAsync()
            await result
        } finally {
            readRunnerStateMock.mockResolvedValue(null)
            vi.useRealTimers()
            vi.restoreAllMocks()
        }
    })
})

describe('runnerCommand stop-session', () => {
    it.each([
        [undefined, 'process.exit:0'],
        ['unverified', 'process.exit:1'],
    ] as const)('runner stop with result %s ends with %s', async (result, expected) => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)
        stopRunnerMock.mockResolvedValueOnce(result)

        try {
            await expect(runnerCommand.run(createContext(['stop']))).rejects.toThrow(expected)
        } finally {
            vi.restoreAllMocks()
        }
    })
})

describe('runnerCommand stop-session', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it.each([
        ['stopped', 'Session stopped'],
        ['already_gone', 'Session was already stopped'],
        ['still_alive', 'Failed to stop session'],
    ] as const)('renders the %s runner result', async (status, expected) => {
        const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
        stopRunnerSessionMock.mockResolvedValueOnce(status)
        try {
            await runnerCommand.run(createContext(['stop-session', 'session-1']))
            expect(stopRunnerSessionMock).toHaveBeenCalledWith('session-1')
            expect(consoleLogSpy).toHaveBeenCalledWith(expected)
        } finally {
            consoleLogSpy.mockRestore()
        }
    })
})
