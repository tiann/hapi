import packageJson from '../../package.json'
import { clearInheritedCursorOrigin } from '@/agent/hapiSessionEnv'
import { getCliArgs } from '@/utils/cliArgs'
import { ensureLoopbackProxyBypass } from '@/utils/proxyEnv'
import { printCliHelp } from './help'

/**
 * Commands that start a wrapped hub session process. At their CLI entry the
 * only meaning of HAPI_CURSOR_ORIGIN_SESSION_ID is "inherited from a parent
 * shell" — clear it before bootstrap / Cursor stamp. Do **not** clear for
 * `mcp` / `display-links`: those children intentionally inherit the stamp.
 */
const WRAPPED_SESSION_COMMANDS = new Set([
    'agy',
    'claude',
    'codex',
    'copilot',
    'cursor',
    'dsh',
    'grok',
    'kimi',
    'opencode',
    'pi',
    'resume',
])

export async function runCli(): Promise<void> {
    const args = getCliArgs()

    if (args[0] === '--help' || args[0] === '-h' || args[0] === 'help') {
        printCliHelp()
        return
    }

    if (args[0] === '-v' || args[0] === '--version') {
        console.log(`hapi version: ${packageJson.version}`)
        return
    }

    if (args.length === 0) {
        if (!process.stdin.isTTY || !process.stdout.isTTY) {
            console.error('Agent selection requires an interactive terminal. Run: hapi <agent> [options]')
            printCliHelp()
            process.exitCode = 1
            return
        }

        const { selectAgent } = await import('@/ui/selectAgent')
        const selection = await selectAgent()
        if (selection.type === 'exit') {
            process.exitCode = selection.exitCode
            return
        }
        args.push(selection.agent)
    }

    const { resolveCommand } = await import('./registry')
    const resolved = await resolveCommand(args)
    if (!resolved) {
        console.error(`Unknown ${args[0].startsWith('-') ? 'option' : 'command'}: ${args[0]}`)
        console.error('Run hapi to choose an agent, or use hapi <agent> [options]. See hapi --help.')
        process.exitCode = 1
        return
    }

    ensureLoopbackProxyBypass()
    const { isBunCompiled } = await import('@/projectPath')
    if (isBunCompiled()) {
        process.env.DEV = 'false'
    }

    const { command, context } = resolved

    // Once, before this process stamps anything: drop a parent's Cursor origin.
    if (WRAPPED_SESSION_COMMANDS.has(command.name)) {
        clearInheritedCursorOrigin()
    }

    if (command.requiresRuntimeAssets) {
        const { ensureRuntimeAssets } = await import('@/runtime/assets')
        await ensureRuntimeAssets()
        const { logger } = await import('@/ui/logger')
        logger.debug('Starting hapi CLI with args: ', args)
    }

    await command.run(context)
}
