import chalk from 'chalk'
import { authAndSetupMachineIfNeeded } from '@/ui/auth'
import { initializeToken } from '@/ui/tokenInit'
import { maybeAutoStartServer } from '@/utils/autoStartServer'
import type { CommandDefinition } from './types'
import { Flavors } from '@hapi/protocol/modes'
import { parseRemoteAgentCommandOptions } from './agentCommandOptions'

export const zcodeCommand: CommandDefinition = {
    name: 'zcode',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        try {
            // ZCode v1 is remote-only: the app-server backend drives the session
            // and there is no local TUI handoff yet, so --permission-mode is the
            // only mode control (no pty starting mode).
            const options = parseRemoteAgentCommandOptions(commandArgs, Flavors.zcode)

            await initializeToken()
            await maybeAutoStartServer()
            await authAndSetupMachineIfNeeded()

            const { runZcode } = await import('@/zcode/runZcode')
            await runZcode(options)
        } catch (error) {
            console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
            if (process.env.DEBUG) {
                console.error(error)
            }
            process.exit(1)
        }
    }
}