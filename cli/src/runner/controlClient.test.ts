import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { readRunnerStateMock, isProcessAliveMock, ownershipMock, killProcessMock, clearRunnerStateMock, canUsePortMock } = vi.hoisted(() => ({
    clearRunnerStateMock: vi.fn(),
    canUsePortMock: vi.fn(() => true),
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

vi.mock('./runnerOwnership', () => ({
    classifyRunnerOwnership: ownershipMock,
    canUseRunnerPort: canUsePortMock,
}))

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }))

import { checkIfRunnerRunning, listRunnerSessions, stopRunner, stopRunnerSession } from './controlClient'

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

describe('runner control client ownership', () => {
    afterEach(() => {
        vi.unstubAllGlobals()
        vi.clearAllMocks()
    })

    it.each([
        [true, ['session']],
        [false, []],
    ])('sends a request only if the saved port may be used (%s)', async (usable, sessions) => {
        readRunnerStateMock.mockResolvedValue({ pid: 42, httpPort: 3210 })
        canUsePortMock.mockReturnValueOnce(usable)
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({ children: ['session'] })))

        await expect(listRunnerSessions()).resolves.toEqual(sessions)
        expect(globalThis.fetch).toHaveBeenCalledTimes(sessions.length)
    })
})

describe('checkIfRunnerRunning', () => {
    it.each([
        ['owner', true],
        ['unknown', false],
        ['stale', false],
    ] as const)('handles %s ownership without deleting the state', async (ownership, running) => {
        readRunnerStateMock.mockResolvedValue({ pid: 42, httpPort: 3210 })
        ownershipMock.mockReturnValue(ownership)

        await expect(checkIfRunnerRunning()).resolves.toBe(running)
        expect(clearRunnerStateMock).not.toHaveBeenCalled()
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

    it.each([
        ['stale', undefined],
        ['unknown', 'unverified'],
    ] as const)(
        'sends neither the http stop nor a signal when ownership is %s',
        async (ownership, result) => {
            ownershipMock.mockReturnValue(ownership)

            await expect(stopRunner()).resolves.toBe(result)

            expect(globalThis.fetch).not.toHaveBeenCalled()
            expect(killProcessMock).not.toHaveBeenCalled()
        }
    )
})
