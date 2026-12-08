import { describe, expect, it, vi } from 'vitest'
import {
    COLD_RESUME_LAUNCH_TIMEOUT_MS,
    maybeReconstituteClaudeTranscriptBeforeLaunch
} from './ensureClaudeColdResume'

vi.mock('./utils/claudeCheckSession', () => ({
    claudeCheckSession: () => false
}))

describe('maybeReconstituteClaudeTranscriptBeforeLaunch', () => {
    it('times out a hanging hub call, aborts the request, and continues without throwing', async () => {
        let seenSignal: AbortSignal | undefined
        const api = {
            listCliSessionMessages: vi.fn((_sessionId: string, opts: { signal?: AbortSignal }) => {
                seenSignal = opts.signal
                return new Promise<never>(() => {})
            })
        }
        const started = Date.now()
        const result = await maybeReconstituteClaudeTranscriptBeforeLaunch({
            api,
            hapiSessionId: 'hapi-1',
            agentSessionId: 'claude-1',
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
            listCliSessionMessages: vi.fn(async () => {
                throw new Error('hub down')
            })
        }
        await expect(maybeReconstituteClaudeTranscriptBeforeLaunch({
            api,
            hapiSessionId: 'hapi-1',
            agentSessionId: 'claude-1',
            workingDirectory: '/tmp/project',
            timeoutMs: 1_000
        })).resolves.toMatchObject({
            status: 'unavailable',
            reason: 'hub down'
        })
    })
})
