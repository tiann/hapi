import { execFileSync } from 'node:child_process'
import type { Metadata } from '@/api/types'
import { resolveExecutable } from './agentLaunchCommand'

export type GrokCommandAlias = NonNullable<Metadata['grokCommand']>

function isUnifiedGrokCli(command: string, env: NodeJS.ProcessEnv): boolean {
    if (!resolveExecutable(command, { pathValue: env.PATH, pathExt: env.PATHEXT })) return false
    try {
        const version = execFileSync(command, ['--version'], {
            env,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            shell: process.platform === 'win32',
            windowsHide: true,
            timeout: 2_000,
            killSignal: 'SIGKILL'
        })
        return /^grok\s+2\./i.test(version.trimStart())
    } catch {
        return false
    }
}

/**
 * Unified Grok Build upgraded in place over Cursor may only be reachable as
 * `agent` or `cursor-agent`. For new chats only: existing chats stay on the
 * command they were created with. `undefined` means plain `grok`.
 */
export function resolveNewGrokAlias(env: NodeJS.ProcessEnv = process.env): GrokCommandAlias | undefined {
    if (isUnifiedGrokCli('grok', env)) return undefined
    return (['agent', 'cursor-agent'] as const).find(command => isUnifiedGrokCli(command, env))
}
