import { runHappyMcpStdioBridge } from '@/codex/happyMcpStdioBridge'
import type { CommandDefinition } from './types'

export const mcpCommand: CommandDefinition = {
    name: 'mcp',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        // EOF or a broken pipe means the MCP client is gone. The HTTP event stream
        // to the HAPI server would otherwise keep this process alive.
        const exit = () => process.exit(0)
        process.stdin.once('end', exit)
        process.stdin.once('close', exit)
        await runHappyMcpStdioBridge(commandArgs)
    }
}
