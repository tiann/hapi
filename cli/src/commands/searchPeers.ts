import chalk from 'chalk'
import { stripTerminalControls } from '@hapi/protocol/peerDisplayTitle'
import { HAPI_SESSION_ID_ENV } from '@/agent/hapiSessionEnv'
import { isPeerToolsDisabled } from '@/modules/common/peerTools'
import { initializeToken } from '@/ui/tokenInit'
import {
    PingPeerError,
    exitCodeForPingPeerError,
    formatPeerSessionsList,
    formatSearchPeersEmptyMessage,
    peerListFetchLimit,
    searchPeerSessions
} from '@/modules/pingPeer/pingPeer'
import type { CommandDefinition } from './types'

/** stderr leave-site for search-peers — strip VT/C0 so any Error.message is safe. */
export function sanitizeSearchPeersStderr(message: string): string {
    return stripTerminalControls(message).trimEnd()
}

type ParsedSearchPeersArgs = {
    help: boolean
    query?: string
    limit?: number
}

function showHelp(): void {
    console.log(`
${chalk.bold('hapi search-peers')} - Find HAPI sessions by keyword beyond list_peers recency

${chalk.bold('Usage:')}
  hapi search-peers <query>
  hapi search-peers <query> --limit 50
  hapi search-peers -- --dry-run

${chalk.bold('Notes:')}
  Searches name, summary/displayed title, promptTitle, path, and agentSessionId
  on the hub (namespace-scoped). Not bounded by "most recently updated N" — use
  this for quiet/aged sessions that fall out of MCP list_peers / \`hapi ping-peer --list\`.
  Output is dense (MCP-context friendly): legend then \`id a|i flavor title\` rows
  (\`a\`=active, \`i\`=inactive — same as list_peers; not "idle").
  Use \`--\` before a query that starts with \`-\` (e.g. \`hapi search-peers -- --dry-run\`).
  When more matches exist than --limit, a short overflow footer is shown.
  Inside a wrapped session (\`${HAPI_SESSION_ID_ENV}\` set), the caller row is
  omitted — same as MCP search_peers / \`hapi ping-peer --list\`.
  Prefer MCP search_peers inside a session. Then inspect_peer / ping_peer by id.

${chalk.bold('Env:')}
  HAPI_API_URL / CLI_API_TOKEN (or ~/.hapi/settings.json via \`hapi auth login\`)
`)
}

export function parseSearchPeersArgs(args: string[]): ParsedSearchPeersArgs {
    const result: ParsedSearchPeersArgs = { help: false }
    let endOfOptions = false

    for (let i = 0; i < args.length; i++) {
        const arg = args[i]!
        if (!endOfOptions && arg === '--') {
            endOfOptions = true
            continue
        }
        if (!endOfOptions && (arg === '--help' || arg === '-h')) {
            result.help = true
            continue
        }
        if (!endOfOptions && arg === '--limit') {
            const value = args[++i]
            if (!value) {
                throw new PingPeerError('bad_args', '--limit requires a number')
            }
            result.limit = Number(value)
            continue
        }
        if (!endOfOptions && arg.startsWith('--limit=')) {
            result.limit = Number(arg.slice('--limit='.length))
            continue
        }
        if (!endOfOptions && arg.startsWith('-')) {
            // Fixed copy — do not echo raw argv (may contain VT/C0) to stderr.
            throw new PingPeerError(
                'bad_args',
                'unexpected flag before --; put dash-prefixed queries after -- (e.g. hapi search-peers -- --dry-run)'
            )
        }
        if (result.query === undefined) {
            result.query = arg
            continue
        }
        // Allow multi-word queries without forcing quotes when shell already splits.
        result.query = `${result.query} ${arg}`
    }

    if (result.limit !== undefined && (!Number.isFinite(result.limit) || result.limit < 1)) {
        throw new PingPeerError('bad_args', '--limit must be a positive number')
    }

    return result
}

export async function handleSearchPeersCommand(args: string[]): Promise<void> {
    const parsed = parseSearchPeersArgs(args)
    if (parsed.help) {
        showHelp()
        return
    }

    const query = parsed.query?.trim() ?? ''
    if (!query) {
        showHelp()
        throw new PingPeerError('bad_args', 'missing query; usage: hapi search-peers <query>')
    }

    // Refuse before credential prompts when the runner kill-switch is on.
    // searchPeerSessions still re-checks for non-CLI callers.
    if (isPeerToolsDisabled()) {
        throw new PingPeerError(
            'disabled',
            'peer session tools are disabled on this machine (HAPI_DISABLE_PEER_TOOLS is set)'
        )
    }

    await initializeToken()

    // Hub search max is 500. Fetch pads +1 for overflow (+1 more when the
    // wrapped caller must be dropped). Cap the displayed page at 498 when
    // excluding the caller so --limit 499 cannot fill the page exactly after
    // filter and hide that more peers matched beyond the hub cap.
    const callerSessionId = process.env[HAPI_SESSION_ID_ENV]?.trim() || undefined
    const maxCliPage = callerSessionId ? 498 : 499
    const limit = Math.min(maxCliPage, parsed.limit ?? 30)
    const sessions = await searchPeerSessions({
        query,
        limit: peerListFetchLimit(limit, { excludeCaller: Boolean(callerSessionId) }),
    })
    const peers = callerSessionId
        ? sessions.filter((session) => session.id !== callerSessionId)
        : sessions
    console.log(formatPeerSessionsList(peers, {
        maxRows: limit,
        hasMore: peers.length > limit,
        preserveOrder: true,
        dense: true,
        emptyMessage: formatSearchPeersEmptyMessage(query)
    }))
}

export const searchPeersCommand: CommandDefinition = {
    name: 'search-peers',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        try {
            await handleSearchPeersCommand(commandArgs)
        } catch (error) {
            if (error instanceof PingPeerError) {
                console.error(chalk.red('hapi search-peers:'), sanitizeSearchPeersStderr(error.message))
                process.exit(exitCodeForPingPeerError(error))
            }
            console.error(
                chalk.red('hapi search-peers:'),
                sanitizeSearchPeersStderr(error instanceof Error ? error.message : 'Unknown error')
            )
            process.exit(1)
        }
    }
}
