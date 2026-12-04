import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * Same lookup order as the Cursor CLI's config directory, as an absolute
 * path: a relative CURSOR_CONFIG_DIR or XDG_CONFIG_HOME is resolved against
 * `cwd` (the directory Cursor is launched from), so the recorded value means
 * the same directory to a runner started elsewhere.
 */
export function resolveCursorConfigDir(
    env: NodeJS.ProcessEnv = process.env,
    home: string = homedir(),
    cwd: string = process.cwd()
): string {
    const explicit = env.CURSOR_CONFIG_DIR?.trim()
    if (explicit) return resolve(cwd, explicit)
    const xdg = env.XDG_CONFIG_HOME?.trim()
    if (xdg) return resolve(cwd, xdg, 'cursor')
    return resolve(cwd, home, '.cursor')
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
    const trimmed = recorded?.trim()
    const dirs = [trimmed ? resolve(trimmed) : null, resolveCursorConfigDir(env, home), join(home, '.cursor')]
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
    home: string = homedir(),
    cwd: string = process.cwd()
): { configDir: string; overridden: string | null } {
    const trimmed = recorded?.trim()
    const current = resolveCursorConfigDir(env, home, cwd)
    if (!trimmed) {
        // Hand `agent` the same absolute directory that gets recorded.
        if (env.CURSOR_CONFIG_DIR?.trim()) env.CURSOR_CONFIG_DIR = current
        return { configDir: current, overridden: null }
    }
    // Values recorded before paths were made absolute are resolved here too.
    const pinned = resolve(cwd, trimmed)
    env.CURSOR_CONFIG_DIR = pinned
    return { configDir: pinned, overridden: current !== pinned ? current : null }
}
