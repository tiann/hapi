import { beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => ({
    spawn: vi.fn(async (_opts: unknown) => {}),
    claudeCheckSession: vi.fn((_id?: string) => true),
    mkdirSync: vi.fn(),
    getProjectPath: vi.fn((_workingDir: string) => '/tmp/claude-project')
}))

vi.mock('node:fs', () => ({
    mkdirSync: harness.mkdirSync
}))

vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn() }
}))

vi.mock('./utils/claudeCheckSession', () => ({
    claudeCheckSession: harness.claudeCheckSession
}))

vi.mock('./utils/path', () => ({
    getProjectPath: harness.getProjectPath
}))

vi.mock('./utils/mcpConfig', () => ({
    appendMcpConfigArg: () => undefined
}))

vi.mock('./utils/systemPrompt', () => ({
    getSystemPrompt: () => 'HAPI system prompt'
}))

vi.mock('@/utils/bunRuntime', () => ({
    withBunRuntimeEnv: (env: NodeJS.ProcessEnv) => env
}))

vi.mock('@/utils/spawnWithTerminalGuard', () => ({
    spawnWithTerminalGuard: harness.spawn
}))

vi.mock('@/utils/shellEscape', () => ({
    stripNewlinesForWindowsShellArg: (value: string) => value
}))

vi.mock('./sdk/utils', () => ({
    getDefaultClaudeCodePath: () => '/usr/bin/claude'
}))

import { ClaudeResumeUnavailableError } from './utils/claudeResumeUnavailableError'
import { claudeLocal } from './claudeLocal'

function getSpawnArgs(): string[] {
    const call = harness.spawn.mock.calls[0]
    expect(call).toBeDefined()
    return (call[0] as { args: string[] }).args
}

describe('claudeLocal model arguments', () => {
    beforeEach(() => {
        harness.spawn.mockClear()
        harness.claudeCheckSession.mockReset()
        harness.claudeCheckSession.mockReturnValue(true)
    })

    it('launches Claude with the current session model', async () => {
        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/workspace',
            hookSettingsPath: '/tmp/hooks.json',
            model: 'claude-opus-4-1'
        })

        expect(getSpawnArgs()).toEqual([
            '--append-system-prompt', 'HAPI system prompt',
            '--model', 'claude-opus-4-1',
            '--settings', '/tmp/hooks.json'
        ])
    })

    it('replaces a stale startup model with the current session model', async () => {
        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/workspace',
            hookSettingsPath: '/tmp/hooks.json',
            claudeArgs: ['--model', 'claude-haiku-4-5', '--verbose'],
            model: 'claude-opus-4-1'
        })

        const args = getSpawnArgs()
        expect(args).not.toContain('claude-haiku-4-5')
        expect(args).toContain('--verbose')
        expect(args.filter((arg) => arg === '--model')).toHaveLength(1)
        expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual([
            '--model', 'claude-opus-4-1'
        ])
    })

    it('removes a stale startup model when the session returns to the default', async () => {
        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/workspace',
            hookSettingsPath: '/tmp/hooks.json',
            claudeArgs: ['--model=claude-haiku-4-5', '--verbose'],
            model: null
        })

        const args = getSpawnArgs()
        expect(args).not.toContain('--model=claude-haiku-4-5')
        expect(args).not.toContain('--model')
        expect(args).toContain('--verbose')
    })
})

describe('claudeLocal resume probe (#1933)', () => {
    beforeEach(() => {
        harness.spawn.mockClear()
        harness.mkdirSync.mockClear()
        harness.getProjectPath.mockReset()
        harness.getProjectPath.mockReturnValue('/tmp/claude-project')
        harness.claudeCheckSession.mockReset()
        harness.claudeCheckSession.mockReturnValue(true)
    })

    it('applies CLAUDE_CONFIG_DIR from claudeEnvVars before resolving and creating projectDir', async () => {
        const previous = process.env.CLAUDE_CONFIG_DIR
        delete process.env.CLAUDE_CONFIG_DIR
        try {
            harness.getProjectPath.mockImplementation((workingDir: string) => {
                expect(process.env.CLAUDE_CONFIG_DIR).toBe('.claude-custom')
                return `${workingDir}/.claude-custom/projects/ws`
            })

            await claudeLocal({
                abort: new AbortController().signal,
                sessionId: null,
                path: '/workspace',
                hookSettingsPath: '/tmp/hooks.json',
                claudeEnvVars: { CLAUDE_CONFIG_DIR: '.claude-custom' }
            })

            expect(harness.getProjectPath).toHaveBeenCalledWith('/workspace')
            expect(harness.mkdirSync).toHaveBeenCalledWith('/workspace/.claude-custom/projects/ws', { recursive: true })
        } finally {
            if (previous === undefined) {
                delete process.env.CLAUDE_CONFIG_DIR
            } else {
                process.env.CLAUDE_CONFIG_DIR = previous
            }
        }
    })

    it('throws resume_unavailable for an explicit --resume target missing on disk', async () => {
        harness.claudeCheckSession.mockReturnValue(false)

        await expect(claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/workspace',
            hookSettingsPath: '/tmp/hooks.json',
            claudeArgs: ['--resume', 'c66b46bc-7647-491a-9cd4-06ba640b9910']
        })).rejects.toMatchObject({
            name: 'ClaudeResumeUnavailableError',
            code: 'resume_unavailable',
            resumeSessionId: 'c66b46bc-7647-491a-9cd4-06ba640b9910'
        } satisfies Partial<ClaudeResumeUnavailableError>)

        expect(harness.spawn).not.toHaveBeenCalled()
        expect(harness.claudeCheckSession).toHaveBeenCalledWith(
            'c66b46bc-7647-491a-9cd4-06ba640b9910',
            '/workspace'
        )
    })

    it('does not treat a picker --resume search as a transcript id', async () => {
        harness.claudeCheckSession.mockReturnValue(false)

        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/workspace',
            hookSettingsPath: '/tmp/hooks.json',
            claudeArgs: ['--resume', 'release-plan']
        })

        expect(harness.spawn).toHaveBeenCalled()
        expect(harness.claudeCheckSession).not.toHaveBeenCalled()
    })

    it.each([
        ['-r', (id: string) => ['-r', id, '--fork-session']],
        ['--resume=', (id: string) => [`--resume=${id}`, '--fork-session']]
    ] as const)('retries an unmaterialized local fork from %s instead of probing the child', async (_label, argsFor) => {
        const source = 'aaaaaaaa-1111-4111-8111-111111111111'
        const child = 'bbbbbbbb-2222-4222-8222-222222222222'
        harness.claudeCheckSession.mockImplementation((id?: string) => id === source)

        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: child,
            path: '/workspace',
            hookSettingsPath: '/tmp/hooks.json',
            claudeArgs: [...argsFor(source)]
        })

        expect(harness.spawn).toHaveBeenCalled()
        expect(harness.claudeCheckSession).toHaveBeenCalledWith(source, '/workspace')
        expect(harness.claudeCheckSession).not.toHaveBeenCalledWith(child, '/workspace')
    })

    it('starts a local fresh id without --resume when its transcript is still missing', async () => {
        const fresh = 'cccccccc-3333-4333-8333-333333333333'
        harness.claudeCheckSession.mockReturnValue(false)
        const onUnmaterializedFreshStart = vi.fn()

        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: fresh,
            path: '/workspace',
            hookSettingsPath: '/tmp/hooks.json',
            allowUnmaterializedFresh: true,
            onUnmaterializedFreshStart
        })

        expect(harness.spawn).toHaveBeenCalled()
        expect(getSpawnArgs()).not.toContain('--resume')
        expect(onUnmaterializedFreshStart).toHaveBeenCalledTimes(1)
    })

    it('resumes a local fresh id once its transcript exists', async () => {
        const fresh = 'cccccccc-3333-4333-8333-333333333333'
        harness.claudeCheckSession.mockReturnValue(true)
        const onResumeTranscriptFound = vi.fn()
        const onUnmaterializedFreshStart = vi.fn()

        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: fresh,
            path: '/workspace',
            hookSettingsPath: '/tmp/hooks.json',
            allowUnmaterializedFresh: true,
            onResumeTranscriptFound,
            onUnmaterializedFreshStart
        })

        expect(getSpawnArgs()).toContain('--resume')
        expect(getSpawnArgs()).toContain(fresh)
        expect(onResumeTranscriptFound).toHaveBeenCalledWith(fresh)
        expect(onUnmaterializedFreshStart).not.toHaveBeenCalled()
    })
})

describe('claudeLocal permission mode arguments', () => {
    beforeEach(() => {
        harness.spawn.mockClear()
    })

    it.each(['acceptEdits', 'bypassPermissions', 'plan', 'auto'] as const)('launches the TUI with --permission-mode %s', async (permissionMode) => {
        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/workspace',
            hookSettingsPath: '/tmp/hooks.json',
            permissionMode
        })

        const args = getSpawnArgs()
        expect(args.slice(args.indexOf('--permission-mode'), args.indexOf('--permission-mode') + 2)).toEqual([
            '--permission-mode', permissionMode
        ])
    })

    it('leaves the default mode to Claude settings', async () => {
        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/workspace',
            hookSettingsPath: '/tmp/hooks.json',
            permissionMode: 'default'
        })

        expect(getSpawnArgs()).not.toContain('--permission-mode')
    })
})
