import chalk from 'chalk'
import { authAndSetupMachineIfNeeded } from '@/ui/auth'
import { initializeToken } from '@/ui/tokenInit'
import { maybeAutoStartServer } from '@/utils/autoStartServer'
import type { CommandDefinition } from './types'
import { Flavors } from '@hapi/protocol/modes'
import type { PermissionModeOf } from '@hapi/protocol/types'
import type { LocalResumeTarget, ResumableSession } from '@hapi/protocol'

export type ParsedCursorCommandOptions = {
    startedBy?: 'runner' | 'terminal'
    cursorArgs?: string[]
    cursorWorktree?: boolean | string
    cursorAddDirs?: string[]
    permissionMode?: PermissionModeOf<typeof Flavors.cursor>
    resumeSessionId?: string
    existingSessionId?: string
    /** Fresh-spawn reserved hub id (`--hapi-session-id`); not reopen. */
    reservedSessionId?: string
    model?: string
    workingDirectory?: string
}

/** Pure argv parser for `hapi cursor` — exported for unit tests. */
export function parseCursorCommandArgs(commandArgs: string[]): ParsedCursorCommandOptions {
    const options: ParsedCursorCommandOptions = {}
    const unknownArgs: string[] = []
    let hasExplicitPermissionMode = false

    for (let i = 0; i < commandArgs.length; i++) {
        const arg = commandArgs[i]
        if (i === 0 && arg === 'resume') {
            const candidate = commandArgs[i + 1]
            if (!candidate || candidate.startsWith('-')) {
                throw new Error('resume requires a chat id')
            }
            options.resumeSessionId = candidate
            i += 1
            continue
        }
        if (arg === '--started-by') {
            options.startedBy = commandArgs[++i] as 'runner' | 'terminal'
        } else if (arg === '--permission-mode') {
            const mode = commandArgs[++i]
            if (!mode || !Flavors.cursor.allowsPermissionMode(mode)) {
                throw new Error(`Invalid --permission-mode value: ${mode ?? '(missing)'}`)
            }
            options.permissionMode = mode
            hasExplicitPermissionMode = true
        } else if ((arg === '--yolo' || arg === '--force') && !hasExplicitPermissionMode) {
            options.permissionMode = 'yolo'
        } else if (arg === '--auto-review' && !hasExplicitPermissionMode) {
            options.permissionMode = 'autoReview'
        } else if (arg === '--mode') {
            const mode = commandArgs[++i]
            if (!mode || !Flavors.cursor.allowsPermissionMode(mode)) {
                throw new Error(`Invalid --mode value: ${mode ?? '(missing)'}`)
            }
            options.permissionMode = mode
            hasExplicitPermissionMode = true
        } else if (arg === '--plan') {
            options.permissionMode = 'plan'
            hasExplicitPermissionMode = true
        } else if (arg === '--model') {
            const model = commandArgs[++i]
            if (!model) {
                throw new Error('Missing --model value')
            }
            options.model = model
        } else if (arg === '--cursor-worktree') {
            const next = commandArgs[i + 1]
            if (next && !next.startsWith('-')) {
                options.cursorWorktree = next
                i += 1
            } else {
                options.cursorWorktree = true
            }
        } else if (arg === '--cursor-add-dir') {
            const dir = commandArgs[++i]
            if (!dir || dir.startsWith('-')) {
                throw new Error('Missing --cursor-add-dir value')
            }
            options.cursorAddDirs = [...(options.cursorAddDirs ?? []), dir]
        } else if (arg === '--resume') {
            const chatId = commandArgs[i + 1]
            if (chatId && !chatId.startsWith('-')) {
                options.resumeSessionId = chatId
                i += 1
            } else {
                unknownArgs.push(arg)
            }
        } else if (arg === '--hapi-session-id') {
            // Fresh-spawn reserved id when stamped; reopen stays on
            // `--existing-session-id` (Cursor machine spawn uses that form).
            const hapiSessionId = commandArgs[++i]
            if (!hapiSessionId || hapiSessionId.startsWith('-')) {
                throw new Error('Missing --hapi-session-id value')
            }
            options.reservedSessionId = hapiSessionId
        } else if (arg === '--existing-session-id') {
            const hapiSessionId = commandArgs[++i]
            if (!hapiSessionId || hapiSessionId.startsWith('-')) {
                throw new Error('Missing --existing-session-id value')
            }
            options.existingSessionId = hapiSessionId
        } else if (arg === '--continue') {
            unknownArgs.push(arg)
        } else if (arg === '--hapi-starting-mode') {
            const value = commandArgs[++i]
            if (value !== 'local' && value !== 'remote') {
                throw new Error('Invalid --hapi-starting-mode (expected local or remote)')
            }
            continue
        } else {
            unknownArgs.push(arg)
        }
    }
    if (unknownArgs.length > 0) {
        options.cursorArgs = unknownArgs
    }
    return options
}

export type CursorResumeIdentityDeps = {
    machineId: string
    listResumableSessions: (machineId: string) => Promise<ResumableSession[]>
    getLocalResumeTarget: (sessionId: string) => Promise<LocalResumeTarget>
    /** Hands an active remote session to this terminal, or rejects (see `hapi resume`). */
    prepareLocalResume: (target: LocalResumeTarget) => Promise<void>
    log?: (message: string) => void
}

/**
 * Terminal `hapi cursor resume <chat-id>`: when a HAPI session already owns
 * the Cursor chat, reopen that session through the same handoff as
 * `hapi resume`, so a remote (ACP) owner is stopped before the terminal
 * copies or opens the chat. Without an owner the run starts a new HAPI session.
 */
export async function applyCursorResumeIdentity(
    options: ParsedCursorCommandOptions,
    deps: CursorResumeIdentityDeps
): Promise<void> {
    const chatId = options.resumeSessionId
    if (!chatId || options.existingSessionId || options.reservedSessionId || options.startedBy === 'runner') return

    const owners = (await deps.listResumableSessions(deps.machineId))
        .filter((session) => session.flavor === 'cursor' && session.agentSessionId === chatId)
        .sort((a, b) => {
            if (a.active !== b.active) return a.active ? -1 : 1
            return b.updatedAt - a.updatedAt
        })
    const owner = owners[0]
    if (!owner) return

    const target = await deps.getLocalResumeTarget(owner.sessionId)
    if (target.flavor !== 'cursor' || target.agentSessionId !== chatId) {
        throw new Error(`HAPI session ${owner.sessionId} no longer owns Cursor chat ${chatId}; use hapi resume ${owner.sessionId}`)
    }
    await deps.prepareLocalResume(target)

    deps.log?.(`Reopening HAPI session ${target.sessionId}`)
    options.existingSessionId = target.sessionId
    options.workingDirectory = target.directory
    options.permissionMode ??= target.permissionMode as PermissionModeOf<typeof Flavors.cursor> | undefined
    options.model ??= target.model ?? undefined
}

export const cursorCommand: CommandDefinition = {
    name: 'cursor',
    requiresRuntimeAssets: true,
    run: async ({ commandArgs }) => {
        try {
            const { runCursor } = await import('@/cursor/runCursor')
            const options = parseCursorCommandArgs(commandArgs)

            await initializeToken()
            await maybeAutoStartServer()
            const { machineId } = await authAndSetupMachineIfNeeded()
            if (options.resumeSessionId && !options.existingSessionId && !options.reservedSessionId && options.startedBy !== 'runner') {
                const { ApiClient } = await import('@/api/api')
                const { prepareLocalResume } = await import('./resume')
                const api = await ApiClient.create()
                await applyCursorResumeIdentity(options, {
                    machineId,
                    listResumableSessions: (id) => api.listResumableSessions(id),
                    getLocalResumeTarget: (sessionId) => api.getLocalResumeTarget(sessionId),
                    prepareLocalResume: (target) => prepareLocalResume(api, target, machineId),
                    log: (message) => console.log(chalk.gray(message))
                })
            }
            await runCursor(options)
        } catch (error) {
            console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
            if (process.env.DEBUG) {
                console.error(error)
            }
            process.exit(1)
        }
    }
}
