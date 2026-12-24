import type { ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
import { killProcessByChildProcess } from '@/utils/process'

const MAX_OUTPUT_BYTES = 512 * 1024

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
    cleanup?: () => Promise<void>
}

export async function buildAiSearchInvocation(
    agent: AiSearchCliAgent,
    prompt: string,
    _timeoutMs: number,
    env: NodeJS.ProcessEnv = process.env,
    model?: string
): Promise<AiSearchCommandInvocation> {
    if (!(AI_SEARCH_CLI_AGENTS as readonly string[]).includes(agent)) {
        throw new Error(`Agent "${agent}" does not enforce a zero-tool boundary for AI session search`)
    }

    const normalizedModel = normalizeAiSearchModel(model)
    const cwd = await mkdtemp(join(tmpdir(), 'hapi-ai-search-'))
    const cleanup = async () => {
        await rm(cwd, { recursive: true, force: true }).catch(() => {})
    }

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
                command,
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

        // pi: --no-tools disables all built-in and extension tools; ephemeral
        // isolated cwd. Print mode reads a piped prompt from stdin, which keeps
        // it clear of the Windows command-line length limit.
        const rawCommand = getAgentLaunchCommand('pi', env)
        const command = resolveExecutable(rawCommand, {
            pathValue: env.PATH,
            pathExt: env.PATHEXT
        })
        if (!command) {
            throw new Error('Pi CLI executable not found')
        }
        return {
            command,
            cwd,
            args: [
                '--print',
                '--no-session',
                '--no-tools',
                '--no-extensions',
                '--no-skills',
                '--no-prompt-templates',
                '--no-themes',
                '--no-context-files',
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
    const availability = checkAvailability(request.agent, env, 'terminal')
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
                    stdout: '',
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

        if (deps.signal?.aborted) return canceled

        if (outcome.timedOut) {
            return {
                ok: false,
                code: 'timeout',
                error: `Agent ${request.agent} timed out after ${Math.round(timeoutMs / 1000)}s`
            }
        }

        const text = stripTerminalOutput(outcome.stdout)

        // CLIs may print API errors (quota, auth) on stdout, so never treat a
        // failed run's output as a ranking.
        if (outcome.exitCode !== 0) {
            const detail = (stripTerminalOutput(outcome.stderr) || text).slice(0, 300)
            return {
                ok: false,
                code: 'failed',
                error: detail || `Agent ${request.agent} exited with code ${outcome.exitCode}`
            }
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
        await invocation.cleanup?.()
    }
}
