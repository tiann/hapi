import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { readRunnerStateMock, isProcessAliveMock, ownershipMock, killProcessMock, clearRunnerStateMock } = vi.hoisted(() => ({
    clearRunnerStateMock: vi.fn(),
    readRunnerStateMock: vi.fn(),
    isProcessAliveMock: vi.fn(),
    ownershipMock: vi.fn(),
    killProcessMock: vi.fn(),
}))

vi.mock('@/persistence', () => ({
    readRunnerState: readRunnerStateMock,
    readSettings: vi.fn(),
    clearRunnerState: clearRunnerStateMock,
}))

vi.mock('@/utils/process', () => ({
    isProcessAlive: isProcessAliveMock,
    killProcess: killProcessMock,
}))

vi.mock('./runnerOwnership', () => ({ classifyRunnerOwnership: ownershipMock }))

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }))

import { checkIfRunnerRunningAndCleanupStaleState, stopRunner, stopRunnerSession } from './controlClient'

describe('runner control client stop-session contract', () => {
    beforeEach(() => {
        readRunnerStateMock.mockResolvedValue({ pid: 42, httpPort: 3210 })
        isProcessAliveMock.mockReturnValue(true)
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.clearAllMocks()
    })

    it.each(['stopped', 'already_gone', 'still_alive'] as const)(
        'returns the runner %s status',
        async (status) => {
            vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ status }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            })))

            await expect(stopRunnerSession('session-1')).resolves.toBe(status)
        }
    )

    it('fails closed when the runner returns a malformed response', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        })))

        await expect(stopRunnerSession('session-1')).resolves.toBe('still_alive')
    })
})

describe('checkIfRunnerRunningAndCleanupStaleState', () => {
    it.each([
        ['owner', true, 0],
        ['unknown', false, 0],
        ['stale', false, 1],
    ] as const)('handles %s ownership', async (ownership, running, cleanups) => {
        clearRunnerStateMock.mockClear()
        readRunnerStateMock.mockResolvedValue({ pid: 42, httpPort: 3210 })
        ownershipMock.mockReturnValue(ownership)

        await expect(checkIfRunnerRunningAndCleanupStaleState()).resolves.toBe(running)
        expect(clearRunnerStateMock).toHaveBeenCalledTimes(cleanups)
    })
})

describe('stopRunner ownership gate', () => {
    beforeEach(() => {
        readRunnerStateMock.mockResolvedValue({ pid: 42, httpPort: 3210 })
        isProcessAliveMock.mockReturnValue(true)
        killProcessMock.mockResolvedValue(true)
        // Graceful HTTP stop always fails here so every case reaches the force-kill decision.
        vi.stubGlobal('fetch', vi.fn(async () => {
            throw new Error('connection refused')
        }))
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.clearAllMocks()
    })

    it('stops the runner that owns this HAPI_HOME', async () => {
        ownershipMock.mockReturnValue('owner')

        await stopRunner()

        expect(globalThis.fetch).toHaveBeenCalled()
        expect(killProcessMock).toHaveBeenCalledWith(42, true)
    })

    it.each(['stale', 'unknown'] as const)(
        'sends neither the http stop nor a signal when ownership is %s',
        async (ownership) => {
            ownershipMock.mockReturnValue(ownership)

            await stopRunner()

            expect(globalThis.fetch).not.toHaveBeenCalled()
            expect(killProcessMock).not.toHaveBeenCalled()
        }
    )
})
