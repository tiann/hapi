import chalk from 'chalk'
import { initializeToken } from '@/ui/tokenInit'
import { maybeAutoStartServer } from '@/utils/autoStartServer'
import { authAndSetupMachineIfNeeded } from '@/ui/auth'
import { Flavors } from '@hapi/protocol/modes'
import { parseRemoteAgentCommandOptions } from './agentCommandOptions'
import type { CommandDefinition } from './types'

export function parseMuseaiCommandOptions(commandArgs: string[]) {
    const options = parseRemoteAgentCommandOptions(commandArgs, Flavors.museai, { startingModes: ['remote'] })
    if (options.effort || options.modelReasoningEffort) {
        throw new Error('Muse.ai effort is configured by the ACP server')
    }
    const modeIndex = commandArgs.indexOf('--museai-mode')
    if (modeIndex >= 0 && commandArgs[modeIndex + 1] === undefined) {
        throw new Error('Missing --museai-mode value')
    }
    const museaiMode = modeIndex >= 0 ? commandArgs[modeIndex + 1] : undefined
    if (museaiMode && museaiMode !== 'cloud_muse' && museaiMode !== 'local_coding') {
        throw new Error('Invalid --museai-mode value (expected cloud_muse or local_coding)')
    }
    return { ...options, startingMode: 'remote' as const, museaiMode }
}

export const museaiCommand: CommandDefinition = {
    name: 'museai',
    requiresRuntimeAssets: true,
    run: async ({ commandArgs }) => {
        try {
            const options = parseMuseaiCommandOptions(commandArgs)
            await initializeToken()
            await maybeAutoStartServer()
            await authAndSetupMachineIfNeeded()

            const { runMuseai } = await import('@/museai/runMuseai')
            await runMuseai(options)
        } catch (error) {
            console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
            if (process.env.DEBUG) console.error(error)
            process.exit(1)
        }
    }
}
