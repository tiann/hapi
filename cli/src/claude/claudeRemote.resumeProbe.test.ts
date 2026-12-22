import { describe, expect, it, vi, beforeEach } from 'vitest'

vi.mock('./utils/claudeCheckSession', () => ({
    claudeCheckSession: vi.fn()
}))

vi.mock('@/modules/watcher/awaitFileExist', () => ({
    awaitFileExist: async () => true
}))

vi.mock('@/claude/sdk/utils', () => ({
    getDefaultClaudeCodePath: () => '/usr/bin/claude'
}))

vi.mock('@/claude/sdk', () => ({
    query: vi.fn(),
    AbortError: class AbortError extends Error {}
}))

import { query } from '@/claude/sdk'
import { claudeCheckSession } from './utils/claudeCheckSession'
import { ClaudeResumeUnavailableError } from './utils/claudeResumeUnavailableError'
import { claudeRemote } from './claudeRemote'

describe('claudeRemote resume probe (#1933)', () => {
    beforeEach(() => {
        vi.mocked(claudeCheckSession).mockReset()
        vi.mocked(query).mockReset()
    })

    it('throws resume_unavailable instead of minting when transcript is missing', async () => {
        vi.mocked(claudeCheckSession).mockReturnValue(false)

        await expect(claudeRemote({
            sessionId: 'c66b46bc-7647-491a-9cd4-06ba640b9910',
            path: '/tmp/proj',
            allowedTools: [],
            hookSettingsPath: '/tmp/hooks.json',
            canCallTool: async () => ({ behavior: 'allow' } as never),
            nextMessage: async () => null,
            onReady: () => {},
            isAborted: () => false,
            onSessionFound: () => {},
            onMessage: () => {},
            claudeArgs: ['--resume', 'c66b46bc-7647-491a-9cd4-06ba640b9910']
        })).rejects.toMatchObject({
            name: 'ClaudeResumeUnavailableError',
            code: 'resume_unavailable',
            resumeSessionId: 'c66b46bc-7647-491a-9cd4-06ba640b9910'
        } satisfies Partial<ClaudeResumeUnavailableError>)

        expect(claudeCheckSession).toHaveBeenCalledWith(
            'c66b46bc-7647-491a-9cd4-06ba640b9910',
            '/tmp/proj'
        )
    })

    it('applies CLAUDE_CONFIG_DIR before probing so custom config roots are visible', async () => {
        const previous = process.env.CLAUDE_CONFIG_DIR
        delete process.env.CLAUDE_CONFIG_DIR
        try {
            vi.mocked(claudeCheckSession).mockImplementation(() => {
                expect(process.env.CLAUDE_CONFIG_DIR).toBe('/tmp/custom-claude-config')
                return false
            })

            await expect(claudeRemote({
                sessionId: 'c66b46bc-7647-491a-9cd4-06ba640b9910',
                path: '/tmp/proj',
                allowedTools: [],
                hookSettingsPath: '/tmp/hooks.json',
                canCallTool: async () => ({ behavior: 'allow' } as never),
                nextMessage: async () => null,
                onReady: () => {},
                isAborted: () => false,
                onSessionFound: () => {},
                onMessage: () => {},
                claudeEnvVars: { CLAUDE_CONFIG_DIR: '/tmp/custom-claude-config' }
            })).rejects.toMatchObject({
                name: 'ClaudeResumeUnavailableError',
                code: 'resume_unavailable'
            })

            expect(claudeCheckSession).toHaveBeenCalled()
        } finally {
            if (previous === undefined) {
                delete process.env.CLAUDE_CONFIG_DIR
            } else {
                process.env.CLAUDE_CONFIG_DIR = previous
            }
        }
    })

    it('retries an unmaterialized fork from the source transcript instead of the bound child id', async () => {
        const source = 'aaaaaaaa-1111-4111-8111-111111111111'
        const child = 'bbbbbbbb-2222-4222-8222-222222222222'
        vi.mocked(claudeCheckSession).mockImplementation((id) => id === source)
        vi.mocked(query).mockImplementation(() => {
            throw new Error('spawned-from-source')
        })

        await expect(claudeRemote({
            sessionId: child,
            path: '/tmp/proj',
            allowedTools: [],
            hookSettingsPath: '/tmp/hooks.json',
            canCallTool: async () => ({ behavior: 'allow' } as never),
            nextMessage: async () => null,
            onReady: () => {},
            isAborted: () => false,
            onSessionFound: () => {},
            onMessage: () => {},
            claudeArgs: ['--resume', source, '--fork-session']
        })).rejects.toThrow('spawned-from-source')

        expect(claudeCheckSession).toHaveBeenCalledWith(source, '/tmp/proj')
    })

    it('starts fresh when a newly announced id has no transcript yet', async () => {
        const fresh = 'cccccccc-3333-4333-8333-333333333333'
        vi.mocked(claudeCheckSession).mockReturnValue(false)
        vi.mocked(query).mockImplementation(() => {
            throw new Error('started-fresh')
        })

        await expect(claudeRemote({
            sessionId: fresh,
            path: '/tmp/proj',
            allowedTools: [],
            hookSettingsPath: '/tmp/hooks.json',
            canCallTool: async () => ({ behavior: 'allow' } as never),
            nextMessage: async () => ({ message: 'first web prompt', mode: { permissionMode: 'default' } }),
            onReady: () => {},
            isAborted: () => false,
            onSessionFound: () => {},
            onMessage: () => {},
            allowUnmaterializedFresh: true
        })).rejects.toThrow('started-fresh')

        expect(query).toHaveBeenCalled()
        const sdkOptions = vi.mocked(query).mock.calls[0]?.[0] as { options?: { resume?: string } }
        expect(sdkOptions?.options?.resume).toBeUndefined()
    })

    it('resumes a previously fresh id once its transcript exists', async () => {
        const fresh = 'cccccccc-3333-4333-8333-333333333333'
        vi.mocked(claudeCheckSession).mockReturnValue(true)
        vi.mocked(query).mockImplementation(() => {
            throw new Error('resumed-existing')
        })
        const onResumeTranscriptFound = vi.fn()
        const onUnmaterializedFreshStart = vi.fn()

        await expect(claudeRemote({
            sessionId: fresh,
            path: '/tmp/proj',
            allowedTools: [],
            hookSettingsPath: '/tmp/hooks.json',
            canCallTool: async () => ({ behavior: 'allow' } as never),
            nextMessage: async () => ({ message: 'follow-up', mode: { permissionMode: 'default' } }),
            onReady: () => {},
            isAborted: () => false,
            onSessionFound: () => {},
            onMessage: () => {},
            allowUnmaterializedFresh: true,
            onResumeTranscriptFound,
            onUnmaterializedFreshStart
        })).rejects.toThrow('resumed-existing')

        expect(query).toHaveBeenCalled()
        const sdkOptions = vi.mocked(query).mock.calls[0]?.[0] as { options?: { resume?: string } }
        expect(sdkOptions?.options?.resume).toBe(fresh)
        expect(onResumeTranscriptFound).toHaveBeenCalledTimes(1)
        expect(onUnmaterializedFreshStart).not.toHaveBeenCalled()
    })

    it('drops the mismatch guard only when a fresh id still has no transcript', async () => {
        const fresh = 'cccccccc-3333-4333-8333-333333333333'
        vi.mocked(claudeCheckSession).mockReturnValue(false)
        vi.mocked(query).mockImplementation(() => {
            throw new Error('started-fresh')
        })
        const onUnmaterializedFreshStart = vi.fn()

        await expect(claudeRemote({
            sessionId: fresh,
            path: '/tmp/proj',
            allowedTools: [],
            hookSettingsPath: '/tmp/hooks.json',
            canCallTool: async () => ({ behavior: 'allow' } as never),
            nextMessage: async () => ({ message: 'first web prompt', mode: { permissionMode: 'default' } }),
            onReady: () => {},
            isAborted: () => false,
            onSessionFound: () => {},
            onMessage: () => {},
            allowUnmaterializedFresh: true,
            onUnmaterializedFreshStart
        })).rejects.toThrow('started-fresh')

        expect(onUnmaterializedFreshStart).toHaveBeenCalledTimes(1)
    })

    it('still fails closed when a requested resume transcript is missing', async () => {
        const requested = 'c66b46bc-7647-491a-9cd4-06ba640b9910'
        vi.mocked(claudeCheckSession).mockReturnValue(false)

        await expect(claudeRemote({
            sessionId: requested,
            path: '/tmp/proj',
            allowedTools: [],
            hookSettingsPath: '/tmp/hooks.json',
            canCallTool: async () => ({ behavior: 'allow' } as never),
            nextMessage: async () => null,
            onReady: () => {},
            isAborted: () => false,
            onSessionFound: () => {},
            onMessage: () => {},
            allowUnmaterializedFresh: false
        })).rejects.toMatchObject({
            name: 'ClaudeResumeUnavailableError',
            resumeSessionId: requested
        })
    })
})
