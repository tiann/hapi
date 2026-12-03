import { AcpSdkBackend } from '@/agent/backends/acp'
import { getAgentLaunchCommand } from '@/agent/agentLaunchCommand'
import type { GrokRuntime } from '@/agent/grokCliRuntime'
import { assertSafeWindowsShellArg } from './windowsShellArgs'

const ANSI_SGR_PATTERN = /\u001b\[[0-9;]*m/g

function stripAnsi(value: string): string {
    return value.replace(ANSI_SGR_PATTERN, '')
}

function filterEnv(env: NodeJS.ProcessEnv): Record<string, string> {
    const result: Record<string, string> = {}
    for (const [key, value] of Object.entries(env)) {
        if (value !== undefined) {
            result[key] = value
        }
    }
    return result
}

type GrokBackendOptions = { cwd: string; model?: string; effort?: string; runtime?: GrokRuntime }

// The Cursor-compatible aliases expose ACP directly and inherit the process cwd.
function usesGrokAcpAlias(runtime?: GrokRuntime): boolean {
    return runtime?.kind === 'unified' && runtime.command !== 'grok'
}

export function buildGrokAgentArgs(opts: GrokBackendOptions): string[] {
    assertSafeWindowsShellArg(opts.cwd, 'cwd')
    if (opts.model) assertSafeWindowsShellArg(opts.model, 'model')
    if (opts.effort) assertSafeWindowsShellArg(opts.effort, 'effort')

    // --cwd is a top-level Grok flag and must precede the `agent` subcommand.
    // session/new also carries cwd, but setting it at process start ensures
    // Grok discovers the correct project rules/plugins before initialization.
    const usesAlias = usesGrokAcpAlias(opts.runtime)
    const args = usesAlias ? [] : ['--cwd', opts.cwd, 'agent']
    if (opts.model) {
        args.push('--model', opts.model)
    }
    if (opts.effort && opts.runtime?.kind !== 'unified') {
        args.push('--reasoning-effort', opts.effort)
    }
    args.push(usesAlias ? 'acp' : 'stdio')
    return args
}

export function buildGrokAcpLaunch(opts: GrokBackendOptions) {
    return {
        command: opts.runtime?.command ?? getAgentLaunchCommand('grok'),
        args: buildGrokAgentArgs(opts),
        ...(usesGrokAcpAlias(opts.runtime) ? { cwd: opts.cwd } : {})
    }
}

export function createGrokBackend(opts: GrokBackendOptions): AcpSdkBackend {
    const { command, args, cwd } = buildGrokAcpLaunch(opts)
    return new AcpSdkBackend({
        command,
        args,
        spawnCwd: cwd,
        env: filterEnv(process.env),
        // Grok ACP emits true agent_message_chunk deltas. Default overlap
        // dedupe treats a later "0" after "300" as an already-buffered suffix
        // and drops it, so the hub stores 300 instead of 3000.
        textChunkMode: 'delta',
        flavor: 'grok'
    })
}

export function isGrokAuthenticationError(error: unknown): boolean {
    return /authentication required|no auth method id provided/i.test(error instanceof Error ? error.message : String(error))
}

export function formatGrokError(error: unknown, runtime?: GrokRuntime): string {
    const message = stripAnsi(error instanceof Error ? error.message : String(error))
    if (isGrokAuthenticationError(message)) {
        if (runtime?.kind === 'unified') {
            return `Grok Build authentication required. Run \`${runtime.command} login\` on this machine and sign in with your provider.`
        }
        return 'Grok authentication required. Run `grok login --device-auth` on this machine, or configure XAI_API_KEY.'
    }
    return message
}

/**
 * Grok 0.2.93 generates a session title through its separate
 * GROK_SESSION_SUMMARY_MODEL route. Accounts whose catalog only exposes
 * grok-4.5 can receive a non-fatal 402 for that default grok-build request
 * while the selected grok-4.5 turn continues normally. The prompt rejection,
 * if any, is reported separately by backend.prompt(), so suppressing this
 * auxiliary stderr line cannot hide a failed main turn.
 */
export function isGrokBuildAuxiliaryQuotaError(
    value: string,
    activeModel: string | null | undefined
): boolean {
    if (!activeModel || activeModel === 'grok-build') return false
    const message = stripAnsi(value)
    return /(?:status\s*=\s*)?402\s+Payment Required/i.test(message)
        && /model_id\s*=\s*grok-build\b/i.test(message)
        && /(?:spending-limit|run out of credits|need a Grok subscription)/i.test(message)
}
