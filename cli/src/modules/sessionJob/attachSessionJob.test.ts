import { afterEach, describe, expect, it, vi } from 'vitest'
import { windowsSystemTool } from '@/utils/windowsSystemTools'
import { attachSessionJob } from './attachSessionJob'
import { SessionJobError } from './sessionJob'

const { spawnSyncMock } = vi.hoisted(() => ({
    spawnSyncMock: vi.fn()
}))

vi.mock('cross-spawn', () => ({
    default: {
        sync: spawnSyncMock
    }
}))

vi.mock('./sessionJob', async () => {
    const actual = await vi.importActual<typeof import('./sessionJob')>('./sessionJob')
    return {
        ...actual,
        resolveSessionJobClient: vi.fn(async () => ({
            sessionId: 'sess-1',
            client: {} as never,
            jwtIssuedAtMs: Date.now()
        })),
        listSessionJobs: vi.fn(async () => ({
            sessionId: 'sess-1',
            jobs: [],
            primary: null
        })),
        setSessionJob: vi.fn(async () => ({
            sessionId: 'sess-1',
            job: { key: 'xfer', label: 'xfer', status: 'running' }
        })),
        updateSessionJob: vi.fn(async () => ({
            sessionId: 'sess-1',
            job: { key: 'xfer', label: 'xfer', status: 'completed' }
        })),
        clearSessionJob: vi.fn(async () => ({ sessionId: 'sess-1' }))
    }
})

describe('attachSessionJob', () => {
    it('refuses a dead pid before hub set', async () => {
        await expect(attachSessionJob({
            sessionIdPrefix: 'sess',
            jobKey: 'xfer',
            label: 'xfer',
            pid: 999999,
            isAliveImpl: () => false
        })).rejects.toBeInstanceOf(SessionJobError)
    })

    it('registers then completes when pid disappears', async () => {
        const { setSessionJob, updateSessionJob } = await import('./sessionJob')
        let alive = true
        const onRegistered = vi.fn()
        const err = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
            const done = attachSessionJob({
                sessionIdPrefix: 'sess',
                jobKey: 'xfer',
                label: 'xfer',
                pid: 4242,
                pollMs: 5,
                heartbeatMs: 10_000,
                isAliveImpl: () => alive,
                readStarttimeImpl: () => '12345',
                sleepImpl: async () => {
                    alive = false
                },
                onRegistered
            })
            await expect(done).resolves.toBe(0)
            expect(setSessionJob).toHaveBeenCalled()
            expect(onRegistered).toHaveBeenCalledWith(expect.objectContaining({
                jobKey: 'xfer',
                sessionId: 'sess-1'
            }))
            expect(updateSessionJob).toHaveBeenCalledWith(expect.objectContaining({
                body: expect.objectContaining({ status: 'completed' })
            }))
            expect(err.mock.calls.flat().join(' ')).toMatch(/starting key=xfer/)
            expect(err.mock.calls.flat().join(' ')).toMatch(/registered key=xfer/)
        } finally {
            err.mockRestore()
        }
    })

    it('leaves the last --detail in place when the watched pid exits', async () => {
        const { setSessionJob, updateSessionJob } = await import('./sessionJob')
        vi.mocked(setSessionJob).mockClear()
        vi.mocked(updateSessionJob).mockClear()
        let alive = true
        const err = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
            await expect(attachSessionJob({
                sessionIdPrefix: 'sess',
                jobKey: 'xfer',
                label: 'xfer',
                pid: 4242,
                heartbeatMs: 10_000,
                isAliveImpl: () => alive,
                readStarttimeImpl: () => '12345',
                sleepImpl: async () => {
                    alive = false
                }
            })).resolves.toBe(0)

            // The hub keeps the stored detail only when the PATCH omits it.
            const runId = vi.mocked(setSessionJob).mock.calls[0]![0].body.runId
            expect(vi.mocked(updateSessionJob).mock.lastCall![0].body).toStrictEqual({
                status: 'completed',
                expectedRunId: runId
            })
            expect(err.mock.calls.flat().join(' ')).toMatch(/pid 4242 exited \(exit code unknown/)
        } finally {
            err.mockRestore()
        }
    })

    it('refuses attach when start identity stays unavailable', async () => {
        await expect(attachSessionJob({
            sessionIdPrefix: 'sess',
            jobKey: 'xfer',
            label: 'xfer',
            pid: 4242,
            isAliveImpl: () => true,
            readStarttimeImpl: () => undefined,
            sleepImpl: async () => { /* probe retry */ },
            nowImpl: (() => {
                let t = 0
                return () => {
                    t += 2_000
                    return t
                }
            })()
        })).rejects.toThrow(/start identity is unavailable/)
    })

    it('treats start-marker mismatch as process exit (PID reuse)', async () => {
        const { setSessionJob, updateSessionJob } = await import('./sessionJob')
        const markers = ['gen-a', 'gen-b']
        let poll = 0
        const err = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
            const done = attachSessionJob({
                sessionIdPrefix: 'sess',
                jobKey: 'xfer',
                label: 'xfer',
                pid: 4242,
                pollMs: 5,
                heartbeatMs: 10_000,
                readStarttimeImpl: () => 'gen-a',
                isAliveImpl: (_pid, expected) => {
                    const current = markers[Math.min(poll, markers.length - 1)]!
                    poll += 1
                    return expected === undefined || current === expected
                },
                sleepImpl: async () => { /* next poll sees reuse */ },
                onRegistered: vi.fn()
            })
            await expect(done).resolves.toBe(0)
            expect(setSessionJob).toHaveBeenCalled()
            expect(updateSessionJob).toHaveBeenCalledWith(expect.objectContaining({
                body: expect.objectContaining({ status: 'completed' })
            }))
        } finally {
            err.mockRestore()
        }
    })

    it('clears the meter when SIGINT arrives during the registration PUT', async () => {
        const sessionJob = await import('./sessionJob')
        vi.mocked(sessionJob.clearSessionJob).mockClear()
        vi.mocked(sessionJob.setSessionJob).mockClear()
        vi.mocked(sessionJob.updateSessionJob).mockClear()
        vi.mocked(sessionJob.clearSessionJob).mockResolvedValue({ sessionId: 'sess-1' })
        vi.mocked(sessionJob.setSessionJob).mockImplementationOnce(async () => {
            process.emit('SIGINT')
            return {
                sessionId: 'sess-1',
                job: { key: 'xfer', label: 'xfer', status: 'running' as const, heartbeatAt: 1, startedAt: 1, updatedAt: 1 }
            }
        })
        const err = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
            const done = attachSessionJob({
                sessionIdPrefix: 'sess',
                jobKey: 'xfer',
                label: 'xfer',
                pid: 4242,
                isAliveImpl: () => true,
                readStarttimeImpl: () => '12345',
                sleepImpl: async () => { /* unused */ },
                onRegistered: vi.fn()
            })
            await expect(done).resolves.toBe(130)
            expect(sessionJob.clearSessionJob).toHaveBeenCalledWith(expect.objectContaining({
                jobKey: 'xfer',
                expectedRunId: expect.any(String)
            }))
            expect(sessionJob.updateSessionJob).not.toHaveBeenCalled()
        } finally {
            err.mockRestore()
            vi.mocked(sessionJob.setSessionJob).mockResolvedValue({
                sessionId: 'sess-1',
                job: { key: 'xfer', label: 'xfer', status: 'running', heartbeatAt: 1, startedAt: 1, updatedAt: 1 }
            })
        }
    })

    it('clears the meter on SIGINT and leaves the watched pid running', async () => {
        const sessionJob = await import('./sessionJob')
        vi.mocked(sessionJob.clearSessionJob).mockClear()
        vi.mocked(sessionJob.updateSessionJob).mockClear()
        vi.mocked(sessionJob.clearSessionJob).mockResolvedValue({ sessionId: 'sess-1' })
        const err = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
            const done = attachSessionJob({
                sessionIdPrefix: 'sess',
                jobKey: 'xfer',
                label: 'xfer',
                pid: 4242,
                pollMs: 5,
                heartbeatMs: 10_000,
                isAliveImpl: () => true,
                readStarttimeImpl: () => '12345',
                sleepImpl: async () => {
                    process.emit('SIGINT')
                },
                onRegistered: vi.fn()
            })
            await expect(done).resolves.toBe(130)
            expect(sessionJob.clearSessionJob).toHaveBeenCalledWith(expect.objectContaining({
                jobKey: 'xfer',
                expectedRunId: expect.any(String)
            }))
            expect(sessionJob.updateSessionJob).not.toHaveBeenCalledWith(expect.objectContaining({
                body: expect.objectContaining({ status: 'completed' })
            }))
        } finally {
            err.mockRestore()
        }
    })

    it('does not reconcile when the job-list GET fails before PUT', async () => {
        const sessionJob = await import('./sessionJob')
        vi.mocked(sessionJob.listSessionJobs).mockClear()
        vi.mocked(sessionJob.setSessionJob).mockClear()
        vi.mocked(sessionJob.updateSessionJob).mockClear()
        vi.mocked(sessionJob.listSessionJobs).mockRejectedValueOnce(new Error('hub down during list'))
        const err = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
            await expect(attachSessionJob({
                sessionIdPrefix: 'sess',
                jobKey: 'xfer',
                label: 'xfer',
                pid: 4242,
                isAliveImpl: () => true,
                readStarttimeImpl: () => '12345',
                sleepImpl: async () => { /* unused */ }
            })).rejects.toThrow(/hub down during list/)
            expect(sessionJob.setSessionJob).not.toHaveBeenCalled()
            expect(sessionJob.updateSessionJob).not.toHaveBeenCalled()
        } finally {
            err.mockRestore()
            vi.mocked(sessionJob.listSessionJobs).mockResolvedValue({
                sessionId: 'sess-1',
                jobs: [],
                primary: null
            })
        }
    })

    describe('on Windows with the real liveness probe', () => {
        const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!

        afterEach(() => {
            Object.defineProperty(process, 'platform', originalPlatform)
            spawnSyncMock.mockReset()
            vi.restoreAllMocks()
        })

        function timedOut(command: string) {
            const error = new Error(`spawnSync ${command} ETIMEDOUT`) as NodeJS.ErrnoException
            error.code = 'ETIMEDOUT'
            return { status: null, signal: 'SIGTERM', stdout: Buffer.from(''), stderr: Buffer.from(''), error }
        }

        function completed(stdout: string) {
            return { status: 0, stdout: Buffer.from(stdout), stderr: Buffer.from('') }
        }

        it('keeps watching through a timed-out tasklist and completes only after confirmed exit', async () => {
            Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
            const sessionJob = await import('./sessionJob')
            vi.mocked(sessionJob.updateSessionJob).mockClear()
            // Signal-0 is unreliable on win32; here it always throws, as it can
            // for a live process.
            vi.spyOn(process, 'kill').mockImplementation(() => {
                throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
            })

            // Process state per poll: attach check, then watcher polls.
            const states = ['running', 'query-timeout', 'query-timeout', 'running', 'exited'] as const
            let poll = 0
            const state = () => states[Math.min(poll, states.length - 1)]!
            spawnSyncMock.mockImplementation((command: string) => {
                if (command === windowsSystemTool('tasklist')) {
                    if (state() === 'query-timeout') return timedOut(command)
                    return completed(state() === 'running' ? 'job.exe 4242 Console 1 10,000 K' : 'INFO: No tasks are running')
                }
                if (command === windowsSystemTool('powershell')) {
                    if (state() === 'query-timeout') return timedOut(command)
                    return completed(state() === 'running' ? '2026-12-01T00:00:00.0000000Z' : '')
                }
                return completed('')
            })

            let pollsBeforeCompleted: number | undefined
            vi.mocked(sessionJob.updateSessionJob).mockImplementation(async (opts) => {
                if ((opts.body as { status?: string }).status === 'completed') {
                    pollsBeforeCompleted = poll
                }
                return { sessionId: 'sess-1', job: { key: 'xfer', label: 'xfer', status: 'completed' } } as never
            })

            const err = vi.spyOn(console, 'error').mockImplementation(() => {})
            const exitCode = await attachSessionJob({
                sessionIdPrefix: 'sess',
                jobKey: 'xfer',
                label: 'xfer',
                pid: 4242,
                pollMs: 5,
                heartbeatMs: 10_000,
                readStarttimeImpl: () => '2026-12-01T00:00:00.0000000Z',
                sleepImpl: async () => {
                    poll += 1
                },
                onRegistered: vi.fn()
            })
            err.mockRestore()

            expect(exitCode).toBe(0)
            expect(pollsBeforeCompleted).toBe(states.length - 1)
        })
    })
})
