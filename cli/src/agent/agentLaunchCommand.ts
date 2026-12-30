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
    const raw = env.HAPI_CURSOR_PATH
    // Trim only to test for "effectively unset" -- a POSIX executable path
    // is allowed to legitimately end in a space (same discipline as
    // getCursorResolveCwd above). Returning the trimmed value instead of
    // `raw` either rejects the selected file (the trimmed path does not
    // exist) or resolves a DIFFERENT file at the trimmed path.
    if (!raw || !raw.trim()) return { kind: 'unset' }
    if (!isAbsoluteLaunchPath(raw)) return { kind: 'relative', path: raw }
    return { kind: 'absolute', path: raw }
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
    // Not `.trim()` -- pinCursorResolveCwdToProcess records process.cwd()
    // verbatim, and a POSIX directory name is allowed to legitimately end in
    // a space. Trimming here would resolve relative PATH entries against a
    // DIFFERENT base than the one the runner actually pinned.
    const fromEnv = env[HAPI_CURSOR_RESOLVE_CWD_ENV]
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
 *
 * KNOWN GAP (tiann/hapi#3134, declined on #1753): an absolute HAPI_CURSOR_PATH
 * pointing directly at the Windows `cursor-agent.ps1` launcher passes this
 * resolution (the file exists and is accessible) and reports Cursor as
 * available, but cross-spawn does not invoke PowerShell for a bare `.ps1`
 * path the way Windows' own shell association does -- every consumer of this
 * resolved command (discovery, launch, resume) then fails to actually spawn
 * it. Distinct from tiann/hapi#3074, which is about trusting this launcher's
 * identity FINGERPRINT, not whether it can be spawned at all.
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

/** A Windows drive-relative entry (`C:bin`, not `C:\bin`) resolves against that drive's own current directory, not `baseCwd` — treat it as unsafe rather than let it pass through unresolved. */
function isWin32DriveRelative(entry: string): boolean {
    return /^[A-Za-z]:(?![\\/])/.test(entry)
}

function win32DriveLetter(path: string): string | null {
    const match = /^([A-Za-z]):/.exec(path)
    return match ? match[1].toUpperCase() : null
}

/**
 * Windows PATH entries may be individually quoted to protect a directory
 * with spaces (`"C:\Program Files\Cursor"`). Shared by {@link executableCandidates}
 * and {@link absolutizePathEntries} so a qualified entry agrees between
 * Cursor's own binary lookup and its spawned children's helper lookup — a
 * quote left in place before qualifying produces a path with literal quote
 * characters embedded in it, which cannot exist on disk.
 */
function unquoteWin32PathEntry(entry: string): string {
    return entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"')
        ? entry.slice(1, -1)
        : entry
}

/**
 * Qualify one win32 PATH/command directory against `baseCwd` — the single
 * rule shared by {@link executableCandidates} (where Cursor's own binary is
 * found) and {@link absolutizePathEntries} (where its spawned children's
 * helpers resolve). `win32.resolve()` silently falls through to the ambient
 * process cwd, not `baseCwd`, when a drive-relative entry (`D:bin`) names a
 * different drive than `baseCwd` — the same unqualified-lookup hazard this
 * file exists to close, just reached through a mismatched drive letter. If
 * the binary and its helpers each qualified that entry their own way, a
 * managed shim could resolve to one copy while its helper lookup finds
 * another.
 *
 * A drive-relative entry naming `baseCwd`'s OWN drive resolves against
 * `baseCwd` — that drive's current directory is exactly what `baseCwd` is.
 * A drive-relative entry naming a DIFFERENT drive is unresolvable: we have
 * no verified current directory for it. Earlier, this dropped the drive
 * letter and resolved against `baseCwd` regardless — a readable but
 * fabricated path nobody configured, which can still exist on disk and take
 * precedence over a later, genuinely-configured PATH entry. Returning `null`
 * so the caller drops the entry instead of guessing is the safer failure
 * mode for a security-relevant PATH qualification.
 */
function qualifyWin32PathDirectory(entry: string, baseCwd: string): string | null {
    if (isAbsoluteLaunchPath(entry, 'win32')) {
        return entry
    }
    if (isWin32DriveRelative(entry)) {
        const entryDrive = win32DriveLetter(entry)
        const baseDrive = win32DriveLetter(baseCwd)
        if (!entryDrive || !baseDrive || entryDrive !== baseDrive) {
            return null
        }
        return win32.resolve(baseCwd, entry.slice(2))
    }
    return win32.resolve(baseCwd, entry)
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
    if (isWindows && hasPathSeparator && !commandIsAbsolute && qualifyWin32PathDirectory(command, cwd) === null) {
        // A drive-relative command (`D:bin\agent.exe`) naming a drive we
        // cannot establish a current directory for -- there is no "search
        // PATH instead" fallback that makes sense here, the caller named a
        // specific, unresolvable location.
        return []
    }
    const commandPath = commandIsAbsolute
        ? command
        : hasPathSeparator
            ? (isWindows ? qualifyWin32PathDirectory(command, cwd) : pathApi.resolve(cwd, command))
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
            const qualified = isWindows ? qualifyWin32PathDirectory(unquoteWin32PathEntry(directory), cwd) : directory
            if (qualified === null) {
                return []
            }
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

/**
 * Rewrite relative and empty PATH entries against the trusted resolve
 * directory so a launcher's helper lookup cannot reach the session workspace.
 * The win32 branch shares {@link qualifyWin32PathDirectory} and
 * {@link unquoteWin32PathEntry} with {@link executableCandidates} so Cursor's
 * own binary and its helpers agree on where a drive-relative or quoted entry
 * resolves.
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
        .flatMap((rawEntry) => {
            if (!rawEntry) return [trustedCwd]
            const entry = isWin32 ? unquoteWin32PathEntry(rawEntry) : rawEntry
            const quoted = entry !== rawEntry
            if (!entry) return [trustedCwd]
            const resolved = isWin32
                ? qualifyWin32PathDirectory(entry, trustedCwd)
                : (pathApi.isAbsolute(entry) ? entry : pathApi.resolve(trustedCwd, entry))
            if (resolved === null) {
                // Drive-relative entry naming a drive we cannot establish a
                // current directory for -- drop it rather than rebase it
                // against trustedCwd, which would fabricate a directory
                // nobody configured.
                return []
            }
            if (resolved === entry) {
                return [rawEntry]
            }
            // POSIX PATH lookup treats quotes as part of the directory name.
            return [isWin32 && (quoted || resolved.includes(' ')) ? `"${resolved}"` : resolved]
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

/**
 * PATH key lookup. Windows env vars are genuinely case-insensitive (the OS
 * commonly stores the variable as `Path`, not `PATH`, and a plain object
 * copy of `process.env` loses Node's own case-insensitive accessor there),
 * so a case-insensitive match is correct on that platform. POSIX env vars
 * are case-SENSITIVE -- `Path` and `PATH` are two different variables, not
 * a casing difference of the same one -- so matching case-insensitively
 * there can rewrite a decoy `Path` a caller's own env happens to carry
 * first, leaving the real `PATH` (what POSIX executables, the shell, and
 * cross-spawn actually read) untouched.
 */
export function pathEnvKey(env: Record<string, string>, platform: NodeJS.Platform = process.platform): string {
    if (platform !== 'win32' && typeof env.PATH === 'string') {
        return 'PATH'
    }
    return Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
}

/** Rewrite a spawn env's PATH (whichever casing it was stored under) against the trusted resolve directory. No-op when the env carries no PATH. */
export function absolutizeEnvPath(
    env: Record<string, string>,
    trustedCwd: string,
    platform: NodeJS.Platform = process.platform,
): Record<string, string> {
    const key = pathEnvKey(env, platform)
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
