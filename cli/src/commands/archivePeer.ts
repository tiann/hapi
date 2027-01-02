import chalk from 'chalk'
import { initializeToken } from '@/ui/tokenInit'
import {
    PingPeerError,
    archivePeer,
    exitCodeForPingPeerError,
    formatArchivePeerResult
} from '@/modules/pingPeer/pingPeer'
import type { CommandDefinition } from './types'

type ParsedArchivePeerArgs = {
    help: boolean
    sessionIdPrefix?: string
}

function showHelp(): void {
    console.log(`
${chalk.bold('hapi archive-peer')} - Stop and archive another HAPI session

${chalk.bold('Usage:')}
  hapi archive-peer <session-id-or-prefix>

${chalk.bold('Notes:')}
  Stops the target session and marks it archived via POST /api/sessions/:id/archive.
  Prefer this (or MCP archive_peer) over JWT+curl.
  Resolves by id prefix (8 chars OK; full UUID best). Same hub token/namespace.
  When a user cites [title](/sessions/<id>) or Copy-reference
  See session "…" (/sessions/<id>) for context, pass that <id> here.

${chalk.bold('Env:')}
  HAPI_API_URL / CLI_API_TOKEN (or ~/.hapi/settings.json via \`hapi auth login\`)
`)
}

export function parseArchivePeerArgs(args: string[]): ParsedArchivePeerArgs {
    const result: ParsedArchivePeerArgs = { help: false }

    for (let i = 0; i < args.length; i++) {
        const arg = args[i]!
        if (arg === '--help' || arg === '-h') {
            result.help = true
            continue
        }
        if (arg.startsWith('-')) {
            throw new PingPeerError('bad_args', `unexpected flag: ${arg}`)
        }
        if (!result.sessionIdPrefix) {
            result.sessionIdPrefix = arg
            continue
        }
        throw new PingPeerError('bad_args', `unexpected arg: ${arg}`)
    }

    return result
}

export async function handleArchivePeerCommand(args: string[]): Promise<void> {
    const parsed = parseArchivePeerArgs(args)
    if (parsed.help) {
        showHelp()
        return
    }

    await initializeToken()

    if (!parsed.sessionIdPrefix) {
        showHelp()
        throw new PingPeerError('bad_args', 'missing session id; usage: hapi archive-peer <session-id>')
    }

    const result = await archivePeer({
        sessionIdPrefix: parsed.sessionIdPrefix
    })
    console.log(formatArchivePeerResult(result))
}

export const archivePeerCommand: CommandDefinition = {
    name: 'archive-peer',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        try {
            await handleArchivePeerCommand(commandArgs)
        } catch (error) {
            if (error instanceof PingPeerError) {
                console.error(chalk.red('hapi archive-peer:'), error.message)
                process.exit(exitCodeForPingPeerError(error))
            }
            console.error(
                chalk.red('hapi archive-peer:'),
                error instanceof Error ? error.message : 'Unknown error'
            )
            if (process.env.DEBUG) {
                console.error(error)
            }
            process.exit(1)
        }
    }
}
