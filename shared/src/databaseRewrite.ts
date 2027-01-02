import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** Each hub publishes its own record: concurrent starts cannot clear one another's. */
export function databaseRewriteMarker(home: string, port: number, pid: number): string {
    return join(home, `hub.rewriting.${port}.${pid}`)
}

/** Only local listeners publish markers. Ignore dead owners and bound PID reuse. */
export function isHubStarting(home: string, port: number, owner?: number): boolean {
    const prefix = `hub.rewriting.${port}.`
    try {
        return readdirSync(home).some(name => {
            if (!name.startsWith(prefix)) return false
            const pid = Number(name.slice(prefix.length))
            if (!Number.isSafeInteger(pid) || pid <= 0 || (owner !== undefined && owner !== pid)) return false
            try {
                if (Date.now() - statSync(join(home, name)).mtimeMs >= 60 * 60_000) return false
                process.kill(pid, 0)
                return true
            } catch (error) {
                return (error as NodeJS.ErrnoException).code === 'EPERM'
            }
        })
    } catch {
        return false
    }
}
