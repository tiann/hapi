import { describe, expect, it, vi } from 'vitest'
import {
    handleSessionJobTool,
    SESSION_JOB_RUN_RECIPE,
    SESSION_JOB_SET_REFUSED_TEXT,
    SESSION_JOB_TOOL_DESCRIPTION
} from './sessionJobMcp'
import { SESSION_JOB_GATE } from './sessionJob'

vi.mock('./sessionJob', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./sessionJob')>()
    return {
        ...actual,
        setSessionJob: vi.fn(async () => {
            throw new Error('setSessionJob must not be called from MCP')
        }),
        updateSessionJob: vi.fn(async () => ({
            sessionId: 'sid-1',
            job: {
                key: 'beets',
                label: 'beets import',
                status: 'running',
                remaining: 11,
                heartbeatAt: 2,
                startedAt: 1,
                updatedAt: 2
            }
        })),
        clearSessionJob: vi.fn(async () => ({ sessionId: 'sid-1' })),
        listSessionJobs: vi.fn(async () => ({ sessionId: 'sid-1', jobs: [], primary: null }))
    }
})

describe('sessionJobMcp', () => {
    it('description steers to job run and forbids MCP set', () => {
        expect(SESSION_JOB_TOOL_DESCRIPTION).toMatch(/OUTLIVES/i)
        expect(SESSION_JOB_TOOL_DESCRIPTION).toMatch(/do NOT use action=set/i)
        expect(SESSION_JOB_TOOL_DESCRIPTION).toContain('hapi job run')
        expect(SESSION_JOB_TOOL_DESCRIPTION).toMatch(/Own-session only/i)
        expect(SESSION_JOB_TOOL_DESCRIPTION).toMatch(/Do not call this as a routine session startup or completion check/i)
        expect(SESSION_JOB_TOOL_DESCRIPTION).toContain('{"action":"list"}')
        expect(SESSION_JOB_TOOL_DESCRIPTION).toMatch(/Do not retry identical arguments/i)
        expect(SESSION_JOB_TOOL_DESCRIPTION).toMatch(/do not ask the operator to clean meters/i)
    })

    it('description carries the attach gate the system prompt only summarizes', () => {
        expect(SESSION_JOB_TOOL_DESCRIPTION).toContain(SESSION_JOB_GATE)
        expect(SESSION_JOB_GATE).toMatch(/Default is NOT/)
        expect(SESSION_JOB_GATE).toMatch(/operator would reopen the chat/)
        expect(SESSION_JOB_GATE).toMatch(/tests, builds, installs, typechecks, git/)
        expect(SESSION_JOB_GATE).toMatch(/If unsure, do not attach/)
        expect(SESSION_JOB_GATE).toContain('meter-only by default')
        expect(SESSION_JOB_GATE).toMatch(/--wake-on-terminal/)
        expect(SESSION_JOB_GATE).toMatch(/\bno (operator )?approval\b/i)
        expect(SESSION_JOB_GATE).not.toMatch(/operator asked|asked to be woken|unless the operator/i)
    })

    it('hard-refuses action=set and never calls setSessionJob', async () => {
        const { setSessionJob } = await import('./sessionJob')
        const result = await handleSessionJobTool(
            { action: 'set', jobKey: 'beets', label: 'beets import', remaining: 12 },
            'sid-1'
        )
        expect(result.isError).toBe(true)
        expect(result.text).toBe(SESSION_JOB_SET_REFUSED_TEXT)
        expect(result.text).toContain(SESSION_JOB_RUN_RECIPE)
        expect(setSessionJob).not.toHaveBeenCalled()
    })

    it('treats empty update as a heartbeat-only patch', async () => {
        const { updateSessionJob } = await import('./sessionJob')
        const result = await handleSessionJobTool(
            { action: 'update', jobKey: 'beets' },
            'sid-1'
        )
        expect(result.isError).toBe(false)
        expect(result.text).toContain('updated')
        expect(updateSessionJob).toHaveBeenCalledWith(
            expect.objectContaining({
                sessionIdPrefix: 'sid-1',
                jobKey: 'beets',
                body: {}
            })
        )
    })

    it('rejects startedAt on update', async () => {
        const result = await handleSessionJobTool(
            { action: 'update', jobKey: 'beets', startedAt: 1_785_304_595_000 },
            'sid-1'
        )
        expect(result.isError).toBe(true)
        expect(result.text).toMatch(/startedAt is not valid over MCP/)
    })

    it('steers update-before-create to job run recipe', async () => {
        const { SessionJobError, updateSessionJob } = await import('./sessionJob')
        vi.mocked(updateSessionJob).mockRejectedValueOnce(
            new SessionJobError('not_found', 'job not found')
        )
        const result = await handleSessionJobTool(
            { action: 'update', jobKey: 'beets', remaining: 2 },
            'sid-1'
        )
        expect(result.isError).toBe(true)
        expect(result.text).toMatch(/session_job failed:/)
        expect(result.text).toMatch(/hapi job run/)
        expect(result.text).toMatch(/sleep stub/)
    })

    it('lists only the current session even with model-supplied filler fields', async () => {
        const { listSessionJobs, updateSessionJob, clearSessionJob } = await import('./sessionJob')
        const updateCalls = vi.mocked(updateSessionJob).mock.calls.length
        const clearCalls = vi.mocked(clearSessionJob).mock.calls.length
        const result = await handleSessionJobTool(
            {
                action: 'list', jobKey: 'list', label: 'list', status: 'running',
                expectedRunId: 'list', startedAt: 0,
                done: null, total: null, remaining: null, unit: null, detail: null
            },
            'sid-1'
        )
        expect(result).toEqual({ text: 'session sid-1\n(no jobs)', isError: false })
        expect(listSessionJobs).toHaveBeenLastCalledWith({ sessionIdPrefix: 'sid-1' })
        expect(updateSessionJob).toHaveBeenCalledTimes(updateCalls)
        expect(clearSessionJob).toHaveBeenCalledTimes(clearCalls)
    })

    it('rejects clear with mutation fields', async () => {
        const result = await handleSessionJobTool(
            { action: 'clear', jobKey: 'beets', status: 'completed' },
            'sid-1'
        )
        expect(result.isError).toBe(true)
        expect(result.text).toMatch(/only accepts jobKey and expectedRunId/)
    })

    it('treats clear on missing job as idempotent (no job run recipe)', async () => {
        const { clearSessionJob } = await import('./sessionJob')
        const { SessionJobError } = await import('./sessionJob')
        vi.mocked(clearSessionJob).mockRejectedValueOnce(
            new SessionJobError('not_found', 'job not found')
        )
        const result = await handleSessionJobTool(
            { action: 'clear', jobKey: 'beets' },
            'sid-1'
        )
        expect(result.isError).toBe(false)
        expect(result.text).toMatch(/already absent/)
        expect(result.text).not.toMatch(/hapi job run/)
    })

    it('steers when not_found loses instanceof across MCP bundle boundaries', async () => {
        const { updateSessionJob } = await import('./sessionJob')
        vi.mocked(updateSessionJob).mockRejectedValueOnce(
            Object.assign(new Error('job not found'), {
                name: 'SessionJobError',
                code: 'not_found'
            })
        )
        const result = await handleSessionJobTool(
            { action: 'update', jobKey: 'beets', remaining: 2 },
            'sid-1'
        )
        expect(result.isError).toBe(true)
        expect(result.text).toMatch(/hapi job run/)
    })

    it('forwards null remaining so done/total can take over after a leftover meter', async () => {
        const { updateSessionJob } = await import('./sessionJob')
        vi.mocked(updateSessionJob).mockClear()
        const result = await handleSessionJobTool(
            {
                action: 'update',
                jobKey: 'beets',
                remaining: null,
                done: 3,
                total: 10
            },
            'sid-1'
        )
        expect(result.isError).toBe(false)
        expect(updateSessionJob).toHaveBeenCalledWith(
            expect.objectContaining({
                body: expect.objectContaining({
                    remaining: null,
                    done: 3,
                    total: 10
                })
            })
        )
    })

    it('sanitizes ANSI/OSC from MCP update text', async () => {
        const { updateSessionJob } = await import('./sessionJob')
        vi.mocked(updateSessionJob).mockResolvedValueOnce({
            sessionId: 'sid-1',
            job: {
                key: 'beets',
                label: '\u001b[31mimport\u001b[0m',
                status: 'running',
                detail: 'phase\u001b]52;c;QUFB\u0007done',
                remaining: 11,
                heartbeatAt: 2,
                startedAt: 1,
                updatedAt: 2
            }
        })
        const result = await handleSessionJobTool(
            { action: 'update', jobKey: 'beets', remaining: 11 },
            'sid-1'
        )
        expect(result.isError).toBe(false)
        expect(result.text).not.toMatch(/\u001b/)
        expect(result.text).not.toMatch(/[\u0000-\u001f\u007f]/)
        expect(result.text).toContain('import')
        expect(result.text).toContain('phase')
        expect(result.text).not.toMatch(/QUFB/)
    })
})
