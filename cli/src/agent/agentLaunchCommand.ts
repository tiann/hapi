import { accessSync, existsSync, statSync } from 'node:fs'
import { constants } from 'node:fs'
import { delimiter, posix, win32 } from 'node:path'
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

/** Command source shared by availability preflight and agent launchers. */
export function getAgentLaunchCommand(
    flavor: AgentFlavor,
    env: LaunchEnvironment = process.env,
): string {
    if (flavor === 'claude') return env.HAPI_CLAUDE_PATH?.trim() || DEFAULT_COMMANDS.claude
    if (flavor === 'copilot') return env.COPILOT_CLI_PATH?.trim() || DEFAULT_COMMANDS.copilot
    if (flavor === 'dsh') return env.HAPI_DSH_ACP_COMMAND?.trim() || DEFAULT_COMMANDS.dsh
    return DEFAULT_COMMANDS[flavor]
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
    const commandPath = pathApi.isAbsolute(command)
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
    const pathCandidates = pathValue
        .split(pathDelimiter)
        .filter(Boolean)
        .flatMap((directory) => extensions.map((extension) => pathApi.join(directory, command + extension)))
    // Cursor starts through cmd.exe on Windows, which searches `.` before PATH
    // unless NoDefaultCurrentDirectoryInExePath is set.
    if (isWindows && env.NoDefaultCurrentDirectoryInExePath === undefined) {
        return [
            ...extensions.map((extension) => pathApi.join(cwd, command + extension)),
            ...pathCandidates,
        ]
    }
    return pathCandidates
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
    const absoluteCandidate = (path: string): string => (
        pathApi.isAbsolute(path) ? path : pathApi.resolve(cwd, path)
    )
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
