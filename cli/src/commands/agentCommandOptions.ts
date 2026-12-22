import type { PermissionMode } from '@hapi/protocol/types'
import type { LaunchPermissionTraits } from '@hapi/protocol/modes'

export type RemoteAgentCommandOptions<
    TPermissionMode extends PermissionMode = PermissionMode,
    TStartingMode extends 'local' | 'remote' | 'pty' = 'local' | 'remote',
> = {
    startedBy?: 'runner' | 'terminal'
    startingMode?: TStartingMode
    permissionMode?: TPermissionMode
    model?: string
    effort?: string
    modelReasoningEffort?: string
    resumeSessionId?: string
    /** Intentional reopen/resume of an existing hub row (`--existing-session-id`). */
    existingSessionId?: string
    /**
     * Fresh machine-spawn prealloc stub (`--hapi-session-id`). Distinct from
     * existingSessionId — must route to bootstrapSession({ reservedSessionId }),
     * never bootstrapExistingSession (#1911 M3).
     */
    reservedSessionId?: string
}

export type PermissionModeFlag<TMode extends PermissionMode> = {
    flag: string
    mode: TMode
}

export type RemoteAgentCommandOptionsConfig<
    TStartingMode extends 'local' | 'remote' | 'pty',
> = {
    startingModes?: readonly TStartingMode[]
}

const DEFAULT_STARTING_MODE_ERROR = 'Invalid --hapi-starting-mode (expected local, remote, or pty)'

/** Resolve a flavor-owned permission-mode flag, including the declaration's --yolo target. */
export function permissionModeForFlag<TMode extends PermissionMode>(
    arg: string,
    declaration: LaunchPermissionTraits<TMode>,
    flags: readonly PermissionModeFlag<TMode>[] = []
): TMode | undefined {
    if (arg === '--yolo') return declaration.launchYoloPermissionMode ?? undefined
    return flags.find((flag) => flag.flag === arg)?.mode
}

/** Shared permission-mode arm used by the command parsers. */
export function parseFlavorPermissionMode<TMode extends PermissionMode>(
    args: readonly string[],
    index: number,
    declaration: LaunchPermissionTraits<TMode>,
    flag = '--permission-mode'
): { mode: TMode; nextIndex: number } {
    const mode = args[index + 1]
    if (!mode || !declaration.allowsLaunchPermissionMode(mode)) {
        throw new Error(`Invalid ${flag} value: ${mode ?? '(missing)'}`)
    }
    return { mode, nextIndex: index + 1 }
}

export function parseRemoteAgentCommandOptions<
    TMode extends PermissionMode,
    TStartingMode extends 'local' | 'remote' | 'pty' = 'local' | 'remote',
>(
    args: string[],
    declaration: LaunchPermissionTraits<TMode>,
    config: RemoteAgentCommandOptionsConfig<TStartingMode> = {}
): RemoteAgentCommandOptions<TMode, TStartingMode> {
    const options: RemoteAgentCommandOptions<TMode, TStartingMode> = {}
    const startingModes: readonly string[] = config.startingModes ?? ['local', 'remote']
    let hasExplicitPermissionMode = false

    for (let i = 0; i < args.length; i++) {
        const arg = args[i]
        const flagMode = hasExplicitPermissionMode ? undefined : permissionModeForFlag(arg, declaration)
        if (arg === '--started-by') {
            options.startedBy = args[++i] as 'runner' | 'terminal'
        } else if (arg === '--hapi-starting-mode') {
            const value = args[++i]
            if (startingModes.includes(value)) {
                options.startingMode = value as TStartingMode
            } else {
                throw new Error(DEFAULT_STARTING_MODE_ERROR)
            }
        } else if (arg === '--existing-session-id') {
            const sessionId = args[++i]
            if (!sessionId || sessionId.startsWith('-')) {
                throw new Error('Missing --existing-session-id value')
            }
            options.existingSessionId = sessionId
        } else if (arg === '--permission-mode') {
            const parsed = parseFlavorPermissionMode(args, i, declaration)
            options.permissionMode = parsed.mode
            i = parsed.nextIndex
            hasExplicitPermissionMode = true
        } else if (flagMode !== undefined) {
            // --yolo resolves to the declaration's auto-approve launch mode.
            options.permissionMode = flagMode
        } else if (arg === '--hapi-session-id') {
            // Fresh prealloc / adopt-stub. Intentional reopen uses
            // --existing-session-id (buildCliArgs already splits them).
            const id = args[++i]
            if (!id) {
                throw new Error('Missing --hapi-session-id value')
            }
            options.reservedSessionId = id
        } else if (arg === '--resume') {
            const sessionId = args[++i]
            if (!sessionId) {
                throw new Error('Missing --resume value')
            }
            options.resumeSessionId = sessionId
        } else if (arg === '-s' || arg === '--session') {
            // OpenCode-native resume flags (hapi opencode -s / --session <id>)
            const sessionId = args[++i]
            if (!sessionId) {
                throw new Error(`Missing ${arg} value`)
            }
            options.resumeSessionId = sessionId
        } else if (arg === '--session-id') {
            // Pi uses --session-id for exact session resume (RPC mode)
            const sessionId = args[++i]
            if (!sessionId) {
                throw new Error('Missing --session-id value')
            }
            options.resumeSessionId = sessionId
        } else if (arg === '--model') {
            const model = args[++i]
            if (!model) {
                throw new Error('Missing --model value')
            }
            options.model = model
        } else if (arg === '--effort') {
            const effort = args[++i]
            if (!effort) {
                throw new Error('Missing --effort value')
            }
            options.effort = effort
        } else if (arg === '--model-reasoning-effort') {
            const modelReasoningEffort = args[++i]
            if (!modelReasoningEffort) {
                throw new Error('Missing --model-reasoning-effort value')
            }
            options.modelReasoningEffort = modelReasoningEffort
        }
    }

    return options
}
