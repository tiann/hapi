import { EventEmitter } from 'node:events'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { RunAiSearchPromptRequestSchema } from '@hapi/protocol'
import { isProcessAlive } from '@/utils/process'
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
    // Stand-in executables, so the isolation tests run on machines without the CLIs.
    let binDir = ''
    let claudePath = ''
    let piPath = ''
    let fixtureEnv: NodeJS.ProcessEnv = {}

    beforeAll(async () => {
        const extension = process.platform === 'win32' ? '.exe' : ''
        binDir = await mkdtemp(join(tmpdir(), 'hapi-test-ai-search-bin-'))
        claudePath = join(binDir, `claude${extension}`)
        piPath = join(binDir, `pi${extension}`)
        await writeFile(claudePath, '', { mode: 0o755 })
        await writeFile(piPath, '', { mode: 0o755 })
        fixtureEnv = { PATH: binDir, PATHEXT: '.exe', HAPI_CLAUDE_PATH: claudePath }
    })

    afterAll(async () => {
        await rm(binDir, { recursive: true, force: true })
    })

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
        const invocation = await buildAiSearchInvocation('claude', 'find my pr', 10_000, fixtureEnv, 'sonnet')
        try {
            expect(invocation.command).toBe(claudePath)
            expect(invocation.args).toContain('--print')
            expect(invocation.args).toContain('--no-session-persistence')
            expect(invocation.args).toContain('--strict-mcp-config')
            const toolsIdx = invocation.args.indexOf('--tools')
            expect(toolsIdx).toBeGreaterThanOrEqual(0)
            expect(invocation.args[toolsIdx + 1]).toBe('')
            expect(invocation.args.slice(-2)).toEqual(['--model', 'sonnet'])
            // A user UserPromptSubmit hook would otherwise receive the prompt.
            expect(invocation.args[invocation.args.indexOf('--setting-sources') + 1]).toBe('user')
            expect(JSON.parse(invocation.args[invocation.args.indexOf('--settings') + 1]!)).toEqual({ disableAllHooks: true })
            expect(invocation.args).not.toContain('find my pr')
            expect(invocation.stdinText).toBe('find my pr')
            expect(invocation.cwd).toContain('hapi-ai-search-')
        } finally {
            await invocation.cleanup?.()
        }
    })

    it('enforces --no-tools and isolated cwd for pi', async () => {
        const invocation = await buildAiSearchInvocation('pi', 'find my pr', 10_000, fixtureEnv, 'openai/gpt-5-mini')
        try {
            expect(invocation.command).toBe(piPath)
            expect(invocation.args).toContain('--print')
            expect(invocation.args).toContain('--no-session')
            expect(invocation.args).toContain('--no-tools')
            expect(invocation.args).toContain('--no-extensions')
            expect(invocation.args).toContain('--no-skills')
            expect(invocation.args).toContain('--no-context-files')
            const modelIdx = invocation.args.indexOf('--model')
            expect(invocation.args[modelIdx + 1]).toBe('openai/gpt-5-mini')
            // Windows caps a command line at 32,767 characters.
            expect(invocation.args).not.toContain('find my pr')
            expect(invocation.stdinText).toBe('find my pr')
            expect(invocation.cwd).toContain('hapi-ai-search-')
        } finally {
            await invocation.cleanup?.()
        }
    })

    it('launches a CLI found through a relative PATH entry by its absolute path', async () => {
        // The CLI starts in a temporary directory, where a relative path would not resolve.
        const env = { PATH: relative(process.cwd(), binDir), PATHEXT: '.exe' }
        for (const [agent, expected] of [['claude', claudePath], ['pi', piPath]] as const) {
            const invocation = await buildAiSearchInvocation(agent, 'find my pr', 10_000, env)
            await invocation.cleanup?.()
            expect(invocation.command).toBe(expected)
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
                    args: ['--print', '--no-tools'],
                    stdinText: 'hello'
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

    it('surfaces an API error printed on stdout by a failed CLI', async () => {
        const result = await runAiSearchPrompt(
            { agent: 'claude', prompt: 'hello' },
            {
                checkAvailability: () => ({ agent: 'claude', available: true }),
                buildInvocation: async () => ({ command: 'claude', cwd: '/tmp', args: [], stdinText: 'hello' }),
                spawnImpl: () => makeFakeChild({ exitCode: 1, stdout: 'API Error: 402 quota exhausted' })
            }
        )
        expect(result).toEqual({ ok: false, code: 'failed', error: 'API Error: 402 quota exhausted' })
    })

    it('delivers a prompt larger than the Windows command-line limit to a real child over stdin', async () => {
        const prompt = '历史'.repeat(40_000)
        const result = await runAiSearchPrompt(
            { agent: 'pi', prompt },
            {
                checkAvailability: () => ({ agent: 'pi', available: true }),
                buildInvocation: async () => ({
                    command: process.execPath,
                    cwd: process.cwd(),
                    args: ['-e', "let n='';process.stdin.setEncoding('utf8').on('data',d=>n+=d).on('end',()=>console.log(n.length))"],
                    stdinText: prompt
                })
            }
        )
        expect(result).toEqual({ ok: true, text: String(prompt.length) })
    })

    it('stops the child when the hub cancels the search', async () => {
        const controller = new AbortController()
        const cleanup = vi.fn(async () => {})
        const startedAt = Date.now()
        let pid: number | undefined
        const result = await runAiSearchPrompt(
            { agent: 'pi', prompt: 'hello' },
            {
                signal: controller.signal,
                checkAvailability: () => ({ agent: 'pi', available: true }),
                buildInvocation: async () => ({
                    command: process.execPath, cwd: process.cwd(), args: ['-e', 'setInterval(() => {}, 1000)'], stdinText: 'hello', cleanup
                }),
                spawnImpl: (command, args, opts) => {
                    const child = spawn(command, args, opts)
                    pid = child.pid
                    setTimeout(() => controller.abort(), 50)
                    return child
                }
            }
        )
        expect(result).toEqual({ ok: false, code: 'failed', error: 'AI search was canceled' })
        expect(Date.now() - startedAt).toBeLessThan(15_000)
        expect(isProcessAlive(pid!)).toBe(false)
        expect(cleanup).toHaveBeenCalledTimes(1)
    })

    it('does not start a search that was already canceled', async () => {
        const spawnImpl = vi.fn()
        const result = await runAiSearchPrompt({ agent: 'pi', prompt: 'hello' }, {
            signal: AbortSignal.abort(),
            checkAvailability: () => ({ agent: 'pi', available: true }),
            buildInvocation: async () => ({ command: 'pi', cwd: '/tmp', args: [], stdinText: 'hello' }),
            spawnImpl
        })
        expect(result.ok).toBe(false)
        expect(spawnImpl).not.toHaveBeenCalled()
    })

    it('reports a timeout and stops the child', async () => {
        const child = makeFakeChild({})
        child.stdin!.removeAllListeners('finish')
        const result = await runAiSearchPrompt(
            { agent: 'pi', prompt: 'hello', timeoutMs: 1_000 },
            {
                checkAvailability: () => ({ agent: 'pi', available: true }),
                buildInvocation: async () => ({ command: 'pi', cwd: '/tmp', args: [], stdinText: 'hello' }),
                spawnImpl: () => child
            }
        )
        expect(result).toMatchObject({ ok: false, code: 'timeout' })
        expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    })
})
