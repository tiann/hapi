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
 * Config directories that can hold a chat for `home`: the one the launchers
 * use (see resolveCursorConfigDir), then the default `<home>/.cursor` for
 * chats written before a custom directory was set.
 */
export function cursorConfigDirCandidates(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string[] {
    const dirs = [resolveCursorConfigDir(env, home), join(home, '.cursor')]
    return dirs.filter((dir, index) => dirs.indexOf(dir) === index)
}
