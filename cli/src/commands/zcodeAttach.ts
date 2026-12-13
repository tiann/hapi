import type { CommandDefinition } from './types'
import { initializeToken } from '@/ui/tokenInit'
import { maybeAutoStartServer } from '@/utils/autoStartServer'
import { logger } from '@/ui/logger'
import { ZCodeDaemonClient } from '@/zcode/zcodeDaemonClient'
import {
    ZcodeAttachedOptionsSchema,
    resolveZcodeDaemonEndpoint,
    loadedSessionIds,
    runZcodeAttachedRuntime,
    type ZcodeAttachedOptions,
} from '@/zcode/shared/attached'

/**
 * `hapi zcode-attach` — attach a HAPI session to a ZCode session that is already
 * loaded in the runtime daemon's engine (path A live sync). The zcode-flavor
 * analogue of `hapi attach` (codex).
 *
 *   hapi zcode-attach <native-session-id> --workspace <abs-path> [--new-view]
 *   hapi zcode-attach --list --workspace <abs-path>
 *
 * The session must already be active in the external engine (the owning desktop
 * window); HAPI will not cold-resume it. Runs in the foreground; Ctrl-C / detach
 * disconnect HAPI only — the external session keeps running.
 *
 * Endpoint: the loopback daemon WS `/ws`, resolved from
 * `~/.zcode/server/run/{status.json,ingress-token}` unless `--endpoint`/`--token`
 * override. (codex uses a same-user unix socket; zcode's daemon is a TCP WS face.)
 */
const HELP = `Experimental external ZCode daemon bridge (path A live sync).
  hapi zcode-attach <native-session-id> --workspace <abs-path> [--new-view]
  hapi zcode-attach --list --workspace <abs-path>
  hapi detach <hapi-session-id>

Options:
  --workspace, -w   Absolute workspace path the session lives in (required)
  --session,  -s    Native session id (or pass positionally)
  --channel         zcode-agent (default, CLI 8) | zcode-session (App 12)
  --endpoint        ws://host:port/ws override (default: resolved from status.json)
  --token           Bearer token override (default: ingress-token)
  --list            List sessions loaded in the external engine, then exit
  --new-view        Replace a previously frozen attached view

The session must already be loaded in the external engine. Open it in the owning
desktop first; HAPI attaches without cold-resuming.`

interface ZcodeAttachArgs extends Partial<ZcodeAttachedOptions> {
    list: boolean
}

export function parseZcodeAttachArgs(args: string[]): ZcodeAttachArgs {
    let sessionId: string | undefined
    let workspacePath: string | undefined
    let endpoint: string | undefined
    let token: string | undefined
    let channel: 'zcode-agent' | 'zcode-session' | undefined
    let newView = false
    let list = false
    for (let i = 0; i < args.length; i++) {
        const arg = args[i]
        switch (arg) {
            case '--workspace':
            case '-w':
                workspacePath = args[++i]
                if (!workspacePath || workspacePath.startsWith('-')) throw new Error('Missing --workspace path')
                break
            case '--session':
            case '-s':
                sessionId = args[++i]
                if (!sessionId || sessionId.startsWith('-')) throw new Error('Missing --session id')
                break
            case '--channel':
                channel = args[++i] as 'zcode-agent' | 'zcode-session'
                if (channel !== 'zcode-agent' && channel !== 'zcode-session') throw new Error('--channel must be zcode-agent or zcode-session')
                break
            case '--endpoint':
                endpoint = args[++i]
                if (!endpoint || endpoint.startsWith('-')) throw new Error('Missing --endpoint')
                break
            case '--token':
                token = args[++i]
                if (!token || token.startsWith('-')) throw new Error('Missing --token')
                break
            case '--new-view':
                newView = true
                break
            case '--list':
                list = true
                break
            default:
                if (arg.startsWith('-') || sessionId) throw new Error(`Unexpected attach argument: ${arg}`)
                sessionId = arg
        }
    }
    if (!workspacePath) throw new Error('--workspace is required')
    if (list && (sessionId || newView)) throw new Error(HELP)
    if (!list && !sessionId) throw new Error(HELP)
    const options: Partial<ZcodeAttachedOptions> = { workspacePath, ...(sessionId ? { sessionId } : {}), ...(endpoint ? { endpoint } : {}), ...(token ? { token } : {}), ...(channel ? { channel } : {}), ...(newView ? { startedBy: 'terminal' as const } : {}) }
    return { ...options, list }
}

async function listLoadedZcode(workspacePath: string, channel: string, endpoint?: string, token?: string): Promise<void> {
    const ep = endpoint && token ? { url: endpoint, token } : await resolveZcodeDaemonEndpoint()
    const client = new ZCodeDaemonClient({ url: ep.url, token: ep.token, channel: channel as 'zcode-agent' | 'zcode-session' })
    try {
        await client.connect()
        await client.waitInitialized()
        for (const id of await loadedSessionIds(client, workspacePath, channel)) {
            console.log(JSON.stringify({ sessionId: id, workspacePath }))
        }
    } finally {
        client.disconnect()
    }
}

export const zcodeAttachCommand: CommandDefinition = {
    name: 'zcode-attach',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        if (commandArgs.includes('--help') || commandArgs.includes('-h')) {
            console.log(HELP)
            return
        }
        try {
            const { list, ...options } = parseZcodeAttachArgs(commandArgs)
            const channel = options.channel ?? 'zcode-agent'
            if (list) {
                await listLoadedZcode(options.workspacePath!, channel, options.endpoint, options.token)
                return
            }
            await initializeToken()
            await maybeAutoStartServer()
            await runZcodeAttachedRuntime(
                { ...(options as ZcodeAttachedOptions), channel: channel as 'zcode-agent' | 'zcode-session' },
                ({ sessionId, nativeSessionId }) => {
                    console.log(`Attached HAPI session: ${sessionId} (native ${nativeSessionId})\nCtrl-C detaches HAPI only; the external session keeps running.`)
                },
            )
        } catch (error) {
            logger.debug(`[zcode-attach] ${error instanceof Error ? error.stack : String(error)}`)
            console.error(error instanceof Error ? error.message : String(error))
            process.exitCode = 1
        }
    },
}