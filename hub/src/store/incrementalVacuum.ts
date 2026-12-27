import { Database } from 'bun:sqlite'
import { existsSync, realpathSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { databaseRewriteMarker, getRewritingHubPid } from '@hapi/protocol/databaseRewrite'

const AUTO_VACUUM_INCREMENTAL = 2

function pragma(db: Database, name: string): unknown {
    return Object.values(db.query(`PRAGMA ${name}`).get() as Record<string, unknown>)[0]
}

/** Never throws, so that it cannot keep the hub from starting. */
function removeMarker(path: string): void {
    try {
        rmSync(path, { force: true })
    } catch (error) {
        console.warn(`[Store] Could not remove ${path}:`, error)
    }
}

function formatMb(bytes: number): string {
    return `${Math.round(bytes / 1048576)} MB`
}

/**
 * Databases created before `auto_vacuum = INCREMENTAL` can never give free
 * pages back to the disk, and SQLite can only switch the mode by rewriting the
 * file. Do that once, in place: every process keeps using the same file and
 * locks, and SQLite's journal undoes a rewrite that failed or was killed.
 * Swapping in a new file would need less disk, but another hub that has the old
 * one open could then apply its journal or WAL to the wrong file.
 *
 * Only for the hub's own startup, before it opens its `Store`.
 */
export function convertToIncrementalVacuum(dbPath: string, hapiHome: string): void {
    if (dbPath.startsWith('file:') || !existsSync(dbPath) || statSync(dbPath).size === 0) return
    let db: Database | null = null
    let markerPath: string | null = null
    try {
        // Tells the CLI to keep waiting (cli/src/utils/autoStartServer.ts). First,
        // as undoing a killed rewrite or writing back a large WAL is slow too.
        // Our own id is from a killed hub: in a container they repeat.
        if ([null, process.pid].includes(getRewritingHubPid(hapiHome))) {
            markerPath = databaseRewriteMarker(hapiHome)
            writeFileSync(markerPath, String(process.pid))
        }

        const path = realpathSync(dbPath)
        db = new Database(path, { readwrite: true })
        if (pragma(db, 'auto_vacuum') === AUTO_VACUUM_INCREMENTAL) return

        // Leaving WAL mode writes the WAL back, and fails while any other
        // process has the database open. The exclusive lock then keeps others
        // from even reading until we close.
        db.exec('PRAGMA locking_mode = EXCLUSIVE')
        if (pragma(db, 'journal_mode = DELETE') !== 'delete') throw new Error('Could not leave WAL mode')
        db.exec('BEGIN EXCLUSIVE; COMMIT')
        // On macOS SQLite keeps the WAL file. Its rows are in the main file by
        // now, and it would be applied to the rewritten one.
        for (const suffix of ['-wal', '-shm']) rmSync(`${path}${suffix}`, { force: true })

        const liveBytes = (Number(pragma(db, 'page_count')) - Number(pragma(db, 'freelist_count'))) * Number(pragma(db, 'page_size'))
        // A temporary copy and the journal.
        const neededBytes = liveBytes * 2.2
        const disk = statfsSync(dirname(path))
        if (disk.bavail * disk.bsize < neededBytes) {
            console.warn(`[Store] Not enough free disk to make the database shrinkable (needs ${formatMb(neededBytes)}); trying again at the next start.`)
            return
        }

        const oldBytes = statSync(path).size
        const startedAt = Date.now()
        console.log(`[Store] Rewriting the database once so that deleted data frees disk space (${formatMb(liveBytes)}). This can take a few minutes...`)
        // Not in the system's temp directory, which may be small or in memory.
        db.exec(`PRAGMA temp_store_directory = '${dirname(path).replaceAll("'", "''")}'`)
        try {
            db.exec('PRAGMA auto_vacuum = INCREMENTAL')
            db.exec('VACUUM')
        } finally {
            // It applies to the whole process.
            db.exec("PRAGMA temp_store_directory = ''")
        }
        console.log(`[Store] Database rewritten in ${Math.round((Date.now() - startedAt) / 1000)} s: ${formatMb(oldBytes)} -> ${formatMb(statSync(path).size)}`)
    } catch (error) {
        console.warn('[Store] Could not make the database shrinkable; continuing:', error)
    } finally {
        if (markerPath) removeMarker(markerPath)
        // Not a lazy close: a connection waiting for GC would keep its lock.
        db?.close(true)
    }
}
