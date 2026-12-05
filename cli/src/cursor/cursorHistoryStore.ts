import { Database } from 'bun:sqlite'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

// Cursor ACP keeps each chat in <config>/acp-sessions/<id>/{store.db,meta.json}.
// Blobs are content-addressed (sha256 ids), so an old root is a stable checkpoint.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ROOT = /^[a-f0-9]{64}$/
const COPIED_META = ['mode', 'isRunEverything', 'approvalMode', 'lastUsedModel', 'currentPlanUri'] as const

function sessionsDir(): string {
    const config = process.env.CURSOR_CONFIG_DIR?.trim()
        || (process.env.XDG_CONFIG_HOME?.trim() ? join(process.env.XDG_CONFIG_HOME, 'cursor') : join(homedir(), '.cursor'))
    if (!isAbsolute(config)) throw new Error('Unsupported relative Cursor configuration directory')
    return join(config, 'acp-sessions')
}

function withStore<T>(cwd: string, sessionId: string, read: (db: Database, meta: Record<string, unknown>) => T): T {
    if (!UUID.test(sessionId)) throw new Error('Invalid Cursor session ID')
    const dir = join(sessionsDir(), sessionId)
    const sidecar = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'))
    if (sidecar?.schemaVersion !== 1 || sidecar.cwd !== cwd) throw new Error('Unsupported Cursor store or workspace mismatch')
    const db = new Database(join(dir, 'store.db'), { readonly: true })
    try {
        return db.transaction(() => {
            if (db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version !== 1) {
                throw new Error('Unsupported Cursor store version')
            }
            const row = db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = '0'").get()
            const meta = JSON.parse(Buffer.from(row?.value ?? '', 'hex').toString('utf8'))
            if (meta?.agentId !== sessionId) throw new Error('Cursor store identity mismatch')
            return read(db, meta)
        })()
    } finally {
        db.close()
    }
}

/** Current conversation root, or null for an unmaterialized or unsupported store. */
export function readCursorHistoryRoot(cwd: string, sessionId: string): string | null {
    try {
        return withStore(cwd, sessionId, (db, meta) => {
            const root = meta.latestRootBlobId
            return typeof root === 'string' && ROOT.test(root)
                && db.query('SELECT 1 FROM blobs WHERE id = ?').get(root) ? root : null
        })
    } catch {
        return null
    }
}

/** Copy the store into a new Cursor session whose conversation ends at `root` (default: current). */
export function forkCursorHistoryStore(cwd: string, sessionId: string, root?: string): string {
    const sessions = sessionsDir()
    const id = randomUUID()
    const staging = mkdtempSync(join(sessions, '.hapi-fork-'))
    try {
        withStore(cwd, sessionId, (source, meta) => {
            const forkRoot = root ?? meta.latestRootBlobId
            if (typeof forkRoot !== 'string' || !ROOT.test(forkRoot) || !source.query('SELECT 1 FROM blobs WHERE id = ?').get(forkRoot)) {
                throw new Error('Cursor checkpoint is missing from the native store')
            }
            const forkMeta: Record<string, unknown> = {
                agentId: id,
                name: `${typeof meta.name === 'string' && meta.name.trim() || 'New Agent'} (forked)`,
                createdAt: Date.now(),
                latestRootBlobId: forkRoot,
                blobEncryptionKey: randomBytes(32).toString('hex')
            }
            for (const key of COPIED_META) forkMeta[key] = meta[key]
            const dest = new Database(join(staging, 'store.db'), { create: true })
            try {
                dest.transaction(() => {
                    dest.exec('PRAGMA user_version = 1; CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)')
                    const insert = dest.prepare('INSERT INTO blobs (id, data) VALUES (?, ?)')
                    for (const blob of source.query<{ id: string; data: Uint8Array }, []>('SELECT id, data FROM blobs').iterate()) {
                        insert.run(blob.id, blob.data)
                    }
                    dest.prepare("INSERT INTO meta (key, value) VALUES ('0', ?)").run(Buffer.from(JSON.stringify(forkMeta)).toString('hex'))
                })()
            } finally {
                dest.close()
            }
            writeFileSync(join(staging, 'meta.json'), JSON.stringify({ schemaVersion: 1, cwd, title: forkMeta.name }), { mode: 0o600 })
        })
        renameSync(staging, join(sessions, id))
        return id
    } catch (error) {
        rmSync(staging, { recursive: true, force: true })
        throw error
    }
}
