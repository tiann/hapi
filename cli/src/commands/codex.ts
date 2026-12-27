import chalk from 'chalk'
import { authAndSetupMachineIfNeeded } from '@/ui/auth'
import { initializeToken } from '@/ui/tokenInit'
import { maybeAutoStartServer } from '@/utils/autoStartServer'
import type { CommandDefinition } from './types'
import { Flavors } from '@hapi/protocol/modes'
import { CodexCollaborationModeSchema } from '@hapi/protocol/schemas'
import { parseReasoningEffortValue } from '@/codex/utils/reasoningEffort'
import { resolveSharedCodex, type SharedLaunchOptions } from '@/codex/shared/launch'
import { parseFlavorPermissionMode, permissionModeForFlag } from './agentCommandOptions'

const CODEX_PERMISSION_MODE_FLAGS = [
    { flag: '--dangerously-bypass-approvals-and-sandbox', mode: 'yolo' }
] as const

// Mirror the web /service-tier endpoint's enum so the internal resume spawn
// path can never seed/persist an unsupported tier string.
function parseServiceTier(value: string): 'fast' | 'standard' {
    const normalized = value.trim().toLowerCase()
    if (normalized === 'fast' || normalized === 'standard') {
        return normalized
    }
    throw new Error('Invalid --service-tier value')
}

function parseCollaborationMode(value: string): 'default' | 'plan' {
    const parsed = CodexCollaborationModeSchema.safeParse(value.trim().toLowerCase())
    if (!parsed.success) {
        throw new Error('Invalid --collaboration-mode value')
    }
    return parsed.data
}

function sharedLauncher(flavor: 'codex' | 'dcl'): CommandDefinition['run'] {
    return async ({ commandArgs }) => {
        try {
            const { runCodex } = await import('@/codex/runCodex')
            const options: SharedLaunchOptions = flavor === 'dcl' ? { flavor } : {}
            const unknownArgs: string[] = []
            let hasExplicitPermissionMode = false

            for (let i = 0; i < commandArgs.length; i++) {
                const arg = commandArgs[i]
                const flagMode = hasExplicitPermissionMode
                    ? undefined
                    : permissionModeForFlag(arg, Flavors[flavor], flavor === 'codex' ? CODEX_PERMISSION_MODE_FLAGS : [])
                if ((i === 0 && arg === 'resume') || (flavor === 'dcl' && arg === '--resume')) {
                    const candidate = commandArgs[i + 1]
                    if (!candidate || candidate.startsWith('-')) {
                        if (!commandArgs.includes('--last')) throw new Error(`Use hapi resume to choose a HAPI session, or hapi ${flavor} resume <native-id> / --last`)
                        options.resumeLast = true
                        continue
                    }
                    options.resumeSessionId = candidate
                    i += 1
                    continue
                }
                if (arg === '--last' && options.resumeLast) {
                    continue
                } else if (arg === '--all' && options.resumeLast) {
                    options.resumeAll = true
                } else if (arg === '--') {
                    unknownArgs.push(...commandArgs.slice(i))
                    break
                } else if (i === 0 && ['fork', 'exec', 'review', 'login', 'logout'].includes(arg)) {
                    throw new Error(`Use native ${flavor} ${arg} outside HAPI, or /${arg} in an attached terminal`)
                } else if (arg === '--started-by') {
                    options.startedBy = commandArgs[++i] as 'runner' | 'terminal'
                } else if (arg === '--hapi-session-id') {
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
                    const parsed = parseFlavorPermissionMode(commandArgs, i, Flavors[flavor])
                    options.permissionMode = parsed.mode
                    i = parsed.nextIndex
                    hasExplicitPermissionMode = true
                } else if (flagMode !== undefined) {
                    options.permissionMode = flagMode
                    if (flavor === 'codex') unknownArgs.push(arg)
                } else if (arg === '--model' || (flavor === 'dcl' && arg === '-m')) {
                    const model = commandArgs[++i]
                    if (!model || (flavor === 'dcl' && model.startsWith('-'))) {
                        throw new Error('Missing --model value')
                    }
                    options.model = model
                    if (flavor === 'codex') unknownArgs.push('--model', model)
                } else if (arg === '--model-reasoning-effort' || (flavor === 'dcl' && arg === '--effort')) {
                    const effort = commandArgs[++i]
                    if (!effort || (flavor === 'dcl' && effort.startsWith('-'))) {
                        throw new Error(`Missing ${arg} value`)
                    }
                    options.modelReasoningEffort = parseReasoningEffortValue(effort)
                } else if (flavor === 'dcl' && arg.startsWith('-')) {
                    if (hasExplicitPermissionMode && arg === '--yolo') continue
                    throw new Error(`Unsupported DeepSeek Code launch flag: ${arg}`)
                } else if (arg === '--service-tier') {
                    const tier = commandArgs[++i]
                    if (!tier) {
                        throw new Error('Missing --service-tier value')
                    }
                    options.serviceTier = parseServiceTier(tier)
                } else if (arg === '--collaboration-mode') {
                    const mode = commandArgs[++i]
                    if (!mode) {
                        throw new Error('Missing --collaboration-mode value')
                    }
                    options.collaborationMode = parseCollaborationMode(mode)
                } else {
                    unknownArgs.push(arg)
                }
            }
            if (unknownArgs.length > 0) {
                options.codexArgs = unknownArgs
            }

            resolveSharedCodex(flavor)
            await initializeToken()
            if (options.startedBy === 'runner') {
                await maybeAutoStartServer()
            } else {
                void maybeAutoStartServer({ waitForReady: false, quiet: true })
            }
            await authAndSetupMachineIfNeeded()
            await runCodex(options)
        } catch (error) {
            console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
            if (process.env.DEBUG) {
                console.error(error)
            }
            process.exit(1)
        }
    }
}

export const codexCommand: CommandDefinition = { name: 'codex', requiresRuntimeAssets: true, run: sharedLauncher('codex') }
export const dclCommand: CommandDefinition = { name: 'dcl', requiresRuntimeAssets: true, run: sharedLauncher('dcl') }
