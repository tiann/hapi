import { logger } from '@/ui/logger'
import { spawnWithTerminalGuard } from '@/utils/spawnWithTerminalGuard'
import { getAgentLaunchCommand } from '@/agent/agentLaunchCommand'
import type { GrokRuntime } from '@/agent/grokCliRuntime'
import type { PermissionMode } from './types'
import { assertSafeWindowsShellArg } from './utils/windowsShellArgs'

type GrokLocalOptions = {
    sessionId: string
    resume: boolean
    model?: string
    effort?: string
    permissionMode?: PermissionMode
    runtime?: GrokRuntime
}

export function buildGrokLocalArgs(opts: GrokLocalOptions): string[] {
    assertSafeWindowsShellArg(opts.sessionId, 'sessionId')
    if (opts.model) assertSafeWindowsShellArg(opts.model, 'model')
    if (opts.effort) assertSafeWindowsShellArg(opts.effort, 'effort')

    const args: string[] = []

    if (opts.resume) {
        args.push('--resume', opts.sessionId)
    } else {
        args.push('--session-id', opts.sessionId)
    }
    if (opts.model) {
        args.push('--model', opts.model)
    }
    if (opts.effort) {
        args.push(opts.runtime?.kind === 'unified' ? '--effort' : '--reasoning-effort', opts.effort)
    }
    if (opts.permissionMode && opts.permissionMode !== 'default') {
        if (opts.runtime?.kind === 'unified') {
            switch (opts.permissionMode) {
                case 'plan':
                    args.push('--plan')
                    break
                case 'bypassPermissions':
                    args.push('--always-approve')
                    break
                case 'auto':
                    throw new Error('Grok Auto permission mode is unavailable for unified Grok Build terminal sessions. Start with default permissions.')
            }
        } else {
            args.push('--permission-mode', opts.permissionMode)
        }
    }
    return args
}

export async function grokLocal(opts: GrokLocalOptions & {
    path: string
    abort: AbortSignal
}): Promise<void> {
    const args = buildGrokLocalArgs(opts)

    logger.debug(`[GrokLocal] Spawning grok with args: ${JSON.stringify(args)}`)

    const command = opts.runtime?.command ?? getAgentLaunchCommand('grok')
    await spawnWithTerminalGuard({
        command,
        args,
        cwd: opts.path,
        env: process.env,
        signal: opts.abort,
        shell: process.platform === 'win32',
        logLabel: 'GrokLocal',
        spawnName: command,
        installHint: 'Grok Build CLI (https://docs.x.ai/build/overview)',
        includeCause: true,
        logExit: true
    })
}
