import chalk from 'chalk'
import { randomBytes } from 'node:crypto'
import { authAndSetupMachineIfNeeded } from '@/ui/auth'
import { initializeToken } from '@/ui/tokenInit'
import { maybeAutoStartServer } from '@/utils/autoStartServer'
import type { CommandDefinition } from './types'
import { Flavors } from '@hapi/protocol/modes'
import type { PermissionModeOf } from '@hapi/protocol/types'
import { isSafeCursorWorktreeName } from '@/cursor/utils/cursorAcpBackend'
import { parseFlavorPermissionMode, permissionModeForFlag } from './agentCommandOptions'

const CURSOR_PERMISSION_MODE_FLAGS = [
    { flag: '--force', mode: 'yolo' },
    { flag: '--auto-review', mode: 'autoReview' }
] as const

// --plan behaves like an explicit mode selection, not a soft permission-mode flag.
const CURSOR_PLAN_ALIAS = { flag: '--plan', mode: 'plan' } as const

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
}

/** Pure argv parser for `hapi cursor` — exported for unit tests. */
export function parseCursorCommandArgs(commandArgs: string[]): ParsedCursorCommandOptions {
    const options: ParsedCursorCommandOptions = {}
    const unknownArgs: string[] = []
    let hasExplicitPermissionMode = false

    for (let i = 0; i < commandArgs.length; i++) {
        const arg = commandArgs[i]
        const flagMode = hasExplicitPermissionMode ? undefined : permissionModeForFlag(arg, Flavors.cursor, CURSOR_PERMISSION_MODE_FLAGS)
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
            const parsed = parseFlavorPermissionMode(commandArgs, i, Flavors.cursor)
            options.permissionMode = parsed.mode
            i = parsed.nextIndex
            hasExplicitPermissionMode = true
        } else if (flagMode !== undefined) {
            options.permissionMode = flagMode
        } else if (arg === '--mode') {
            const parsed = parseFlavorPermissionMode(commandArgs, i, Flavors.cursor, '--mode')
            options.permissionMode = parsed.mode
            i = parsed.nextIndex
            hasExplicitPermissionMode = true
        } else if (arg === CURSOR_PLAN_ALIAS.flag) {
            options.permissionMode = CURSOR_PLAN_ALIAS.mode
            hasExplicitPermissionMode = true
        } else if (arg === '--model') {
            const model = commandArgs[++i]
            if (!model) {
                throw new Error('Missing --model value')
            }
            options.model = model
        } else if (arg === '--cursor-worktree' || arg === '--worktree') {
            // Cursor's own `--worktree` is the same request: passed through untouched it would leave no worktree record.
            const next = commandArgs[i + 1]
            if (next && !next.startsWith('-')) {
                if (!isSafeCursorWorktreeName(next.trim())) {
                    throw new Error(`Invalid ${arg} name: use letters, digits, ".", "_" and "-" (start with a letter or digit, no trailing ".", up to 100 characters)`)
                }
                options.cursorWorktree = next
                i += 1
            } else {
                // Name it ourselves so the launcher can record the worktree path;
                // Cursor's own auto-name is never reported back.
                options.cursorWorktree = `hapi-${randomBytes(3).toString('hex')}`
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

export const cursorCommand: CommandDefinition = {
    name: 'cursor',
    requiresRuntimeAssets: true,
    run: async ({ commandArgs }) => {
        try {
            const { runCursor } = await import('@/cursor/runCursor')
            const options = parseCursorCommandArgs(commandArgs)

            await initializeToken()
            await maybeAutoStartServer()
            await authAndSetupMachineIfNeeded()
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
