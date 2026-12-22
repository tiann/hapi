import chalk from 'chalk'
import { stripTerminalControls } from '@hapi/protocol/peerDisplayTitle'
import { isPeerToolsDisabled } from '@/modules/common/peerTools'
import { initializeToken } from '@/ui/tokenInit'
import {
    SearchContentError,
    failSearchContent,
    formatSearchContentMatches,
    isSearchContentError,
    searchSessionContent
} from '@/modules/searchContent/searchContent'
import type { CommandDefinition } from './types'

type ParsedSearchContentArgs = {
    help: boolean
    query?: string
    limit?: number
    sessionId?: string
}

function showHelp(): void {
    console.log(`
${chalk.bold('hapi search-content')} - Search session transcript text across the fleet

${chalk.bold('Usage:')}
  hapi search-content <query>
  hapi search-content <query> --limit 50
  hapi search-content <query> --session-id <uuid>
  hapi search-content -- -1

${chalk.bold('Notes:')}
  Uses CLI_API_TOKEN → JWT (same as search-peers / ping-peer). Never hand-mint a JWT —
  an expired token used to return an empty list, indistinguishable from no matches.
  Prefer MCP search_content inside a session.
  Short/common substrings match badly (trigram FTS): prefer distinctive nouns.

${chalk.bold('Env:')}
  HAPI_API_URL / CLI_API_TOKEN (or ~/.hapi/settings.json via \`hapi auth login\`)
`)
}

export function parseSearchContentArgs(args: string[]): ParsedSearchContentArgs {
    const result: ParsedSearchContentArgs = { help: false }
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
            const value = args[i + 1]
            // A following flag (e.g. `--limit --session-id x`) is a missing
            // value, not the value — don't consume it as one.
            if (!value || value.startsWith('-')) {
                throw new SearchContentError('bad_args', '--limit requires a number')
            }
            i++
            result.limit = Number(value)
            continue
        }
        if (!endOfOptions && arg.startsWith('--limit=')) {
            result.limit = Number(arg.slice('--limit='.length))
            continue
        }
        if (!endOfOptions && arg === '--session-id') {
            const value = args[i + 1]
            // A following flag (e.g. `--session-id --limit 10`) is a missing
            // value, not the value — don't consume it as a literal session id.
            if (!value || value.startsWith('-')) {
                throw new SearchContentError('bad_args', '--session-id requires a uuid')
            }
            i++
            result.sessionId = value
            continue
        }
        if (!endOfOptions && arg.startsWith('--session-id=')) {
            result.sessionId = arg.slice('--session-id='.length)
            continue
        }
        if (!endOfOptions && arg.startsWith('-')) {
            throw new SearchContentError(
                'bad_args',
                'unexpected flag before --; put dash-prefixed queries after -- (e.g. hapi search-content -- -1)'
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
        throw new SearchContentError('bad_args', '--limit must be a positive number')
    }

    return result
}

export async function handleSearchContentCommand(args: string[]): Promise<void> {
    const parsed = parseSearchContentArgs(args)
    if (parsed.help) {
        showHelp()
        return
    }

    const query = parsed.query?.trim() ?? ''
    if (!query) {
        showHelp()
        throw new SearchContentError('bad_args', 'missing query; usage: hapi search-content <query>')
    }

    // Refuse before credential prompts when the runner kill-switch is on.
    // searchSessionContent still re-checks for non-CLI callers.
    if (isPeerToolsDisabled()) {
        throw new SearchContentError(
            'disabled',
            'peer session tools are disabled on this machine (HAPI_DISABLE_PEER_TOOLS is set)'
        )
    }

    await initializeToken()

    const limit = parsed.limit ?? 50
    const result = await searchSessionContent({
        query,
        limit,
        sessionId: parsed.sessionId
    })
    console.log(formatSearchContentMatches(result, { query, maxRows: limit }))
}

export const searchContentCommand: CommandDefinition = {
    name: 'search-content',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        try {
            await handleSearchContentCommand(commandArgs)
        } catch (error) {
            // The message can carry hub-provided text (e.g. a backend error
            // body) — strip terminal controls before it reaches stderr, same
            // as the untrusted fields in the formatted results above.
            if (isSearchContentError(error)) {
                console.error(chalk.red('hapi search-content:'), stripTerminalControls(error.message))
                failSearchContent(error)
            }
            console.error(
                chalk.red('hapi search-content:'),
                stripTerminalControls(error instanceof Error ? error.message : 'Unknown error')
            )
            failSearchContent(error)
        }
    }
}
