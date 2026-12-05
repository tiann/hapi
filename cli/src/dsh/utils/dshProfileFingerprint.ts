import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Files inside the DSH profile directory whose CONTENT decides what a dsh
 * process loads when it starts: the plugin manifest (package.json), the
 * cordis patch overlay (plugin rows, model tables, gateway routes, skill
 * rows) and the pnpm lockfile. The home-level overlay under $DSH_HOME is
 * composed after them and counts as well.
 *
 * `dsh --profile acp` runs with live reload disabled — the ACP bundle turns
 * HMR off, and dsh's own docs say "Disabling or omitting HMR applies changes
 * on restart" — so a running session notices a change to these files only
 * when its process starts again. The launcher takes this fingerprint right
 * before it starts a child and compares it right before it dispatches a
 * message; a difference means the child must be replaced first.
 *
 * Only content counts: a file that is merely touched or rewritten
 * byte-for-byte (a sync tool, a checkout) compares equal, and files that are
 * absent from start to finish compare equal too. The bytes are hashed on
 * every read — the fingerprint is taken before each child starts and again
 * before each message, not polled — and no size/mtime shortcut stands in
 * front of it: that would miss a same-size edit made within the
 * filesystem's timestamp resolution.
 */
export const DSH_PROFILE_TRACKED_FILES = ['package.json', 'cordis.patch.yml', 'pnpm-lock.yaml'] as const

/**
 * The home-level user patch layer dsh composes after the profile's own
 * (`$DSH_HOME/cordis.patch.yml`, machine-local preferences). $DSH_HOME
 * defaults to `~/.dsh`.
 */
export function resolveDshHomePatchPath(
    env: NodeJS.ProcessEnv = process.env,
    home: string = homedir()
): string {
    return join(env.DSH_HOME?.trim() || join(home, '.dsh'), 'cordis.patch.yml')
}

/**
 * Resolve the DSH profile directory the ACP child boots from. Defaults to
 * `~/.dsh/profiles/acp` (the profile the official CLI boots via
 * `--profile acp`); `HAPI_DSH_PROFILE_DIR` overrides it for custom
 * HAPI_DSH_ACP_COMMAND wrappers with their own layout.
 */
export function resolveDshProfileDir(
    env: NodeJS.ProcessEnv = process.env,
    home: string = homedir()
): string {
    const override = env.HAPI_DSH_PROFILE_DIR?.trim()
    if (override) return override
    return join(home, '.dsh', 'profiles', 'acp')
}

/** sha256 of the file's bytes; null when it is missing or cannot be read. */
export async function fileFingerprint(path: string): Promise<string | null> {
    try {
        return createHash('sha256').update(await readFile(path)).digest('hex')
    } catch {
        return null
    }
}

/** One fingerprint for the whole tracked set. A file that is missing or
 * unreadable is part of the value (`<missing>`), so present → absent is a
 * change and a file missing from start to finish is not. */
export async function readDshProfileFingerprint(
    profileDir: string,
    homePatchPath: string,
    read: (path: string) => Promise<string | null> = fileFingerprint
): Promise<string> {
    const parts: string[] = []
    for (const file of DSH_PROFILE_TRACKED_FILES) {
        parts.push(`${file}=${(await read(join(profileDir, file))) ?? '<missing>'}`)
    }
    parts.push(`home/${(await read(homePatchPath)) ?? '<missing>'}`)
    return createHash('sha256').update(parts.join('\n')).digest('hex')
}
