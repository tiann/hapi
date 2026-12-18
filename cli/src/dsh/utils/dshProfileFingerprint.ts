import { createHash } from 'node:crypto'
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { resolveExecutable } from '@/agent/agentLaunchCommand'
import { resolveDshAcpCommand } from './dshBackend'

/**
 * Files inside the DSH profile directory whose CONTENT decides what a dsh
 * process loads when it starts: the plugin manifest (package.json), the
 * cordis patch overlay (plugin rows, model tables, gateway routes, skill
 * rows) and the pnpm lockfile. The home-level overlay under $DSH_HOME is
 * composed after them and counts as well.
 *
 * `dsh --profile acp` runs with live reload disabled — the ACP bundle turns
 * HMR off, and dsh's own docs say "Disabling or omitting HMR applies changes
 * on restart" — so a running session notices a change to these files only
 * when its process starts again. The launcher takes this fingerprint right
 * before it starts a child and compares it right before it dispatches a
 * message; a difference means the child must be replaced first.
 *
 * Only content counts: a file that is merely touched or rewritten
 * byte-for-byte (a sync tool, a checkout) compares equal, and files that are
 * absent from start to finish compare equal too. The bytes are hashed on
 * every read — the fingerprint is taken before each child starts and again
 * before each message, not polled — and no size/mtime shortcut stands in
 * front of it: that would miss a same-size edit made within the
 * filesystem's timestamp resolution.
 */
export const DSH_PROFILE_TRACKED_FILES = [
    // cordis.yml is a generated empty root rewritten on every official boot.
    'package.json', 'cordis.patch.yml', 'pnpm-lock.yaml', '.hapi-reload',
    // dsh reads this before any plugin loads to skip or enable bundles.
    'compatibility.json',
    // The desired graph and the installed graph may change at different times.
    join('node_modules', '.pnpm', 'lock.yaml'),
] as const

function resolveUserHome(env: NodeJS.ProcessEnv): string {
    return (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir()
}

function resolveDshHomePath(env: NodeJS.ProcessEnv, home: string, cwd: string): string {
    const configured = env.DSH_HOME
    if (configured === undefined || !configured.trim()) return resolve(cwd, home, '.dsh')
    if (configured === '~') return resolve(cwd, home)
    if (configured.startsWith('~/') || configured.startsWith('~\\')) return resolve(cwd, join(home, configured.slice(2)))
    // The running DSH resolves $DSH_HOME verbatim, keeping any surrounding
    // spaces; trimming here would fingerprint a different directory.
    return resolve(cwd, configured)
}

function argumentPaths(args: readonly string[], name: string): string[] {
    const paths: string[] = []
    for (let i = 0; i < args.length && args[i] !== '--'; i++) {
        const arg = args[i]!
        if (arg === name && args[i + 1]) paths.push(args[++i]!)
        else if (arg.startsWith(`${name}=`)) paths.push(arg.slice(name.length + 1))
    }
    return paths.filter(Boolean)
}

/**
 * The home-level user patch layer dsh composes after the profile's own
 * (`$DSH_HOME/cordis.patch.yml`, machine-local preferences). $DSH_HOME
 * defaults to `~/.dsh`.
 */
export function resolveDshHomePatchPath(
    env: NodeJS.ProcessEnv = process.env,
    home: string = resolveUserHome(env),
    cwd: string = process.cwd()
): string {
    return join(resolveDshHomePath(env, home, cwd), 'cordis.patch.yml')
}

/**
 * Resolve the DSH profile directory the ACP child boots from. Defaults to
 * `~/.dsh/profiles/acp` (the profile the official CLI boots via
 * `--profile acp`); `HAPI_DSH_PROFILE_DIR` overrides it for custom
 * HAPI_DSH_ACP_COMMAND wrappers with their own layout.
 */
export function resolveDshProfileDir(
    env: NodeJS.ProcessEnv = process.env,
    home: string = resolveUserHome(env),
    cwd: string = process.cwd()
): string {
    const override = env.HAPI_DSH_PROFILE_DIR?.trim()
    if (override) return override
    const { args } = resolveDshAcpCommand(env)
    const profile = argumentPaths(args, '--profile')[0] ?? (args[0] && !args[0].startsWith('-') ? args[0] : 'acp')
    return join(resolveDshHomePath(env, home, cwd), 'profiles', profile)
}

/** sha256 of the file's bytes; null when it is missing or cannot be read. */
export async function fileFingerprint(path: string): Promise<string | null> {
    try {
        return createHash('sha256').update(await readFile(path)).digest('hex')
    } catch {
        return null
    }
}

/** One fingerprint for the whole tracked set. A file that is missing or
 * unreadable is part of the value (`<missing>`), so present → absent is a
 * change and a file missing from start to finish is not. */
export async function readDshProfileFingerprint(
    profileDir: string,
    homePatchPath: string,
    read: (path: string) => Promise<string | null> = fileFingerprint
): Promise<string> {
    const parts: string[] = []
    for (const file of DSH_PROFILE_TRACKED_FILES) {
        parts.push(`${file}=${(await read(join(profileDir, file))) ?? '<missing>'}`)
    }
    parts.push(`home/${(await read(homePatchPath)) ?? '<missing>'}`)
    return createHash('sha256').update(parts.join('\n')).digest('hex')
}

/** Detect launcher replacement/retargeting plus in-place upgrades of the npm CLI
 * (where bin.js is usually byte-for-byte identical across versions). */
async function runtimeFingerprint(command: string, env: NodeJS.ProcessEnv, cwd: string): Promise<unknown> {
    const pathValue = (env.PATH ?? process.env.PATH ?? '').split(delimiter)
        .filter(Boolean).map(path => resolve(cwd, path)).join(delimiter)
    // A relative command is resolved by the spawn itself against its cwd.
    const resolved = command.includes('/') || command.includes('\\') ? resolve(cwd, command) : command
    const executable = resolveExecutable(resolved, { pathValue, pathExt: env.PATHEXT })
    if (!executable) return [command, 'missing']
    let target: string
    let identity: unknown
    try {
        target = await realpath(executable)
        const s = await stat(target)
        identity = [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]
    } catch {
        return [executable, 'missing']
    }
    // Standard npm global symlink, npm/Windows shim, pnpm .bin and Homebrew.
    const bin = dirname(executable)
    const candidates = [join(bin, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
        join(bin, '..', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')]
    if (basename(bin) === '.bin') candidates.push(join(bin, '..', '@deepseek-ai', 'dsh', 'package.json'))
    for (let dir = dirname(target), depth = 0; depth < 4; depth++) {
        candidates.unshift(join(dir, 'package.json'))
        if (dir === dirname(dir)) break
        dir = dirname(dir)
    }
    for (const path of candidates) {
        try {
            const manifest = await readFile(path, 'utf8')
            if (JSON.parse(manifest)?.name === '@deepseek-ai/dsh') {
                return [executable, target, identity, path, createHash('sha256').update(manifest).digest('hex')]
            }
        } catch { /* Not the DSH CLI package. */ }
    }
    return [executable, target, identity]
}

function profileIsLocked(dir: string): Promise<boolean> {
    // DSH plugin management and compatibility exemptions use separate writer
    // locks next to their respective files in the active profile directory.
    return Promise.all([
        fileIsBusy(join(dir, 'package.json.lock')),
        fileIsBusy(join(dir, 'compatibility.json.lock')),
    ]).then(locks => locks.some(Boolean))
}

/** null means a profile writer still owns a lock; do not replace a live child
 * from a half-installed graph. cwd matches the child's spawn cwd (inherited
 * from process.cwd() when the launcher does not set it). */
export async function readDshLaunchFingerprint(
    env: NodeJS.ProcessEnv,
    options: { profileDir?: string; homePatchPath?: string; cwd?: string } = {}
): Promise<string | null> {
    const cwd = resolve(options.cwd ?? process.cwd())
    const { command, args } = resolveDshAcpCommand(env)
    const userHome = resolveUserHome(env)
    const dir = resolve(cwd, options.profileDir ?? resolveDshProfileDir(env, userHome, cwd))
    const home = resolveDshHomePath(env, userHome, cwd)
    if (await profileIsLocked(dir)) return null
    // DSH loads the project .env from the process cwd, then the harness-home
    // .env. The content is hashed, never logged. If cwd and home coincide the
    // CLI only reads it once.
    const envPaths = new Set([
        join(cwd, '.env'),
        join(home, '.env'),
    ])
    const patchPaths = [...argumentPaths(args, '--patch'), ...argumentPaths(args, '--config')].map(path => resolve(cwd, path))
    const parts = await Promise.all([
        readDshProfileFingerprint(dir, resolve(cwd, options.homePatchPath ?? join(home, 'cordis.patch.yml'))),
        runtimeFingerprint(command, env, cwd),
        Promise.all(patchPaths.map(async path => [path, await fileFingerprint(path)])),
        Promise.all([...envPaths].map(async path => [path, await fileFingerprint(path)])),
    ])
    if (await profileIsLocked(dir)) return null
    return createHash('sha256').update(JSON.stringify([dir, command, args, parts])).digest('hex')
}

async function fileIsBusy(path: string): Promise<boolean> {
    try {
        await lstat(path)
        return true
    } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ENOENT'
    }
}
