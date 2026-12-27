import * as childProcess from 'node:child_process'
import { statSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import crossSpawn from 'cross-spawn'
import type { Metadata } from '@/api/types'
import { resolveExecutable } from './agentLaunchCommand'

export type GrokCommandAlias = NonNullable<Metadata['grokCommand']>

function isFullyQualifiedWindowsPath(path: string): boolean {
    // A one-character root still inherits the current drive.
    return win32.isAbsolute(path) && win32.parse(path).root.length > 1
}

export function resolveGrokExecutable(command: string, env: NodeJS.ProcessEnv): string | null {
    const windows = process.platform === 'win32'
    const pathExt = windows ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';')
        .map(extension => extension.trim())
        .filter(extension => /^\.(com|exe|bat|cmd)$/i.test(extension))
        .join(';') : undefined
    const path = windows ? win32 : posix
    const pathValue = (env.PATH ?? '').split(path.delimiter)
        .filter(windows ? isFullyQualifiedWindowsPath : posix.isAbsolute)
        .join(path.delimiter)
    return resolveExecutable(command, { pathValue, pathExt })
}

export function requireGrokExecutable(command: GrokCommandAlias | 'grok' = 'grok'): string {
    const executable = resolveGrokExecutable(command, process.env)
    if (!executable) throw new Error(`Grok command "${command}" is not installed or is not on PATH`)
    return executable
}

export function grokSubprocess(executable: string) {
    if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(executable)) {
        return { spawn: childProcess.spawn }
    }
    // cross-spawn quotes the shim and its argv, but falls back to a bare cmd.exe.
    if (!isFullyQualifiedWindowsPath(process.env.comspec ?? '')) {
        throw new Error('A Grok batch shim requires an absolute ComSpec path')
    }
    return crossSpawn
}

const GROK_ALIASES = ['agent', 'cursor-agent'] as const
const unifiedByFile = new Map<string, boolean>()
const probesByFile = new Map<string, Promise<boolean>>()

/** Changes when the CLI is replaced in place. */
function installedFileKey(executable: string): string | null {
    try {
        const { ino, size, mtimeMs } = statSync(executable)
        return `${executable}:${ino}:${size}:${mtimeMs}`
    } catch {
        return null
    }
}

/** `undefined`: the command did not answer, so the next caller asks again. */
function probeUnifiedGrok(executable: string, env: NodeJS.ProcessEnv): Promise<boolean | undefined> {
    return new Promise((resolve) => {
        try {
            const child = grokSubprocess(executable).spawn(executable, ['--version'], {
                env,
                stdio: ['ignore', 'pipe', 'ignore'],
                windowsHide: true
            })
            const timeout = setTimeout(() => {
                child.kill('SIGKILL')
                resolve(undefined)
            }, 2_000)
            const settle = (unified: boolean | undefined) => {
                clearTimeout(timeout)
                resolve(unified)
            }
            let stdout = ''
            child.stdout?.on('data', (chunk) => { stdout += String(chunk) })
            child.once('error', () => settle(undefined))
            child.once('close', (code) => settle(code === 0 && /^grok\s+2\./i.test(stdout.trimStart())))
        } catch {
            resolve(undefined)
        }
    })
}

/** Runs `--version` at most once per installed file. */
async function isUnifiedGrokCli(executable: string, env: NodeJS.ProcessEnv): Promise<boolean> {
    const key = installedFileKey(executable)
    if (!key) return await probeUnifiedGrok(executable, env) === true
    const known = unifiedByFile.get(key)
    if (known !== undefined) return known
    let probe = probesByFile.get(key)
    if (!probe) {
        probe = probeUnifiedGrok(executable, env).then((unified) => {
            probesByFile.delete(key)
            if (unified !== undefined) unifiedByFile.set(key, unified)
            return unified === true
        })
        probesByFile.set(key, probe)
    }
    return await probe
}

/** Whether `command` was already identified as unified Grok Build. Never runs it. */
export function isKnownUnifiedGrokCommand(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
    const executable = resolveGrokExecutable(command, env)
    const key = executable && installedFileKey(executable)
    return Boolean(key && unifiedByFile.get(key))
}

/**
 * Availability must not execute an agent, so it only reads what this found.
 * An installed `grok` is available by itself and needs no alias.
 */
export async function identifyGrokAliases(env: NodeJS.ProcessEnv = process.env): Promise<void> {
    if (resolveGrokExecutable('grok', env)) return
    await Promise.all(GROK_ALIASES.map(async (alias) => {
        const executable = resolveGrokExecutable(alias, env)
        if (executable) await isUnifiedGrokCli(executable, env)
    }))
}

/** Same rule as `resolveNewGrokCommand`, without running anything. */
export function isGrokAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
    return resolveGrokExecutable('grok', env) !== null
        || GROK_ALIASES.some((alias) => isKnownUnifiedGrokCommand(alias, env))
}

export async function resolveNewGrokCommand(env: NodeJS.ProcessEnv = process.env):
    Promise<{ executable: string; alias?: GrokCommandAlias } | undefined> {
    const grok = resolveGrokExecutable('grok', env)
    if (grok && await isUnifiedGrokCli(grok, env)) return { executable: grok }
    for (const alias of GROK_ALIASES) {
        const executable = resolveGrokExecutable(alias, env)
        if (executable && await isUnifiedGrokCli(executable, env)) return { executable, alias }
    }
    return grok ? { executable: grok } : undefined
}
