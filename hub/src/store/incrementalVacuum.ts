import { Database } from 'bun:sqlite'
import {
    closeSync, existsSync, fsyncSync, openSync, realpathSync, renameSync, rmSync, statfsSync, statSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname } from 'node:path'

const AUTO_VACUUM_INCREMENTAL = 2

function pragma(db: Database, name: string): unknown {
    return Object.values(db.query(`PRAGMA ${name}`).get() as Record<string, unknown>)[0]
}

function fsyncPath(path: string, flags: string): void {
    const fd = openSync(path, flags)
    try {
        fsyncSync(fd)
    } finally {
        closeSync(fd)
    }
}

/** Never throws: a copy that cannot be removed now is removed at the next attempt. */
function removeCopy(copyPath: string): void {
    try {
        rmSync(copyPath, { force: true })
        rmSync(`${copyPath}-journal`, { force: true })
    } catch (error) {
        console.warn(`[Store] Could not remove ${copyPath}:`, error)
    }
}

function checkCopy(copyPath: string, userVersion: unknown): void {
    const copy = new Database(copyPath, { readonly: true })
    try {
        const check = pragma(copy, 'quick_check(1)')
        if (check !== 'ok') throw new Error(`The copy did not pass its check: ${check}`)
        if (pragma(copy, 'auto_vacuum') !== AUTO_VACUUM_INCREMENTAL || pragma(copy, 'user_version') !== userVersion) {
            throw new Error('Copy does not match the original')
        }
    } finally {
        copy.close(true)
    }
}

function formatMb(bytes: number): string {
    return `${Math.round(bytes / 1048576)} MB`
}

/**
 * Databases created before `auto_vacuum = INCREMENTAL` can never give free
 * pages back to the disk, and SQLite can only switch the mode by rewriting the
 * file. Do that once: copy into a new file, check it, rename it over the old
 * one. A kill at any point leaves either the old or the new file complete, and
 * any failure leaves the original in use.
 *
 * Windows cannot replace a file that is still open, and closing it first would
 * let another process write to it in between. There SQLite rewrites the file
 * in place under the same lock, and its journal undoes an interrupted rewrite.
 *
 * Only for the hub's own startup, before it opens its `Store`.
 */
export function convertToIncrementalVacuum(dbPath: string): void {
    if (dbPath.startsWith('file:') || !existsSync(dbPath) || statSync(dbPath).size === 0) return
    let db: Database | null = null
    let copyPath: string | null = null
    const inPlace = process.platform === 'win32'
    try {
        const path = realpathSync(dbPath)
        const { ino } = statSync(path)
        db = new Database(path, { readwrite: true })
        if (pragma(db, 'auto_vacuum') === AUTO_VACUUM_INCREMENTAL) {
            // Left by a kill right after a rewrite in place.
            removeCopy(`${path}.vacuum`)
            return
        }

        // From here on every lock is kept, so nobody else can replace the file
        // any more. Another hub may have done that since we opened it.
        db.exec('PRAGMA locking_mode = EXCLUSIVE')
        pragma(db, 'schema_version')
        if (statSync(path).ino !== ino) throw new Error('Another hub has just rewritten the database')

        // Leaving WAL mode writes the WAL back, and fails while any other
        // process has the database open. The exclusive lock then keeps others
        // from even reading.
        pragma(db, 'journal_mode = DELETE')
        db.exec('BEGIN EXCLUSIVE; COMMIT')
        if (!inPlace) {
            // None of the old file's companions may end up next to the new one.
            // SQLite keeps its finished journal while locks are kept, and on macOS
            // also the WAL. All rows are in the main file by now, and nothing below
            // writes.
            if (pragma(db, 'journal_mode = MEMORY') !== 'memory') throw new Error('Could not leave WAL mode')
            for (const suffix of ['-journal', '-wal', '-shm']) rmSync(`${path}${suffix}`, { force: true })
        }

        copyPath = `${path}.vacuum`
        removeCopy(copyPath)
        const pageSize = Number(pragma(db, 'page_size'))
        const liveBytes = (Number(pragma(db, 'page_count')) - Number(pragma(db, 'freelist_count'))) * pageSize
        // In place needs a journal beside the database and a copy in the temp
        // directory, which may be on the same drive.
        const neededBytes = liveBytes * (inPlace ? 2.2 : 1.1)
        const freeBytes = (inPlace ? [dirname(path), tmpdir()] : [dirname(path)]).map((dir) => {
            const disk = statfsSync(dir)
            return disk.bavail * disk.bsize
        })
        if (Math.min(...freeBytes) < neededBytes) {
            console.warn(`[Store] Not enough free disk to make the database shrinkable (needs ${formatMb(neededBytes)}); trying again at the next start.`)
            return
        }

        const oldBytes = statSync(path).size
        const startedAt = Date.now()
        console.log(`[Store] Rewriting the database once so that deleted data frees disk space (${formatMb(liveBytes)}). This can take a few minutes...`)
        // In place it stays empty and only tells a waiting CLI about the rewrite.
        writeFileSync(copyPath, '', { mode: 0o600 })
        db.exec('PRAGMA auto_vacuum = INCREMENTAL')
        if (inPlace) {
            db.exec('VACUUM')
        } else {
            db.exec(`VACUUM INTO '${copyPath.replaceAll("'", "''")}'`)
            checkCopy(copyPath, pragma(db, 'user_version'))
            fsyncPath(copyPath, 'r+')
            renameSync(copyPath, path)
            fsyncPath(dirname(path), 'r')
        }
        console.log(`[Store] Database rewritten in ${Math.round((Date.now() - startedAt) / 1000)} s: ${formatMb(oldBytes)} -> ${formatMb(statSync(path).size)}`)
    } catch (error) {
        console.warn('[Store] Could not make the database shrinkable; continuing:', error)
    } finally {
        // Before the lock goes, or this could be another hub's copy.
        if (copyPath) removeCopy(copyPath)
        // Not a lazy close: a connection waiting for GC would keep its lock.
        db?.close(true)
    }
}
