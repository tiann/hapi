import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** Only in case a killed hub's process id is in use again. */
const REWRITE_LIMIT_MS = 60 * 60_000

/** Holds the process id of a hub that rewrites its database before it listens, which can take minutes. */
export function databaseRewriteMarker(hapiHome: string): string {
    return join(hapiHome, 'hub.rewriting')
}

export function isDatabaseRewriting(hapiHome: string): boolean {
    const path = databaseRewriteMarker(hapiHome)
    try {
        process.kill(Number.parseInt(readFileSync(path, 'utf8'), 10), 0)
        return Date.now() - statSync(path).mtimeMs < REWRITE_LIMIT_MS
    } catch {
        return false
    }
}
