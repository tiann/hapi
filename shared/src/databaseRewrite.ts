import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** Only in case a killed hub's process id is in use again. */
const REWRITE_LIMIT_MS = 60 * 60_000

/** Holds the process id of a hub that rewrites its database before it listens, which can take minutes. */
export function databaseRewriteMarker(hapiHome: string): string {
    return join(hapiHome, 'hub.rewriting')
}

/** The process id of the hub that is rewriting its database now, or null. */
export function getRewritingHubPid(hapiHome: string): number | null {
    const path = databaseRewriteMarker(hapiHome)
    try {
        if (Date.now() - statSync(path).mtimeMs >= REWRITE_LIMIT_MS) return null
        const pid = Number.parseInt(readFileSync(path, 'utf8'), 10)
        try {
            process.kill(pid, 0)
        } catch (error) {
            // Alive, but another user's.
            if ((error as NodeJS.ErrnoException).code !== 'EPERM') return null
        }
        return pid
    } catch {
        return null
    }
}
