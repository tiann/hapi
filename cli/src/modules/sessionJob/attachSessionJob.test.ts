import { describe, expect, it, vi } from 'vitest'
import { attachSessionJob } from './attachSessionJob'
import { SessionJobError } from './sessionJob'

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
})
