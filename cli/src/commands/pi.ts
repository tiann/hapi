import chalk from 'chalk'
import { authAndSetupMachineIfNeeded } from '@/ui/auth'
import { initializeToken } from '@/ui/tokenInit'
import { maybeAutoStartServer } from '@/utils/autoStartServer'
import type { CommandDefinition } from './types'
import { Flavors } from '@hapi/protocol/modes'
import { parseRemoteAgentCommandOptions } from './agentCommandOptions'

export const piCommand: CommandDefinition = {
    name: 'pi',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        try {
            // Pi RPC mode has no runtime permission switching; its declaration
            // offers no modes, so --permission-mode is rejected and no mode
            // leaks into the session state.
            const options = parseRemoteAgentCommandOptions(commandArgs, Flavors.pi)

            await initializeToken()
            await maybeAutoStartServer()
            await authAndSetupMachineIfNeeded()

            const { runPi } = await import('@/pi/runPi')
            await runPi(options)
        } catch (error) {
            console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
            if (process.env.DEBUG) {
                console.error(error)
            }
            process.exit(1)
        }
    }
}
