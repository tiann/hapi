import { EventEmitter } from 'node:events'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { RunAiSearchPromptRequestSchema } from '@hapi/protocol'
import { isProcessAlive } from '@/utils/process'
import {
    buildAiSearchInvocation,
    readAgyAnswer,
    readAgyConversationId,
    readCodexError,
    runAiSearchPrompt,
    type SpawnAiSearchFn
} from './runAiSearchPrompt'

// The real deadline is 10 seconds.
vi.mock('@hapi/protocol', async (importOriginal) => ({
    ...await importOriginal<typeof import('@hapi/protocol')>(),
    AI_SEARCH_CLEANUP_TIMEOUT_MS: 2_000
}))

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
    let codexPath = ''
    let agyPath = ''
    let fixtureEnv: NodeJS.ProcessEnv = {}

    beforeAll(async () => {
        const extension = process.platform === 'win32' ? '.exe' : ''
        binDir = await mkdtemp(join(tmpdir(), 'hapi-test-ai-search-bin-'))
        claudePath = join(binDir, `claude${extension}`)
        piPath = join(binDir, `pi${extension}`)
        await writeFile(claudePath, '', { mode: 0o755 })
        codexPath = join(binDir, `codex${extension}`)
        agyPath = join(binDir, `agy${extension}`)
        for (const path of [piPath, codexPath, agyPath]) await writeFile(path, '', { mode: 0o755 })
        fixtureEnv = { PATH: binDir, PATHEXT: '.exe', HAPI_CLAUDE_PATH: claudePath }
    })

    afterAll(async () => {
        await rm(binDir, { recursive: true, force: true })
    })

    it('rejects CLI agents whose containment has not been verified', async () => {
        for (const agent of ['opencode', 'cursor', 'provider']) {
            expect(RunAiSearchPromptRequestSchema.safeParse({ agent, prompt: 'hello' }).success).toBe(false)
        }
        await expect(buildAiSearchInvocation('cursor' as 'claude', 'hello', 10_000)).rejects.toThrow(/not permitted/)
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

    it('leaves codex nothing that can act', async () => {
        const invocation = await buildAiSearchInvocation('codex', 'find my pr', 10_000, fixtureEnv, 'gpt-5.5')
        await invocation.cleanup?.()
        const { args } = invocation
        expect(args[0]).toBe('exec')
        expect(args[args.indexOf('--sandbox') + 1]).toBe('read-only')
        for (const flag of ['--ephemeral', '--ignore-user-config', '--ignore-rules', '--no-subagents']) {
            expect(args).toContain(flag)
        }
        const disabled = args.filter((_arg, index) => args[index - 1] === '--disable')
        expect(disabled).toEqual(expect.arrayContaining(['shell_tool', 'unified_exec', 'apps', 'plugins', 'hooks', 'browser_use', 'computer_use']))
        expect(args).toContain('web_search="disabled"')
        expect(args).toContain('approval_policy="never"')
        // `-` reads the prompt from stdin.
        expect(args.slice(-3)).toEqual(['--model', 'gpt-5.5', '-'])
        expect(invocation.stdinText).toBe('find my pr')
    })

    it('uses the codex executable the runner is configured with', async () => {
        const invocation = await buildAiSearchInvocation('codex', 'find my pr', 10_000, {
            PATH: '', PATHEXT: '.exe', HAPI_CODEX_APP_SERVER_BIN: codexPath
        })
        await invocation.cleanup?.()
        expect(invocation.command).toBe(codexPath)
    })

    it('runs agy as an agent without tools and wraps the prompt as one stdin message', async () => {
        const prompt = 'find "my" pr\n--dangerously-skip-permissions'
        const invocation = await buildAiSearchInvocation('agy', prompt, 10_000, fixtureEnv, 'gemini-helium-low')
        try {
            const { args } = invocation
            expect(args[args.indexOf('--agent') + 1]).toBe('hapi-ranker')
            const definition = await readFile(join(invocation.cwd, '.agents', 'agents', 'hapi-ranker.md'), 'utf8')
            expect(definition).toContain('name: hapi-ranker\n')
            expect(definition).toContain('tools: []\n')
            expect(args).toContain('--sandbox')
            expect(args[args.indexOf('--model') + 1]).toBe('gemini-helium-low')
            const { permissions } = JSON.parse(args[args.indexOf('--settings') + 1]!)
            expect(permissions.allow).toEqual([])
            expect(permissions.deny).toEqual(expect.arrayContaining(['command(*)', 'write_file(*)', 'read_file(*)', 'read_url(*)', 'mcp(*)']))
            // A bare --print would swallow the flag after it as the prompt.
            expect(args.at(-1)).toBe('--print=')
            expect(args.join(' ')).not.toContain('my')
            expect(invocation.stdinText.trimEnd()).not.toContain('\n')
            expect(JSON.parse(invocation.stdinText)).toEqual({ event: 'user', message: { role: 'user', content: prompt } })
        } finally {
            await invocation.cleanup?.()
        }
    })

    it('reads the agy answer and conversation from its event stream', () => {
        const id = '9b728930-295f-48e4-ad6f-c4916ec49037'
        const init = JSON.stringify({ event: 'init', conversation_id: id, init: {} })
        const result = (value: object) => `${init}\nnoise\n${JSON.stringify({ event: 'result', result: value })}\n`

        expect(readAgyAnswer(result({ status: 'SUCCESS', response: '{"results":[]}' }))).toEqual({ text: '{"results":[]}' })
        expect(readAgyAnswer(result({ status: 'ERROR', response: 'partial', error: 'quota exhausted' }))).toEqual({ error: 'quota exhausted' })
        expect(readAgyAnswer(init)).toEqual({ error: 'Agent agy returned no answer' })

        expect(readAgyConversationId(`${init}\n{"event":"step_up`)).toBe(id)
        // The ID becomes an argument of a delete command, so nothing else passes.
        for (const bad of ['', '--older-than=0d', `${id} --yes`, 7]) {
            expect(readAgyConversationId(JSON.stringify({ event: 'init', conversation_id: bad }))).toBeUndefined()
        }
    })

    it.skipIf(process.platform === 'win32')('deletes the agy conversation of a search, even one that timed out', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'hapi-test-agy-'))
        const log = join(dir, 'calls')
        const id = '9b728930-295f-48e4-ad6f-c4916ec49037'
        await writeFile(join(dir, 'agy'), [
            '#!/bin/sh',
            `if [ "$1" = conversations ]; then echo "$@" >> '${log}'; exit 0; fi`,
            `echo '{"event":"init","conversation_id":"${id}"}'`,
            'if [ -n "$HANG" ]; then exec sleep 30; fi',
            'cat > /dev/null',
            `echo '{"event":"result","result":{"status":"SUCCESS","response":"done"}}'`
        ].join('\n'), { mode: 0o755 })
        const env = { PATH: `${dir}:${process.env.PATH}` }
        try {
            expect(await runAiSearchPrompt({ agent: 'agy', prompt: 'hello' }, { env })).toEqual({ ok: true, text: 'done' })
            expect(await runAiSearchPrompt({ agent: 'agy', prompt: 'hello', timeoutMs: 1_000 }, { env: { ...env, HANG: '1' } }))
                .toMatchObject({ ok: false, code: 'timeout' })
            const call = `conversations clean --yes ${id}\n`
            expect(await readFile(log, 'utf8')).toBe(call + call)
        } finally {
            await rm(dir, { recursive: true, force: true })
        }
    })

    it.skipIf(process.platform === 'win32')('returns the agy answer and kills a cleanup that will not stop', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'hapi-test-agy-'))
        const pidFile = join(dir, 'pid')
        await writeFile(join(dir, 'agy'), [
            '#!/bin/sh',
            `if [ "$1" = conversations ]; then trap '' TERM; echo $$ > '${pidFile}'; while :; do sleep 1; done; fi`,
            `echo '{"event":"init","conversation_id":"9b728930-295f-48e4-ad6f-c4916ec49037"}'`,
            'cat > /dev/null',
            `echo '{"event":"result","result":{"status":"SUCCESS","response":"done"}}'`
        ].join('\n'), { mode: 0o755 })
        try {
            const startedAt = Date.now()
            expect(await runAiSearchPrompt({ agent: 'agy', prompt: 'hello' }, { env: { PATH: `${dir}:${process.env.PATH}` } }))
                .toEqual({ ok: true, text: 'done' })
            expect(Date.now() - startedAt).toBeLessThan(8_000)
            const pid = Number(await readFile(pidFile, 'utf8'))
            await vi.waitFor(() => expect(isProcessAlive(pid)).toBe(false), { timeout: 5_000 })
        } finally {
            await rm(dir, { recursive: true, force: true })
        }
    }, 20_000)

    it('reports why codex failed without repeating the prompt it echoes', async () => {
        const stderr = 'OpenAI Codex\nuser\nsecret history\nwarning: slow\nERROR: model not supported\n'
        const run = (text: string) => runAiSearchPrompt({ agent: 'codex', prompt: 'hello' }, {
            checkAvailability: () => ({ agent: 'codex', available: true }),
            buildInvocation: async () => ({ command: 'codex', cwd: '/tmp', args: [], stdinText: 'hello', readError: readCodexError }),
            spawnImpl: () => makeFakeChild({ exitCode: 1, stderr: text })
        })
        expect(await run(stderr)).toEqual({ ok: false, code: 'failed', error: 'ERROR: model not supported' })
        expect(await run('user\nsecret history\n')).toEqual({ ok: false, code: 'failed', error: 'Agent codex exited with code 1' })
    })

    it('launches a CLI found through a relative PATH entry by its absolute path', async () => {
        // The CLI starts in a temporary directory, where a relative path would not resolve.
        const env = { PATH: relative(process.cwd(), binDir), PATHEXT: '.exe' }
        for (const [agent, expected] of [['claude', claudePath], ['pi', piPath], ['codex', codexPath], ['agy', agyPath]] as const) {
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
