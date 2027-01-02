import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
    initializeApiUrlMock,
    hasConfiguredCliTokenMock,
    warnIfTokenSentCleartextMock,
    checkIfRunnerRunningAndCleanupStaleStateMock,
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
    initializeApiUrlMock: vi.fn(async () => 'env'),
    hasConfiguredCliTokenMock: vi.fn(async () => false),
    warnIfTokenSentCleartextMock: vi.fn(() => true),
    checkIfRunnerRunningAndCleanupStaleStateMock: vi.fn(),
    listRunnerSessionsMock: vi.fn(async () => []),
    stopRunnerMock: vi.fn(async () => {}),
    stopRunnerSessionMock: vi.fn(async (_sessionId: string): Promise<'stopped' | 'already_gone' | 'still_alive'> => 'stopped'),
    spawnHappyCLIMock: vi.fn(() => ({ unref: vi.fn() })),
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
    checkIfRunnerRunningAndCleanupStaleState: checkIfRunnerRunningAndCleanupStaleStateMock,
    listRunnerSessions: listRunnerSessionsMock,
    stopRunner: stopRunnerMock,
    stopRunnerSession: stopRunnerSessionMock
}))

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

vi.mock('@/ui/apiUrlInit', () => ({
    initializeApiUrl: initializeApiUrlMock,
    hasConfiguredCliToken: hasConfiguredCliTokenMock,
    warnIfTokenSentCleartext: warnIfTokenSentCleartextMock
}))

import { runnerCommand } from './runner'
import { configuration } from '@/configuration'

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
        checkIfRunnerRunningAndCleanupStaleStateMock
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

    it('warns before spawning when a token is configured for a cleartext hub', async () => {
        const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)
        const originalUrl = configuration.apiUrl
        configuration._setApiUrl('http://runner-start-warn.invalid:3006')
        hasConfiguredCliTokenMock.mockResolvedValue(true)
        checkIfRunnerRunningAndCleanupStaleStateMock
            .mockResolvedValueOnce(false)
            .mockResolvedValueOnce(true)

        try {
            await expect(runnerCommand.run(createContext(['start']))).rejects.toThrow('process.exit:0')
            expect(initializeApiUrlMock).toHaveBeenCalled()
            expect(warnIfTokenSentCleartextMock).toHaveBeenCalledWith('http://runner-start-warn.invalid:3006')
            expect(warnIfTokenSentCleartextMock.mock.invocationCallOrder[0])
                .toBeLessThan(spawnHappyCLIMock.mock.invocationCallOrder[0])
        } finally {
            configuration._setApiUrl(originalUrl)
            hasConfiguredCliTokenMock.mockResolvedValue(false)
            consoleLogSpy.mockRestore()
            exitSpy.mockRestore()
        }
    })

    it('stays quiet at startup when no token is configured anywhere', async () => {
        const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)
        const originalUrl = configuration.apiUrl
        configuration._setApiUrl('http://runner-start-quiet.invalid:3006')
        hasConfiguredCliTokenMock.mockResolvedValue(false)
        checkIfRunnerRunningAndCleanupStaleStateMock
            .mockResolvedValueOnce(false)
            .mockResolvedValueOnce(true)

        try {
            await expect(runnerCommand.run(createContext(['start']))).rejects.toThrow('process.exit:0')
            expect(warnIfTokenSentCleartextMock).not.toHaveBeenCalled()
        } finally {
            configuration._setApiUrl(originalUrl)
            consoleLogSpy.mockRestore()
            exitSpy.mockRestore()
        }
    })

    it('starts directly when no runner is already running', async () => {
        const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)
        checkIfRunnerRunningAndCleanupStaleStateMock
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
