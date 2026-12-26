import type { ChildProcess } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve as resolvePath } from 'node:path'
import spawn from 'cross-spawn'
import {
    AI_SEARCH_CLI_AGENTS,
    AI_SEARCH_DEFAULT_TIMEOUT_MS,
    AI_SEARCH_MAX_TIMEOUT_MS,
    normalizeAiSearchModel,
    type AiSearchCliAgent,
    type RunAiSearchPromptRequest,
    type RunAiSearchPromptResponse
} from '@hapi/protocol'
import { getAgentAvailability } from '@/agent/agentAvailability'
import { getAgentLaunchCommand, resolveExecutable } from '@/agent/agentLaunchCommand'
import { getDefaultClaudeCodePath } from '@/claude/sdk/utils'
import { resolveCodexCommand, resolveSelectedCodexCommand } from '@/codex/utils/codexExecutable'
import { logger } from '@/ui/logger'
import { killProcessByChildProcess } from '@/utils/process'
import { createAiSearchWorkspace, PI_AI_SEARCH_ISOLATION_ARGS, resolvePiExecutablePath } from './piIsolation'

const MAX_OUTPUT_BYTES = 512 * 1024

/**
 * Codex has no single "no tools" switch, so this turns off every feature that
 * can act and leaves a read-only sandbox behind them. Its patch tool remains
 * and is refused by that sandbox, with nobody asked to approve it. An unknown
 * feature name makes Codex exit with an error, so a version these flags do not
 * fit fails instead of running with more access.
 */
const CODEX_ISOLATION_ARGS = [
    '--skip-git-repo-check',
    '--ephemeral',
    // MCP servers, `notify` and custom providers live here; auth does not.
    '--ignore-user-config',
    '--ignore-rules',
    '--color', 'never',
    '--sandbox', 'read-only',
    '--no-subagents',
    ...[
        'shell_tool', 'unified_exec', 'view_image', 'multi_agent', 'goals', 'image_generation',
        'apps', 'plugins', 'hooks', 'browser_use', 'computer_use'
    ].flatMap((feature) => ['--disable', feature]),
    '-c', 'web_search="disabled"',
    '-c', 'approval_policy="never"'
]

/**
 * Permission rules alone leave agy able to search the web, so it ranks as a
 * custom agent that declares no tools; the deny rules are a second layer. What
 * remains is a list of its own background tasks. An unknown agent name makes a
 * headless run fail, so a lost definition cannot fall back to the full agent.
 *
 * Known gap: agy has no switch for `hooks.json`, so hooks the machine's owner
 * installed still run and see the prompt, as in all their agy sessions.
 */
const AGY_AGENT_NAME = 'hapi-ranker'
const AGY_AGENT_DEFINITION = `---
name: ${AGY_AGENT_NAME}
description: Ranks session search results.
tools: []
---
Answer from the text in the message only.
`
const AGY_SETTINGS = {
    permissions: {
        allow: [],
        ask: [],
        deny: [
            'command(*)', 'write_file(*)', 'read_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)', 'browser(*)'
        ]
    }
}
const AGY_CLEANUP_TIMEOUT_MS = 10_000

export type SpawnAiSearchFn = (
    command: string,
    args: string[],
    options: {
        cwd: string
        env: NodeJS.ProcessEnv
        stdio: ['pipe', 'pipe', 'pipe']
        windowsHide: true
    }
) => ChildProcess

export type AiSearchCommandInvocation = {
    command: string
    args: string[]
    cwd: string
    /** Candidate history always travels over stdin, never in argv. */
    stdinText: string
    /** Finds the answer in a successful run's stdout. Default: all of it. */
    readAnswer?: (stdout: string) => { text: string } | { error: string }
    /** Finds the reason in a failed run's stderr. Default: all of it. */
    readError?: (stderr: string) => string | undefined
    /** Also runs after a failed, timed out or canceled run, with the stdout so far. */
    cleanup?: (stdout?: string) => Promise<void>
}

/**
 * Codex repeats the whole prompt on stderr, so take only its own error line:
 * an error message must not carry history excerpts.
 */
export function readCodexError(stderr: string): string | undefined {
    return stripTerminalOutput(stderr).split('\n').filter((line) => /^error:/i.test(line)).at(-1)
}

function parseAgyEvents(stdout: string): Array<Record<string, any>> {
    return stdout.split('\n').flatMap((line) => {
        try {
            const event: unknown = JSON.parse(line)
            return event && typeof event === 'object' ? [event as Record<string, any>] : []
        } catch {
            return []
        }
    })
}

export function readAgyAnswer(stdout: string): { text: string } | { error: string } {
    const result = parseAgyEvents(stdout).find((event) => event.event === 'result')?.result
    if (result?.status === 'SUCCESS' && typeof result.response === 'string') return { text: result.response }
    return {
        error: typeof result?.error === 'string' && result.error
            ? result.error
            : 'Agent agy returned no answer'
    }
}

/** The conversation this run created, or undefined unless it is a plain ID. */
export function readAgyConversationId(stdout: string): string | undefined {
    const id = parseAgyEvents(stdout).find((event) => event.conversation_id)?.conversation_id
    return typeof id === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ? id : undefined
}

/**
 * agy saves every conversation and cannot be told not to, so delete the one
 * this search made: it holds history excerpts and would fill the owner's list.
 */
async function deleteAgyConversation(command: string, stdout: string, env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
    const id = readAgyConversationId(stdout)
    if (!id) return
    await new Promise<void>((resolve) => {
        const child = spawn(command, ['conversations', 'clean', '--yes', id], {
            cwd, env, stdio: 'ignore', windowsHide: true, timeout: AGY_CLEANUP_TIMEOUT_MS
        })
        child.on('error', (error) => {
            logger.debug('[aiSearch] could not delete the agy conversation', error)
            resolve()
        })
        child.on('close', (code) => {
            if (code !== 0) logger.debug(`[aiSearch] deleting the agy conversation exited with ${code}`)
            resolve()
        })
    })
}

export async function buildAiSearchInvocation(
    agent: AiSearchCliAgent,
    prompt: string,
    _timeoutMs: number,
    env: NodeJS.ProcessEnv = process.env,
    model?: string
): Promise<AiSearchCommandInvocation> {
    if (!(AI_SEARCH_CLI_AGENTS as readonly string[]).includes(agent)) {
        throw new Error(`Agent "${agent}" is not permitted for AI session search`)
    }

    const normalizedModel = normalizeAiSearchModel(model)
    const { cwd, cleanup } = await createAiSearchWorkspace()

    try {
        if (agent === 'claude') {
            const rawCommand = getDefaultClaudeCodePath(env)
            const command = resolveExecutable(rawCommand, {
                pathValue: env.PATH,
                pathExt: env.PATHEXT
            })
            if (!command) {
                throw new Error('Claude CLI executable not found')
            }
            return {
                // PATH entries may be relative, and the CLI starts in another directory.
                command: resolvePath(command),
                cwd,
                args: [
                    '--print',
                    '--no-session-persistence',
                    '--tools', '',
                    '--strict-mcp-config',
                    // Hooks are separate from tools and MCP: without this a user
                    // UserPromptSubmit hook would receive the history excerpts.
                    '--setting-sources', 'user',
                    '--settings', JSON.stringify({ disableAllHooks: true }),
                    '--output-format', 'text',
                    ...(normalizedModel ? ['--model', normalizedModel] : [])
                ],
                stdinText: prompt,
                cleanup
            }
        }

        if (agent === 'codex') {
            // The same override the availability check and sessions honor.
            const selected = env.HAPI_CODEX_APP_SERVER_BIN?.trim()
            const codex = selected ? resolveSelectedCodexCommand(selected) : resolveCodexCommand(env)
            const command = resolveExecutable(codex.command, { pathValue: env.PATH, pathExt: env.PATHEXT })
            if (!command) {
                throw new Error('Codex CLI executable not found')
            }
            return {
                command: resolvePath(command),
                cwd,
                args: [
                    ...codex.args,
                    'exec',
                    ...CODEX_ISOLATION_ARGS,
                    ...(normalizedModel ? ['--model', normalizedModel] : []),
                    '-'
                ],
                stdinText: prompt,
                readError: readCodexError,
                cleanup
            }
        }

        if (agent === 'agy') {
            const found = resolveExecutable(getAgentLaunchCommand('agy', env), {
                pathValue: env.PATH,
                pathExt: env.PATHEXT
            })
            if (!found) {
                throw new Error('Agy CLI executable not found')
            }
            const command = resolvePath(found)
            const agentsDir = join(cwd, '.agents', 'agents')
            await mkdir(agentsDir, { recursive: true })
            await writeFile(join(agentsDir, `${AGY_AGENT_NAME}.md`), AGY_AGENT_DEFINITION)
            return {
                command,
                cwd,
                args: [
                    '--agent', AGY_AGENT_NAME,
                    '--sandbox',
                    '--no-server',
                    '--disable-slash-commands',
                    '--settings', JSON.stringify(AGY_SETTINGS),
                    ...(normalizedModel ? ['--model', normalizedModel] : []),
                    '--input-format', 'stream-json',
                    '--output-format', 'stream-json',
                    // Empty: `--print` would otherwise take the next argument as the prompt.
                    '--print='
                ],
                stdinText: `${JSON.stringify({ event: 'user', message: { role: 'user', content: prompt } })}\n`,
                readAnswer: readAgyAnswer,
                cleanup: async (stdout = '') => {
                    await deleteAgyConversation(command, stdout, env, cwd)
                    await cleanup()
                }
            }
        }

        // pi: --no-tools disables all built-in and extension tools; ephemeral
        // isolated cwd. Print mode reads a piped prompt from stdin, which keeps
        // it clear of the Windows command-line length limit.
        const command = resolvePiExecutablePath(env)
        if (!command) {
            throw new Error('Pi CLI executable not found')
        }
        return {
            command,
            cwd,
            args: [
                '--print',
                ...PI_AI_SEARCH_ISOLATION_ARGS,
                '--mode', 'text',
                ...(normalizedModel ? ['--model', normalizedModel] : [])
            ],
            stdinText: prompt,
            cleanup
        }
    } catch (error) {
        await cleanup()
        throw error
    }
}

export function stripTerminalOutput(value: string): string {
    // eslint-disable-next-line no-control-regex
    return value.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trim()
}

export async function runAiSearchPrompt(
    request: RunAiSearchPromptRequest,
    deps: {
        env?: NodeJS.ProcessEnv
        /** Stops the CLI when the hub cancels the search. */
        signal?: AbortSignal
        spawnImpl?: SpawnAiSearchFn
        checkAvailability?: typeof getAgentAvailability
        buildInvocation?: typeof buildAiSearchInvocation
    } = {}
): Promise<RunAiSearchPromptResponse> {
    if (!(AI_SEARCH_CLI_AGENTS as readonly string[]).includes(request.agent)) {
        return {
            ok: false,
            code: 'unavailable',
            error: `Agent ${request.agent} is not permitted for AI session search`
        }
    }

    const env = deps.env ?? process.env
    const checkAvailability = deps.checkAvailability ?? getAgentAvailability
    const availability = checkAvailability(request.agent, env)
    if (!availability.available) {
        return {
            ok: false,
            code: 'unavailable',
            error: `Agent ${request.agent} is not available on this machine`
        }
    }

    const timeoutMs = Math.min(
        AI_SEARCH_MAX_TIMEOUT_MS,
        Math.max(1_000, request.timeoutMs ?? AI_SEARCH_DEFAULT_TIMEOUT_MS)
    )

    let invocation: AiSearchCommandInvocation
    try {
        const build = deps.buildInvocation ?? buildAiSearchInvocation
        invocation = await build(request.agent, request.prompt, timeoutMs, env, request.model)
    } catch (error) {
        return {
            ok: false,
            code: 'unavailable',
            error: error instanceof Error ? error.message : 'Failed to resolve agent executable'
        }
    }

    // cross-spawn also launches npm `.cmd` shims on Windows without a raw shell.
    const spawnImpl = deps.spawnImpl ?? ((cmd, args, opts) => spawn(cmd, args, opts))

    let stdoutSoFar = ''
    const canceled = { ok: false, code: 'failed', error: 'AI search was canceled' } as const

    try {
        if (deps.signal?.aborted) return canceled
        const outcome = await new Promise<{
            exitCode: number | null
            stdout: string
            stderr: string
            timedOut: boolean
        }>((resolve, reject) => {
            const child = spawnImpl(invocation.command, invocation.args, {
                cwd: invocation.cwd,
                env,
                stdio: ['pipe', 'pipe', 'pipe'],
                windowsHide: true
            })

            const stdoutChunks: Buffer[] = []
            const stderrChunks: Buffer[] = []
            let stdoutBytes = 0
            let stderrBytes = 0
            let settled = false
            let timedOut = false

            const stop = () => {
                // A Windows shim runs the CLI under cmd.exe, so stop the whole
                // tree. Settle even if something in it refuses to exit.
                const stopped = child.pid
                    ? killProcessByChildProcess(child, true).catch(() => false)
                    : Promise.resolve(child.kill('SIGKILL'))
                void stopped.then(() => finish(() => resolve({
                    exitCode: null,
                    stdout: Buffer.concat(stdoutChunks).toString('utf8'),
                    stderr: '',
                    timedOut
                })))
            }
            const timer = setTimeout(() => {
                timedOut = true
                stop()
            }, timeoutMs)
            deps.signal?.addEventListener('abort', stop, { once: true })

            const finish = (cb: () => void) => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                deps.signal?.removeEventListener('abort', stop)
                cb()
            }

            child.stdout?.on('data', (chunk: Buffer) => {
                if (stdoutBytes >= MAX_OUTPUT_BYTES) return
                const remaining = MAX_OUTPUT_BYTES - stdoutBytes
                const slice = chunk.subarray(0, remaining)
                stdoutChunks.push(slice)
                stdoutBytes += slice.byteLength
            })

            child.stderr?.on('data', (chunk: Buffer) => {
                if (stderrBytes >= MAX_OUTPUT_BYTES) return
                const remaining = MAX_OUTPUT_BYTES - stderrBytes
                const slice = chunk.subarray(0, remaining)
                stderrChunks.push(slice)
                stderrBytes += slice.byteLength
            })

            child.on('error', (error) => {
                finish(() => reject(error))
            })

            child.on('close', (exitCode) => {
                finish(() => resolve({
                    exitCode,
                    stdout: Buffer.concat(stdoutChunks).toString('utf8'),
                    stderr: Buffer.concat(stderrChunks).toString('utf8'),
                    timedOut
                }))
            })

            child.stdin?.on('error', () => {
                // Process may exit early before consuming stdin.
            })
            child.stdin?.end(invocation.stdinText, 'utf8')
        })

        stdoutSoFar = outcome.stdout
        if (deps.signal?.aborted) return canceled

        if (outcome.timedOut) {
            return {
                ok: false,
                code: 'timeout',
                error: `Agent ${request.agent} timed out after ${Math.round(timeoutMs / 1000)}s`
            }
        }

        const answer = invocation.readAnswer?.(outcome.stdout) ?? { text: outcome.stdout }
        const text = 'text' in answer ? stripTerminalOutput(answer.text) : ''

        // CLIs may print API errors (quota, auth) on stdout, so never treat a
        // failed run's output as a ranking.
        if (outcome.exitCode !== 0) {
            const stderr = invocation.readError
                ? invocation.readError(outcome.stderr)
                : stripTerminalOutput(outcome.stderr)
            const detail = (stderr || text || ('error' in answer ? answer.error : '')).slice(0, 300)
            return {
                ok: false,
                code: 'failed',
                error: detail || `Agent ${request.agent} exited with code ${outcome.exitCode}`
            }
        }

        if ('error' in answer) {
            return { ok: false, code: 'failed', error: answer.error.slice(0, 300) }
        }

        if (!text) {
            return {
                ok: false,
                code: 'failed',
                error: `Agent ${request.agent} returned empty output`
            }
        }

        return { ok: true, text }
    } catch (error) {
        return {
            ok: false,
            code: 'failed',
            error: error instanceof Error ? error.message : 'Failed to run agent CLI'
        }
    } finally {
        await invocation.cleanup?.(stdoutSoFar)
    }
}
