import packageJson from '../../package.json'
import { captureInvokedCwd } from '@/utils/invokedCwd'
import { clearInheritedCursorOrigin } from '@/agent/cursorOriginEnv'
import { getCliArgs } from '@/utils/cliArgs'
import { ensureLoopbackProxyBypass } from '@/utils/proxyEnv'
import { printCliHelp } from './help'

/**
 * Subcommands that intentionally inherit HAPI_CURSOR_ORIGIN_SESSION_ID from a
 * Cursor parent (stdio bridge / shell paint). Default is to **clear** at CLI
 * entry for every other command: forgetting to clear silently paints into a
 * stranger's chat, while clearing too much only yields a printed refusal that
 * names the variable. Keep this exemption list tiny (mcp + display-links) —
 * do not flip it back into an eleven-flavour allowlist of wrappers.
 * `doctor inline-media` also keeps the origin: it diagnoses the visible chat
 * and does not paint. `ping-peer` only reads it, to check a `From:` line
 * against the owning chat.
 */
const PRESERVE_CURSOR_ORIGIN_COMMANDS = new Set([
    'mcp',
    'display-links',
    'ping-peer',
])

export async function runCli(): Promise<void> {
    captureInvokedCwd()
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

    // Once, before this process stamps anything: drop a parent's Cursor origin
    // unless this command is an intentional stamp consumer (mcp / display-links).
    // Static import from dependency-free cursorOriginEnv (not hapiSessionEnv):
    // that module pulls Configuration's module-scope mkdirSync(HAPI_HOME).
    const preserveDoctorOrigin = command.name === 'doctor' && context.commandArgs[0] === 'inline-media'
    if (!PRESERVE_CURSOR_ORIGIN_COMMANDS.has(command.name) && !preserveDoctorOrigin) {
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
