import { describe, expect, it, vi } from 'vitest'
import {
    COLD_RESUME_LAUNCH_TIMEOUT_MS,
    maybeReconstituteClaudeTranscriptBeforeLaunch,
    resolveColdResumeAgentSessionId
} from './ensureClaudeColdResume'

// No claudeCheckSession mock: tests use working directories with no transcript on
// disk so the check naturally returns false (avoids leaking a mock into the
// sibling coldResumeTranscript ensure/publish tests in the same vitest run).

describe('resolveColdResumeAgentSessionId', () => {
    it('prefers the live session id and falls back to a UUID --resume arg', () => {
        expect(resolveColdResumeAgentSessionId('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')).toBe(
            'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
        )
        expect(resolveColdResumeAgentSessionId(null, ['--resume', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb']))
            .toBe('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb')
        expect(resolveColdResumeAgentSessionId(null, ['--resume', 'source', '--fork-session'])).toBeNull()
        expect(resolveColdResumeAgentSessionId('not-a-uuid')).toBeNull()
    })
})

describe('maybeReconstituteClaudeTranscriptBeforeLaunch', () => {
    it('times out a hanging hub call, aborts the request, and continues without throwing', async () => {
        let seenSignal: AbortSignal | undefined
        const api = {
            getSession: vi.fn(async () => ({ metadata: null })),
            listCliSessionMessages: vi.fn((_sessionId: string, opts: { signal?: AbortSignal }) => {
                seenSignal = opts.signal
                return new Promise<never>(() => {})
            })
        }
        const started = Date.now()
        const result = await maybeReconstituteClaudeTranscriptBeforeLaunch({
            api: api as never,
            hapiSessionId: 'hapi-1',
            agentSessionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
            workingDirectory: '/tmp/project',
            timeoutMs: 50
        })
        expect(Date.now() - started).toBeLessThan(COLD_RESUME_LAUNCH_TIMEOUT_MS)
        expect(seenSignal?.aborted).toBe(true)
        expect(result).toMatchObject({
            status: 'unavailable',
            reason: expect.stringContaining('timed out')
        })
    })

    it('swallows hub errors instead of blocking launch', async () => {
        const api = {
            getSession: vi.fn(async () => ({ metadata: null })),
            listCliSessionMessages: vi.fn(async () => {
                throw new Error('hub down')
            })
        }
        await expect(maybeReconstituteClaudeTranscriptBeforeLaunch({
            api: api as never,
            hapiSessionId: 'hapi-1',
            agentSessionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
            workingDirectory: '/tmp/project',
            timeoutMs: 1_000
        })).resolves.toMatchObject({
            status: 'unavailable',
            reason: 'hub down'
        })
    })

    it('uses a UUID --resume arg when session.sessionId is still null', async () => {
        const api = {
            getSession: vi.fn(async () => ({ metadata: null })),
            listCliSessionMessages: vi.fn(async () => {
                throw new Error('hub down')
            })
        }
        await expect(maybeReconstituteClaudeTranscriptBeforeLaunch({
            api: api as never,
            hapiSessionId: 'hapi-1',
            agentSessionId: null,
            claudeArgs: ['--resume', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'],
            workingDirectory: '/tmp/project',
            timeoutMs: 1_000
        })).resolves.toMatchObject({
            status: 'unavailable',
            reason: 'hub down'
        })
        expect(api.listCliSessionMessages).toHaveBeenCalled()
    })

    it('soft-fails fork sessions instead of rebuilding inherited prefixes (#2852)', async () => {
        const api = {
            getSession: vi.fn(async () => ({
                metadata: { forkedFrom: 'cccccccc-cccc-cccc-cccc-cccccccccccc' }
            })),
            listCliSessionMessages: vi.fn(async () => {
                throw new Error('should not fetch messages for forks in slim path')
            })
        }
        await expect(maybeReconstituteClaudeTranscriptBeforeLaunch({
            api: api as never,
            hapiSessionId: 'hapi-1',
            agentSessionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
            workingDirectory: '/tmp/project',
            timeoutMs: 1_000
        })).resolves.toMatchObject({
            status: 'unavailable',
            reason: expect.stringContaining('#2852')
        })
        expect(api.listCliSessionMessages).not.toHaveBeenCalled()
    })

    it('soft-fails when session metadata cannot be read so a later attempt can retry', async () => {
        const api = {
            getSession: vi.fn(async () => {
                throw new Error('metadata unavailable')
            }),
            listCliSessionMessages: vi.fn(async () => [])
        }
        await expect(maybeReconstituteClaudeTranscriptBeforeLaunch({
            api: api as never,
            hapiSessionId: 'hapi-1',
            agentSessionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
            workingDirectory: '/tmp/project',
            timeoutMs: 1_000
        })).resolves.toMatchObject({
            status: 'unavailable',
            reason: 'metadata unavailable'
        })
        expect(api.listCliSessionMessages).not.toHaveBeenCalled()
    })
})
