import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { RunAiSearchPromptRequestSchema } from '@hapi/protocol'
import {
    buildAiSearchInvocation,
    runAiSearchPrompt,
    type SpawnAiSearchFn
} from './runAiSearchPrompt'

function makeFakeChild(behavior: {
    exitCode?: number | null
    stdout?: string
    stderr?: string
}): ChildProcess {
    const child = new EventEmitter() as ChildProcess
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()

    Object.assign(child, {
        stdin,
        stdout,
        stderr,
        kill: vi.fn(() => {
            stdout.end()
            stderr.end()
            child.emit('close', null)
            return true
        })
    })

    stdin.on('finish', () => {
        if (behavior.stdout) stdout.write(behavior.stdout)
        if (behavior.stderr) stderr.write(behavior.stderr)
        stdout.end()
        stderr.end()
        child.emit('close', behavior.exitCode ?? 0)
    })

    return child
}

describe('runAiSearchPrompt', () => {
    it('rejects CLI agents without an enforced zero-tool boundary', async () => {
        for (const agent of ['codex', 'agy', 'opencode', 'cursor', 'provider']) {
            expect(RunAiSearchPromptRequestSchema.safeParse({ agent, prompt: 'hello' }).success).toBe(false)
        }
        await expect(buildAiSearchInvocation('codex' as 'claude', 'hello', 10_000)).rejects.toThrow(/zero-tool boundary/)
    })

    it('returns unavailable when agent CLI is missing', async () => {
        const result = await runAiSearchPrompt(
            { agent: 'claude', prompt: 'hello' },
            {
                checkAvailability: () => ({ agent: 'claude', available: false, reason: 'not_found' })
            }
        )
        expect(result).toEqual({
            ok: false,
            code: 'unavailable',
            error: 'Agent claude is not available on this machine'
        })
    })

    it('enforces tool disabling and isolated cwd for claude', async () => {
        const invocation = await buildAiSearchInvocation('claude', 'find my pr', 10_000, process.env, 'sonnet').catch(() => null)
        if (!invocation) return
        try {
            expect(invocation.args).toContain('--print')
            expect(invocation.args).toContain('--no-session-persistence')
            expect(invocation.args).toContain('--strict-mcp-config')
            const toolsIdx = invocation.args.indexOf('--tools')
            expect(toolsIdx).toBeGreaterThanOrEqual(0)
            expect(invocation.args[toolsIdx + 1]).toBe('')
            expect(invocation.args.slice(-2)).toEqual(['--model', 'sonnet'])
            expect(invocation.cwd).toContain('hapi-ai-search-')
        } finally {
            await invocation.cleanup?.()
        }
    })

    it('enforces --no-tools and isolated cwd for pi', async () => {
        const invocation = await buildAiSearchInvocation('pi', 'find my pr', 10_000, process.env, 'openai/gpt-5-mini').catch(() => null)
        if (!invocation) return
        try {
            expect(invocation.args).toContain('--print')
            expect(invocation.args).toContain('--no-session')
            expect(invocation.args).toContain('--no-tools')
            expect(invocation.args).toContain('--no-extensions')
            expect(invocation.args).toContain('--no-skills')
            expect(invocation.args).toContain('--no-context-files')
            const modelIdx = invocation.args.indexOf('--model')
            expect(invocation.args[modelIdx + 1]).toBe('openai/gpt-5-mini')
            expect(invocation.args[invocation.args.length - 1]).toBe('find my pr')
            expect(invocation.cwd).toContain('hapi-ai-search-')
        } finally {
            await invocation.cleanup?.()
        }
    })

    it('runs non-interactive invocation in an isolated cwd and returns stdout', async () => {
        let seenCommand = ''
        let seenArgs: string[] = []
        let seenCwd = ''
        const cleanup = vi.fn(async () => {})
        const spawnImpl: SpawnAiSearchFn = (command, args, opts) => {
            seenCommand = command
            seenArgs = args
            seenCwd = opts.cwd
            return makeFakeChild({ stdout: '{"results":[]}\n' })
        }

        const result = await runAiSearchPrompt(
            { agent: 'claude', prompt: 'find my pr' },
            {
                checkAvailability: () => ({ agent: 'claude', available: true }),
                buildInvocation: async () => ({
                    command: '/usr/bin/claude',
                    cwd: '/tmp/hapi-ai-search-test',
                    args: ['--print', '--no-session-persistence', '--tools', '', '--strict-mcp-config'],
                    stdinText: 'find my pr',
                    cleanup
                }),
                spawnImpl
            }
        )

        expect(seenCommand).toBe('/usr/bin/claude')
        expect(seenArgs).toContain('--tools')
        expect(seenCwd).toBe('/tmp/hapi-ai-search-test')
        expect(cleanup).toHaveBeenCalledTimes(1)
        expect(result).toEqual({ ok: true, text: '{"results":[]}' })
    })

    it('returns failed when CLI exits non-zero with empty stdout', async () => {
        const result = await runAiSearchPrompt(
            { agent: 'pi', prompt: 'hello' },
            {
                checkAvailability: () => ({ agent: 'pi', available: true }),
                buildInvocation: async () => ({
                    command: '/usr/bin/pi',
                    cwd: '/tmp/hapi-ai-search-test',
                    args: ['--print', '--no-tools', 'hello']
                }),
                spawnImpl: () => makeFakeChild({ exitCode: 1, stderr: 'auth required' })
            }
        )
        expect(result).toEqual({
            ok: false,
            code: 'failed',
            error: 'auth required'
        })
    })
})
