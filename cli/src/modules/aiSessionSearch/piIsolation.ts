import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { getAgentLaunchCommand, resolveExecutable } from '@/agent/agentLaunchCommand'

/**
 * Flags the Pi ranker runs with. The settings model list is probed with the
 * same flags, so it only offers models the ranker can load.
 */
export const PI_AI_SEARCH_ISOLATION_ARGS = [
    '--no-session',
    '--no-tools',
    '--no-extensions',
    '--no-skills',
    '--no-prompt-templates',
    '--no-themes',
    '--no-context-files'
] as const

/**
 * Absolute path of the Pi executable, or null when it is not installed. PATH
 * entries may be relative, and isolated Pi processes start in another directory.
 */
export function resolvePiExecutablePath(env: NodeJS.ProcessEnv = process.env): string | null {
    const command = resolveExecutable(getAgentLaunchCommand('pi', env), {
        pathValue: env.PATH,
        pathExt: env.PATHEXT
    })
    return command && resolve(command)
}

/** An empty working directory, so no project settings or files are picked up. */
export async function createAiSearchWorkspace(): Promise<{ cwd: string; cleanup: () => Promise<void> }> {
    const cwd = await mkdtemp(join(tmpdir(), 'hapi-ai-search-'))
    return {
        cwd,
        cleanup: async () => {
            await rm(cwd, { recursive: true, force: true }).catch(() => {})
        }
    }
}
