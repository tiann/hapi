import { execFile } from 'node:child_process'
import { getAgentLaunchCommand, resolveExecutable } from './agentLaunchCommand'

export type GrokRuntime = { command: string; kind: 'legacy' | 'unified' }

export function isUnifiedGrokCli(command: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
    return new Promise(resolve => {
        execFile(command, ['--version'], {
            env,
            encoding: 'utf8',
            shell: process.platform === 'win32',
            windowsHide: true,
            timeout: 2_000,
            killSignal: 'SIGKILL',
            maxBuffer: 16 * 1024,
        }, (error, stdout) => {
            // The unified build reports its own version before the public legacy version.
            resolve(!error && /^grok\s+2\.\d+\.\d+(?=[\s+-]|$)/i.test(stdout.trimStart()))
        })
    })
}

export async function resolveGrokRuntime(options: {
    resume?: boolean
    requireUnified?: boolean
    env?: NodeJS.ProcessEnv
} = {}): Promise<GrokRuntime | null> {
    const env = options.env ?? process.env
    const path = { pathValue: env.PATH, pathExt: env.PATHEXT }
    const grok = getAgentLaunchCommand('grok', env)
    const legacy = resolveExecutable(grok, path) ? { command: grok, kind: 'legacy' as const } : null

    if (legacy && await isUnifiedGrokCli(grok, env)) return { command: grok, kind: 'unified' }
    if (legacy && options.resume && !options.requireUnified) return legacy

    const aliases = [getAgentLaunchCommand('cursor', env), 'cursor-agent'].filter(command => resolveExecutable(command, path))
    const unified = await Promise.all(aliases.map(command => isUnifiedGrokCli(command, env)))
    const command = aliases.find((_, index) => unified[index])
    if (command) return { command, kind: 'unified' }
    return options.requireUnified ? null : legacy
}
