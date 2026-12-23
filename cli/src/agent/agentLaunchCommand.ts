import { accessSync, existsSync, statSync } from 'node:fs'
import { constants } from 'node:fs'
import { delimiter, extname, isAbsolute, posix, win32 } from 'node:path'
import type { AgentFlavor } from '@hapi/protocol'

type LaunchEnvironment = Record<string, string | undefined>

const DEFAULT_COMMANDS: Record<AgentFlavor, string> = {
    agy: 'agy',
    claude: 'claude',
    codex: 'codex',
    copilot: 'copilot',
    cursor: 'agent',
    dsh: 'dsh',
    gemini: 'gemini',
    grok: 'grok',
    kimi: 'kimi',
    opencode: 'opencode',
    pi: 'pi',
}

export function isAbsoluteLaunchPath(
    value: string,
    platform: NodeJS.Platform = process.platform
): boolean {
    if (platform === 'win32') {
        // Drive-qualified or UNC only. Current-drive `\foo` / `/foo` would
        // change meaning if the child changes directories. Windows accepts
        // UNC roots with either slash style.
        return /^[a-zA-Z]:[\\/]/.test(value)
            || value.startsWith('\\\\')
            || value.startsWith('//')
    }
    return isAbsolute(value)
}

/** Operator-selected Cursor executable. Relative values fail closed. */
export function getCursorPathOverride(
    env: LaunchEnvironment = process.env,
): { kind: 'unset' } | { kind: 'absolute'; path: string } | { kind: 'relative'; path: string } {
    const selected = env.HAPI_CURSOR_PATH?.trim()
    if (!selected) return { kind: 'unset' }
    if (!isAbsoluteLaunchPath(selected)) return { kind: 'relative', path: selected }
    return { kind: 'absolute', path: selected }
}

/** Command source shared by availability preflight and agent launchers. */
export function getAgentLaunchCommand(
    flavor: AgentFlavor,
    env: LaunchEnvironment = process.env,
): string {
    if (flavor === 'claude') return env.HAPI_CLAUDE_PATH?.trim() || DEFAULT_COMMANDS.claude
    if (flavor === 'copilot') return env.COPILOT_CLI_PATH?.trim() || DEFAULT_COMMANDS.copilot
    if (flavor === 'dsh') return env.HAPI_DSH_ACP_COMMAND?.trim() || DEFAULT_COMMANDS.dsh
    if (flavor === 'cursor') {
        const override = getCursorPathOverride(env)
        if (override.kind === 'absolute') return override.path
        // Relative values must not fall through to PATH/`agent`; callers that
        // resolve Cursor go through resolveCursorLaunchCommand, which returns null.
        if (override.kind === 'relative') return override.path
        return DEFAULT_COMMANDS.cursor
    }
    return DEFAULT_COMMANDS[flavor]
}

/** Runner children inherit this so relative PATH lookup stays on the runner cwd. */
export const HAPI_CURSOR_RESOLVE_CWD_ENV = 'HAPI_CURSOR_RESOLVE_CWD'

/**
 * Directory used to resolve Cursor and relative PATH entries.
 * Matches availability (`process.cwd()`), unless the runner pinned its own cwd
 * before the session child switched into the workspace.
 */
export function getCursorResolveCwd(
    env: LaunchEnvironment = process.env,
): string {
    const fromEnv = env[HAPI_CURSOR_RESOLVE_CWD_ENV]?.trim()
    if (fromEnv && isAbsoluteLaunchPath(fromEnv)) {
        return fromEnv
    }
    return process.cwd()
}

/** Pin lookup to this process cwd so an inherited session value cannot diverge. */
export function pinCursorResolveCwdToProcess(): string {
    const cwd = process.cwd()
    process.env[HAPI_CURSOR_RESOLVE_CWD_ENV] = cwd
    return cwd
}

/**
 * PATH-resolved absolute Cursor binary, or null when it cannot be verified.
 *
 * ACCEPTED RESIDUAL (declined on #1753): relative PATH entries resolve against
 * the trusted runner cwd, not the session workspace. Restoring workspace-relative
 * lookup would relaunch the workspace hijack and desync preflight from launch.
 */
export function resolveCursorLaunchCommand(
    env: LaunchEnvironment = process.env,
): string | null {
    const override = getCursorPathOverride(env)
    if (override.kind === 'relative') {
        return null
    }
    return resolveExecutable(getAgentLaunchCommand('cursor', env), {
        cwd: getCursorResolveCwd(env),
        pathValue: override.kind === 'absolute' ? '' : env.PATH,
        pathExt: env.PATHEXT,
        env,
    })
}

export function executableCandidates(
    command: string,
    options: {
        platform?: NodeJS.Platform
        pathValue?: string
        pathExt?: string
        cwd?: string
        env?: Record<string, string | undefined>
    } = {},
): string[] {
    const platform = options.platform ?? process.platform
    const isWindows = platform === 'win32'
    const pathApi = isWindows ? win32 : posix
    const cwd = options.cwd ?? process.cwd()
    const env = options.env ?? process.env
    const hasPathSeparator = command.includes('/') || command.includes('\\')
    // win32.isAbsolute('\\Tools') is true, but that path still depends on the
    // current drive. Qualify those against the trusted resolve cwd.
    const commandIsAbsolute = isWindows
        ? isAbsoluteLaunchPath(command, 'win32')
        : pathApi.isAbsolute(command)
    const commandPath = commandIsAbsolute
        ? command
        : hasPathSeparator
            ? pathApi.resolve(cwd, command)
            : null

    const extensions = isWindows && pathApi.extname(command) === ''
        ? (options.pathExt ?? env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
            .split(';')
            .map((entry) => entry.trim())
            .filter(Boolean)
        : ['']

    if (commandPath) {
        return extensions.map((extension) => commandPath + extension)
    }

    const pathValue = options.pathValue ?? env.PATH ?? process.env.PATH ?? ''
    const pathDelimiter = isWindows ? ';' : delimiter
    return pathValue
        .split(pathDelimiter)
        .filter(Boolean)
        .flatMap((directory) => {
            const qualified = isWindows && !isAbsoluteLaunchPath(directory, 'win32')
                ? pathApi.resolve(cwd, directory)
                : directory
            return extensions.map((extension) => pathApi.join(qualified, command + extension))
        })
}

export function resolveExecutable(
    command: string,
    options: Parameters<typeof executableCandidates>[1] & {
        isExecutable?: (path: string) => boolean
    } = {},
): string | null {
    const platform = options.platform ?? process.platform
    const pathApi = platform === 'win32' ? win32 : posix
    const cwd = options.cwd ?? process.cwd()
    const absoluteCandidate = (path: string): string => {
        const alreadyAbsolute = platform === 'win32'
            ? isAbsoluteLaunchPath(path, 'win32')
            : pathApi.isAbsolute(path)
        return alreadyAbsolute ? path : pathApi.resolve(cwd, path)
    }
    const isExecutable = options.isExecutable ?? ((path: string) => {
        try {
            const candidate = absoluteCandidate(path)
            if (!existsSync(candidate) || !statSync(candidate).isFile()) return false
            if (platform !== 'win32') accessSync(candidate, constants.X_OK)
            return true
        } catch {
            return false
        }
    })

    const resolved = executableCandidates(command, options).find(isExecutable)
    return resolved ? absoluteCandidate(resolved) : null
}

/** A Windows drive-relative entry (`C:bin`, not `C:\bin`) resolves against that drive's own current directory, not `trustedCwd` — treat it as unsafe rather than let it pass through unresolved. */
function isWin32DriveRelative(entry: string): boolean {
    return /^[A-Za-z]:(?![\\/])/.test(entry)
}

/**
 * Rewrite relative and empty PATH entries against the trusted resolve
 * directory so a launcher's helper lookup cannot reach the session workspace.
 */
export function absolutizePathEntries(
    pathValue: string,
    trustedCwd: string,
    platform: NodeJS.Platform = process.platform,
): string {
    const isWin32 = platform === 'win32'
    const pathApi = isWin32 ? win32 : posix
    const pathDelimiter = isWin32 ? ';' : ':'
    return pathValue
        .split(pathDelimiter)
        .map((rawEntry) => {
            if (!rawEntry) return trustedCwd
            const quoted = isWin32 && rawEntry.length >= 2 && rawEntry.startsWith('"') && rawEntry.endsWith('"')
            const entry = quoted ? rawEntry.slice(1, -1) : rawEntry
            const needsRewrite = !entry
                || (isWin32 && isWin32DriveRelative(entry))
                || !(isWin32 ? isAbsoluteLaunchPath(entry, 'win32') : pathApi.isAbsolute(entry))
            if (!needsRewrite) {
                return rawEntry
            }
            const target = isWin32 && isWin32DriveRelative(entry) ? entry.slice(2) : entry
            const resolved = pathApi.resolve(trustedCwd, target)
            // POSIX PATH lookup treats quotes as part of the directory name.
            return isWin32 && (quoted || resolved.includes(' ')) ? `"${resolved}"` : resolved
        })
        .join(pathDelimiter)
}

/** Drop undefined entries so a process env is safe to spread into a narrower (string-only) env type. */
export function filterEnv(env: NodeJS.ProcessEnv): Record<string, string> {
    const result: Record<string, string> = {}
    for (const [key, value] of Object.entries(env)) {
        if (value !== undefined) {
            result[key] = value
        }
    }
    return result
}

/** Case-insensitive PATH key lookup — Windows commonly stores the variable as `Path`, not `PATH`, and a plain object copy of `process.env` loses Node's case-insensitive accessor. */
export function pathEnvKey(env: Record<string, string>): string {
    return Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
}

/** Rewrite a spawn env's PATH (whichever casing it was stored under) against the trusted resolve directory. No-op when the env carries no PATH. */
export function absolutizeEnvPath(
    env: Record<string, string>,
    trustedCwd: string,
    platform: NodeJS.Platform = process.platform,
): Record<string, string> {
    const key = pathEnvKey(env)
    if (typeof env[key] !== 'string') {
        return env
    }
    return { ...env, [key]: absolutizePathEntries(env[key], trustedCwd, platform) }
}

/**
 * Disable Windows' implicit cwd executable search for a batch launcher so
 * cwd staying at the session workspace cannot be used to shadow an unqualified
 * helper the launcher invokes. Named for the one question it answers (is the
 * launcher's own cwd search closed) — separate from where the process starts
 * ({@link absolutizePathEntries}) or where the binary itself is found
 * ({@link getCursorResolveCwd}). Shared by every Cursor spawn site (ACP and
 * native local launch); a future site must call this rather than re-deriving
 * the same `.cmd`/`.bat` check.
 */
export function cursorSpawnEnv(
    command: string,
    env: Record<string, string>,
    platform: NodeJS.Platform = process.platform,
): Record<string, string> {
    const ext = extname(command).toLowerCase()
    if (platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
        return {
            ...env,
            NoDefaultCurrentDirectoryInExePath: '1',
        }
    }
    return env
}
