import chalk from 'chalk'
import { authAndSetupMachineIfNeeded } from '@/ui/auth'
import { initializeToken } from '@/ui/tokenInit'
import { maybeAutoStartServer } from '@/utils/autoStartServer'
import type { CommandDefinition } from './types'
import { Flavors } from '@hapi/protocol/modes'
import type { PermissionModeOf } from '@hapi/protocol/types'
import { isCopilotAgentMode, type CopilotAgentMode } from '@hapi/protocol'
import { parseFlavorPermissionMode, permissionModeForFlag } from './agentCommandOptions'

export const copilotCommand: CommandDefinition = {
    name: 'copilot',
    requiresRuntimeAssets: true,
    run: async ({ commandArgs }) => {
        try {
            const options: {
                startedBy?: 'runner' | 'terminal'
                startingMode?: 'local' | 'remote'
                permissionMode?: PermissionModeOf<typeof Flavors.copilot>
                model?: string
                effort?: string
                copilotAgentMode?: CopilotAgentMode
                resumeSessionId?: string
                existingSessionId?: string
                reservedSessionId?: string
            } = {}

            let hasExplicitPermissionMode = false

            for (let i = 0; i < commandArgs.length; i++) {
                const arg = commandArgs[i]
                const flagMode = hasExplicitPermissionMode ? undefined : permissionModeForFlag(arg, Flavors.copilot)
                if (arg === '--started-by') {
                    options.startedBy = commandArgs[++i] as 'runner' | 'terminal'
                } else if (arg === '--hapi-starting-mode') {
                    const value = commandArgs[++i]
                    if (value === 'local' || value === 'remote') {
                        options.startingMode = value
                    } else {
                        throw new Error('Invalid --hapi-starting-mode (expected local or remote)')
                    }
                } else if (arg === '--hapi-session-id') {
                    // Adopt-stub: create bootstrap with reserved id (not reopen).
                    const sessionId = commandArgs[++i]
                    if (!sessionId) {
                        throw new Error('Missing --hapi-session-id value')
                    }
                    options.reservedSessionId = sessionId
                } else if (arg === '--existing-session-id') {
                    const sessionId = commandArgs[++i]
                    if (!sessionId) {
                        throw new Error('Missing --existing-session-id value')
                    }
                    options.existingSessionId = sessionId
                } else if (arg === '--permission-mode') {
                    const parsed = parseFlavorPermissionMode(commandArgs, i, Flavors.copilot)
                    options.permissionMode = parsed.mode
                    i = parsed.nextIndex
                    hasExplicitPermissionMode = true
                } else if (flagMode !== undefined) {
                    options.permissionMode = flagMode
                } else if (arg === '--resume') {
                    const sessionId = commandArgs[++i]
                    if (!sessionId) {
                        throw new Error('Missing --resume value')
                    }
                    options.resumeSessionId = sessionId
                } else if (arg === '--model') {
                    const model = commandArgs[++i]
                    if (!model) {
                        throw new Error('Missing --model value')
                    }
                    options.model = model
                } else if (arg === '--effort') {
                    const effort = commandArgs[++i]
                    if (!effort) {
                        throw new Error('Missing --effort value')
                    }
                    options.effort = effort
                } else if (arg === '--copilot-agent-mode' || arg === '--mode') {
                    const mode = commandArgs[++i]
                    if (!mode || !isCopilotAgentMode(mode)) {
                        throw new Error(
                            mode === 'fleet'
                                ? 'Fleet is not an agent mode; use /fleet <task> inside the session (with Interactive, Plan, or Autopilot)'
                                : `Invalid --copilot-agent-mode value: ${mode ?? '(missing)'} (expected interactive, plan, or autopilot)`
                        )
                    }
                    options.copilotAgentMode = mode
                }
            }

            await initializeToken()
            await maybeAutoStartServer()
            await authAndSetupMachineIfNeeded()

            const { runCopilot } = await import('@/copilot/runCopilot')
            await runCopilot(options)
        } catch (error) {
            console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
            if (process.env.DEBUG) {
                console.error(error)
            }
            process.exit(1)
        }
    }
}
