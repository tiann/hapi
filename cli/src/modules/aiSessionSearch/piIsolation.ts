import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
