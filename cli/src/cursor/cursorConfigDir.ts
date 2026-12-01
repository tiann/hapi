import { homedir } from 'node:os'
import { join } from 'node:path'

/** Same lookup order as the Cursor CLI's config directory. */
export function resolveCursorConfigDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
    const explicit = env.CURSOR_CONFIG_DIR?.trim()
    if (explicit) return explicit
    const xdg = env.XDG_CONFIG_HOME?.trim()
    if (xdg) return join(xdg, 'cursor')
    return join(home, '.cursor')
}

/**
 * Config directories that can hold a chat for `home`: the one recorded for
 * the session (if any), the one this process resolves (see
 * resolveCursorConfigDir), then the default `<home>/.cursor` for chats
 * written before a custom directory was set.
 */
export function cursorConfigDirCandidates(
    env: NodeJS.ProcessEnv = process.env,
    home: string = homedir(),
    recorded?: string
): string[] {
    const dirs = [recorded?.trim() || null, resolveCursorConfigDir(env, home), join(home, '.cursor')]
        .filter((dir): dir is string => Boolean(dir))
    return dirs.filter((dir, index) => dirs.indexOf(dir) === index)
}

/**
 * Pin this process to the Cursor config directory recorded for the session
 * (so the store copies, the `agent` processes and the runner's resume probe
 * all use the directory the chat was created in). Without a recorded value,
 * returns the directory this process resolves, for the caller to record.
 */
export function applySessionCursorConfigDir(
    recorded: string | undefined,
    env: NodeJS.ProcessEnv = process.env,
    home: string = homedir()
): { configDir: string; overridden: string | null } {
    const trimmed = recorded?.trim()
    if (!trimmed) {
        return { configDir: resolveCursorConfigDir(env, home), overridden: null }
    }
    const current = resolveCursorConfigDir(env, home)
    env.CURSOR_CONFIG_DIR = trimmed
    return { configDir: trimmed, overridden: current !== trimmed ? current : null }
}
