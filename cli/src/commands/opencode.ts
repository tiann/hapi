import chalk from 'chalk'
import { authAndSetupMachineIfNeeded } from '@/ui/auth'
import { initializeToken } from '@/ui/tokenInit'
import { maybeAutoStartServer } from '@/utils/autoStartServer'
import type { CommandDefinition } from './types'
import { Flavors } from '@hapi/protocol/modes'
import { parseRemoteAgentCommandOptions } from './agentCommandOptions'
import { extractErrorInfo } from '@/utils/errorUtils'

export const opencodeCommand: CommandDefinition = {
    name: 'opencode',
    requiresRuntimeAssets: true,
    run: async ({ commandArgs }) => {
        try {
            const options = parseRemoteAgentCommandOptions(commandArgs, Flavors.opencode)

            await initializeToken()
            await maybeAutoStartServer()
            await authAndSetupMachineIfNeeded()

            const { runOpencode } = await import('@/opencode/runOpencode')
            await runOpencode(options)
        } catch (error) {
            // The hub's own message (e.g. workspace restoration instructions)
            // lives in the response body, not in Axios's generic "Request
            // failed with status code" text - surface that instead when
            // present, same as the background retry log already does.
            const message = extractErrorInfo(error).responseErrorText
                || (error instanceof Error ? error.message : 'Unknown error')
            console.error(chalk.red('Error:'), message)
            if (process.env.DEBUG) {
                console.error(error)
            }
            process.exit(1)
        }
    }
}
