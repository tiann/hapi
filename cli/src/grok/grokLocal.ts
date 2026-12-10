import { logger } from '@/ui/logger'
import { spawnWithTerminalGuard } from '@/utils/spawnWithTerminalGuard'
import { needsWindowsShell, resolveGrokLaunchCommand } from '@/agent/grokCommand'
import type { PermissionMode } from './types'
import { assertSafeWindowsShellArg } from './utils/windowsShellArgs'

type GrokLocalOptions = {
    sessionId: string
    resume: boolean
    model?: string
    effort?: string
    permissionMode?: PermissionMode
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
        args.push('--reasoning-effort', opts.effort)
    }
    if (opts.permissionMode && opts.permissionMode !== 'default') {
        args.push('--permission-mode', opts.permissionMode)
    }
    return args
}

export async function grokLocal(opts: GrokLocalOptions & {
    command?: string
    path: string
    abort: AbortSignal
}): Promise<void> {
    const args = buildGrokLocalArgs(opts)

    const command = resolveGrokLaunchCommand(opts.command)

    logger.debug(`[GrokLocal] Spawning grok with args: ${JSON.stringify(args)}`)

    await spawnWithTerminalGuard({
        command,
        args,
        cwd: opts.path,
        env: process.env,
        signal: opts.abort,
        shell: needsWindowsShell(command),
        logLabel: 'GrokLocal',
        spawnName: 'grok',
        installHint: 'Grok Build CLI (https://docs.x.ai/build/overview)',
        includeCause: true,
        logExit: true
    })
}
