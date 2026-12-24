import chalk from 'chalk'
import { initializeToken } from '@/ui/tokenInit'
import { PingPeerError, assertPeerToolsEnabled, exitCodeForPingPeerError } from '@/modules/pingPeer/pingPeer'
import { controlSession, type SessionAction } from '@/modules/sessionControl/sessionControl'
import type { CommandDefinition } from './types'

type Spec = {
    summary: string
    args: string
    notes: string[]
    /** Reads the arguments after the session id; null when they do not fit. */
    parse: (args: string[]) => SessionAction | null
}

const REQUEST_NOTE = '`hapi inspect-peer <session>` lists the pending requests and their ids.'

const SPECS: Record<SessionAction['type'], Spec> = {
    archive: {
        summary: 'Stop a session and keep its history',
        args: '',
        notes: [],
        parse: (args) => args.length === 0 ? { type: 'archive' } : null
    },
    delete: {
        summary: 'Permanently delete an inactive session and its history',
        args: '',
        notes: ['Archive a running session first.'],
        parse: (args) => args.length === 0 ? { type: 'delete' } : null
    },
    rename: {
        summary: 'Change the title of a session',
        args: ' <title>',
        notes: [],
        parse: (args) => {
            const name = args.join(' ').trim()
            return name ? { type: 'rename', name } : null
        }
    },
    'set-model': {
        summary: 'Change the model of a running session',
        args: ' <model> [effort]',
        notes: [
            'Pi models are provider/model. For Cursor, pick the model variant with the effort.',
            'Claude and Antigravity can change the effort in the same step, for a model that',
            'does not offer the current one.'
        ],
        parse: ([model, effort, ...rest]) => model && rest.length === 0 ? { type: 'set-model', model, effort } : null
    },
    'set-effort': {
        summary: 'Change the reasoning effort of a running session',
        args: ' <effort>',
        notes: [
            'The levels depend on the agent and model.',
            'Cursor has no separate effort: use set-model with the model variant.'
        ],
        parse: ([effort, ...rest]) => effort && rest.length === 0 ? { type: 'set-effort', effort } : null
    },
    approve: {
        summary: 'Approve a pending permission request of a session',
        args: ' <request-id>',
        notes: [REQUEST_NOTE],
        parse: ([requestId, ...rest]) => requestId && rest.length === 0 ? { type: 'approve', requestId } : null
    },
    deny: {
        summary: 'Deny a pending permission request of a session',
        args: ' <request-id>',
        notes: [REQUEST_NOTE],
        parse: ([requestId, ...rest]) => requestId && rest.length === 0 ? { type: 'deny', requestId } : null
    }
}

async function runSessionControl(type: SessionAction['type'], args: string[]): Promise<void> {
    const spec = SPECS[type]
    const usage = `hapi ${type} <session>${spec.args}`
    // Titles and request ids may start with a dash.
    const literal = type === 'rename' || ((type === 'approve' || type === 'deny') && args[1] !== '--help' && args[1] !== '-h')
    const flags = literal ? args.slice(0, 1) : args
    if (flags.includes('--help') || flags.includes('-h')) {
        console.log(`
${chalk.bold(`hapi ${type}`)} - ${spec.summary}

${chalk.bold('Usage:')}
  ${usage}

${chalk.bold('Notes:')}
${['<session> is an id or a unique id prefix.', ...spec.notes].map((note) => `  ${note}`).join('\n')}
`)
        return
    }
    const flag = flags.find((arg) => arg.startsWith('-'))
    if (flag) throw new PingPeerError('bad_args', `unexpected flag: ${flag}`)
    const [session, ...rest] = args
    const action = session ? spec.parse(rest) : null
    if (!action) throw new PingPeerError('bad_args', `usage: ${usage}`)

    // Before the token prompt, as in search-peers.
    assertPeerToolsEnabled()
    await initializeToken()
    const { sessionId, name } = await controlSession(session!, action)
    console.log(chalk.green(`hapi ${type}: OK - ${sessionId} (${name})`))
}

export function sessionControlCommand(type: SessionAction['type']): CommandDefinition {
    return {
        name: type,
        requiresRuntimeAssets: false,
        run: async ({ commandArgs }) => {
            try {
                await runSessionControl(type, commandArgs)
            } catch (error) {
                console.error(chalk.red(`hapi ${type}:`), error instanceof Error ? error.message : 'Unknown error')
                process.exit(error instanceof PingPeerError ? exitCodeForPingPeerError(error) : 1)
            }
        }
    }
}
