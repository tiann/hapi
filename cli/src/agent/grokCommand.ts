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
        return { spawn: childProcess.spawn, sync: childProcess.spawnSync }
    }
    // cross-spawn quotes the shim and its argv, but falls back to a bare cmd.exe.
    if (!isFullyQualifiedWindowsPath(process.env.comspec ?? '')) {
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

const unifiedByFile = new Map<string, boolean>()

function installedFile(command: string, env: NodeJS.ProcessEnv): { executable: string; key: string } | null {
    const executable = resolveGrokExecutable(command, env)
    const file = executable ? statSync(executable, { throwIfNoEntry: false }) : undefined
    return executable && file ? { executable, key: `${executable}:${file.ino}:${file.size}:${file.mtimeMs}` } : null
}

/** Runs `command --version`, once per installed file. */
export function classifyGrokCommand(command: string, env: NodeJS.ProcessEnv = process.env): void {
    const file = installedFile(command, env)
    if (file && !unifiedByFile.has(file.key)) unifiedByFile.set(file.key, isUnifiedGrokCli(file.executable, env))
}

/** Whether `command` has been classified as unified Grok Build. Never runs it. */
export function isKnownUnifiedGrokCommand(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
    const file = installedFile(command, env)
    return file !== null && unifiedByFile.get(file.key) === true
}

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
