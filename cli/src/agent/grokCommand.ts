import { statSync } from 'node:fs'
import { delimiter, isAbsolute } from 'node:path'
import spawn from 'cross-spawn'
import type { Metadata } from '@/api/types'
import { killProcessByChildProcess } from '@/utils/process'
import { resolveExecutable } from './agentLaunchCommand'

export type GrokCommandAlias = NonNullable<Metadata['grokCommand']>

const ALIASES = ['agent', 'cursor-agent'] as const
const PROBE_TIMEOUT_MS = 2_000

// ponytail: keyed on the file PATH resolves to, so an unchanged wrapper script
// that now execs a different binary keeps its old answer until restart.
const classified = new Map<string, { stamp: string; unified: boolean }>()

/** Absolute PATH entries only: a relative one would resolve inside the workspace. */
export function resolveGrokExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
    const pathValue = (env.PATH ?? '').split(delimiter).filter(entry => isAbsolute(entry)).join(delimiter)
    return resolveExecutable(command, { pathValue, pathExt: env.PATHEXT })
}

/** What to spawn for a session's saved command; no saved command means plain `grok`. */
export function resolveGrokLaunchCommand(saved = 'grok', env: NodeJS.ProcessEnv = process.env): string {
    return resolveGrokExecutable(saved, env) ?? saved
}

/** A resolved executable is spawned directly, so its arguments never pass through a shell. */
export function needsWindowsShell(command: string): boolean {
    return process.platform === 'win32' && !isAbsolute(command)
}

function fileStamp(path: string): string {
    try {
        const stats = statSync(path)
        return `${stats.mtimeMs}:${stats.size}`
    } catch {
        return ''
    }
}

function probeVersion(path: string, env: NodeJS.ProcessEnv): Promise<string | null> {
    return new Promise(resolve => {
        const child = spawn(path, ['--version'], { env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
        let output = ''
        const timeout = setTimeout(() => {
            void killProcessByChildProcess(child, true)
            resolve(null)
        }, PROBE_TIMEOUT_MS)
        child.stdout?.on('data', chunk => { output += chunk.toString() })
        child.on('error', () => {
            clearTimeout(timeout)
            resolve(null)
        })
        child.on('close', code => {
            clearTimeout(timeout)
            resolve(code === 0 ? output : null)
        })
    })
}

/** Static read of the last classification. `undefined`: not classified yet, or the file changed since. */
function cachedUnified(command: string, env: NodeJS.ProcessEnv): boolean | undefined {
    const path = resolveGrokExecutable(command, env)
    if (!path) return false
    const cached = classified.get(path)
    return cached?.stamp === fileStamp(path) ? cached.unified : undefined
}

/** Runs the executable when it is new or changed, so never call this from an availability check. */
async function classify(command: string, env: NodeJS.ProcessEnv): Promise<void> {
    const path = resolveGrokExecutable(command, env)
    if (!path || cachedUnified(command, env) !== undefined) return
    const stamp = fileStamp(path)
    const version = await probeVersion(path, env).catch(() => null) // spawn can throw synchronously
    // A failed probe stays unclassified and is retried on the next call.
    if (version !== null) classified.set(path, { stamp, unified: /^grok\s+2\./i.test(version.trimStart()) })
}

export async function refreshGrokCommandCache(env: NodeJS.ProcessEnv = process.env): Promise<void> {
    await Promise.all(['grok', ...ALIASES].map(command => classify(command, env)))
}

/** Static: true when `command` has already been classified as unified Grok Build. */
export function isKnownUnifiedGrokCli(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
    return cachedUnified(command, env) === true
}

/** Static: true when an alias has already been classified as unified Grok Build. */
export function hasKnownGrokAlias(env: NodeJS.ProcessEnv = process.env): boolean {
    return ALIASES.some(command => isKnownUnifiedGrokCli(command, env))
}

/**
 * Unified Grok Build upgraded in place over Cursor may only be reachable as
 * `agent` or `cursor-agent`. For new chats only: existing chats stay on the
 * command they were created with. `undefined` means plain `grok`.
 */
export async function resolveNewGrokAlias(env: NodeJS.ProcessEnv = process.env): Promise<GrokCommandAlias | undefined> {
    await refreshGrokCommandCache(env)
    if (cachedUnified('grok', env)) return undefined
    return ALIASES.find(command => cachedUnified(command, env) === true)
}
