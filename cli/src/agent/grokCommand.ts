import * as childProcess from 'node:child_process'
import { resolve, win32 } from 'node:path'
import crossSpawn from 'cross-spawn'
import type { Metadata } from '@/api/types'
import { resolveExecutable } from './agentLaunchCommand'

export type GrokCommandAlias = NonNullable<Metadata['grokCommand']>

function resolveGrokExecutable(command: string, env: NodeJS.ProcessEnv): string | null {
    const windows = process.platform === 'win32'
    const pathExt = windows ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';')
        .map(extension => extension.trim())
        .filter(extension => /^\.(com|exe|bat|cmd)$/i.test(extension))
        .join(';') : undefined
    const pathValue = windows ? (env.PATH ?? '').split(';').filter(win32.isAbsolute).join(';') : env.PATH
    const executable = resolveExecutable(command, { pathValue, pathExt })
    if (!executable) return null
    return windows ? win32.resolve(executable) : resolve(executable)
}

export function requireGrokExecutable(command: GrokCommandAlias | 'grok' = 'grok'): string {
    const executable = resolveGrokExecutable(command, process.env)
    if (!executable) throw new Error(`Grok command "${command}" is not installed or is not on PATH`)
    return executable
}

export function grokSubprocess(executable: string) {
    if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(executable)) {
        return { spawn: childProcess.spawn, sync: childProcess.spawnSync }
    }
    // cross-spawn quotes the shim and its argv, but falls back to a bare cmd.exe.
    if (!win32.isAbsolute(process.env.comspec ?? '')) {
        throw new Error('A Grok batch shim requires an absolute ComSpec path')
    }
    return crossSpawn
}

function isUnifiedGrokCli(executable: string, env: NodeJS.ProcessEnv): boolean {
    try {
        const result = grokSubprocess(executable).sync(executable, ['--version'], {
            env,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            windowsHide: true,
            timeout: 2_000,
            killSignal: 'SIGKILL'
        })
        return !result.error && result.status === 0 && /^grok\s+2\./i.test(result.stdout.trimStart())
    } catch {
        return false
    }
}

/**
 * Unified Grok Build upgraded in place over Cursor may only be reachable as
 * `agent` or `cursor-agent`. For new chats only: existing chats stay on the
 * command they were created with. Only the alias is persisted.
 */
export function resolveNewGrokCommand(env: NodeJS.ProcessEnv = process.env):
    { executable: string; alias?: GrokCommandAlias } | undefined {
    const grok = resolveGrokExecutable('grok', env)
    if (grok && isUnifiedGrokCli(grok, env)) return { executable: grok }
    for (const alias of ['agent', 'cursor-agent'] as const) {
        const executable = resolveGrokExecutable(alias, env)
        if (executable && isUnifiedGrokCli(executable, env)) return { executable, alias }
    }
    return grok ? { executable: grok } : undefined
}
