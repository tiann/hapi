import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
    cursorAcpStorePath,
    cursorTerminalChatDirExists,
    cursorTerminalStoreExists,
    cursorTerminalStorePath,
    resolveCursorConfigDir,
    syncCursorChatStore,
    syncCursorChatToAcp,
    resetCursorNewSessionIdProbeForTests,
    supportsCursorNewSessionId,
    syncCursorChatToTerminal,
    type CursorProbeSpawn
} from './cursorChatStores'

const roots: string[] = []
const CHAT_ID = '5f0c8a3e-2b1d-4c7e-9a10-3e2f1d0c9b8a'

function makeRoot(): string {
    const root = join(tmpdir(), `hapi-cursor-chat-stores-${randomUUID()}`)
    roots.push(root)
    mkdirSync(root, { recursive: true })
    return root
}

function writeStore(path: string, content: string, mtimeSeconds: number): void {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
    utimesSync(path, mtimeSeconds, mtimeSeconds)
}

const noCheckpoint = { checkpoint: vi.fn(), checkpointRetryMs: 0 }

afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
    vi.clearAllMocks()
})

describe('Cursor chat store paths', () => {
    it('resolves the config dir like the Cursor CLI', () => {
        expect(resolveCursorConfigDir({ CURSOR_CONFIG_DIR: '/cfg', XDG_CONFIG_HOME: '/xdg' }, '/home/u')).toBe('/cfg')
        expect(resolveCursorConfigDir({ XDG_CONFIG_HOME: '/xdg' }, '/home/u')).toBe(join('/xdg', 'cursor'))
        expect(resolveCursorConfigDir({}, '/home/u')).toBe(join('/home/u', '.cursor'))
    })

    it('keys terminal chats by the md5 of the resolved workspace path', () => {
        const hash = createHash('md5').update(resolve('/work/project')).digest('hex')
        expect(cursorTerminalStorePath('/cfg', '/work/project/', CHAT_ID))
            .toBe(join('/cfg', 'chats', hash, CHAT_ID, 'store.db'))
        expect(cursorAcpStorePath('/cfg', CHAT_ID)).toBe(join('/cfg', 'acp-sessions', CHAT_ID, 'store.db'))
    })
})

describe('syncCursorChatStore', () => {
    it('reports no-source without touching the target', async () => {
        const root = makeRoot()
        const target = join(root, 'target', 'store.db')
        await expect(syncCursorChatStore({
            sourceStorePath: join(root, 'missing', 'store.db'),
            targetStorePath: target,
            deps: noCheckpoint
        })).resolves.toEqual({ kind: 'no-source' })
        expect(existsSync(target)).toBe(false)
        expect(noCheckpoint.checkpoint).not.toHaveBeenCalled()
    })

    it.skipIf(process.getuid?.() === 0)('fails, without touching an older target, when the source cannot be inspected (EACCES)', async () => {
        const root = makeRoot()
        const source = join(root, 'source', 'store.db')
        const target = join(root, 'target', 'store.db')
        writeStore(source, 'newer terminal turns', 1_700_000_500)
        writeStore(target, 'older acp chat', 1_700_000_000)
        chmodSync(dirname(source), 0o000)
        try {
            const result = await syncCursorChatStore({ sourceStorePath: source, targetStorePath: target, deps: noCheckpoint })
            expect(result).toEqual({ kind: 'failed', message: expect.stringContaining('EACCES') })
        } finally {
            chmodSync(dirname(source), 0o700)
        }
        expect(readFileSync(target, 'utf8')).toBe('older acp chat')
        expect(noCheckpoint.checkpoint).not.toHaveBeenCalled()
    })

    it('fails when a WAL or the target cannot be inspected, and treats only ENOENT as absent', async () => {
        const root = makeRoot()
        const source = join(root, 'source', 'store.db')
        const target = join(root, 'target', 'store.db')
        writeStore(source, 'newer', 1_700_000_500)
        writeStore(target, 'older', 1_700_000_000)
        for (const failing of [`${source}-wal`, target, `${target}-wal`]) {
            const stat = vi.fn((path: string) => {
                if (path === failing) throw Object.assign(new Error(`EIO: i/o error, stat '${path}'`), { code: 'EIO' })
                return statSync(path)
            })
            const result = await syncCursorChatStore({
                sourceStorePath: source,
                targetStorePath: target,
                deps: { ...noCheckpoint, fs: { stat } }
            })
            expect(result).toEqual({ kind: 'failed', message: expect.stringContaining('EIO') })
            expect(readFileSync(target, 'utf8')).toBe('older')
        }
        expect(noCheckpoint.checkpoint).not.toHaveBeenCalled()
    })

    it.skipIf(process.getuid?.() === 0)('reports a failed ACP handoff for an unreadable terminal store', async () => {
        const root = makeRoot()
        const cwd = join(root, 'work')
        const terminal = cursorTerminalStorePath(root, cwd, CHAT_ID)
        const acp = cursorAcpStorePath(root, CHAT_ID)
        writeStore(terminal, 'newer terminal turns', 1_700_000_500)
        writeStore(acp, 'older acp chat', 1_700_000_000)
        chmodSync(dirname(terminal), 0o000)
        try {
            await expect(syncCursorChatToAcp({ chatId: CHAT_ID, cwd, configDir: root, deps: noCheckpoint }))
                .resolves.toMatchObject({ kind: 'failed' })
        } finally {
            chmodSync(dirname(terminal), 0o700)
        }
        expect(readFileSync(acp, 'utf8')).toBe('older acp chat')
    })

    it('checkpoints and copies into a missing target with the source mtime', async () => {
        const root = makeRoot()
        const source = join(root, 'source', 'store.db')
        const target = join(root, 'target', 'store.db')
        writeStore(source, 'terminal turns', 1_700_000_000)

        await expect(syncCursorChatStore({ sourceStorePath: source, targetStorePath: target, deps: noCheckpoint }))
            .resolves.toEqual({ kind: 'copied', firstImport: true })
        expect(noCheckpoint.checkpoint).toHaveBeenCalledWith(source)
        expect(readFileSync(target, 'utf8')).toBe('terminal turns')
        expect(statSync(target).mtimeMs).toBe(statSync(source).mtimeMs)
    })

    it('leaves an equally new target alone so repeated handoffs are no-ops', async () => {
        const root = makeRoot()
        const source = join(root, 'source', 'store.db')
        const target = join(root, 'target', 'store.db')
        writeStore(source, 'same', 1_700_000_000)
        writeStore(target, 'kept', 1_700_000_000)

        await expect(syncCursorChatStore({ sourceStorePath: source, targetStorePath: target, deps: noCheckpoint }))
            .resolves.toEqual({ kind: 'up-to-date' })
        expect(readFileSync(target, 'utf8')).toBe('kept')
    })

    it('never overwrites a newer target', async () => {
        const root = makeRoot()
        const source = join(root, 'source', 'store.db')
        const target = join(root, 'target', 'store.db')
        writeStore(source, 'older', 1_700_000_000)
        writeStore(target, 'newer phone turns', 1_700_000_500)

        await expect(syncCursorChatStore({ sourceStorePath: source, targetStorePath: target, deps: noCheckpoint }))
            .resolves.toEqual({ kind: 'up-to-date' })
        expect(readFileSync(target, 'utf8')).toBe('newer phone turns')
    })

    it('replaces an older target and keeps it, with its WAL/SHM, as .hapi-bak', async () => {
        const root = makeRoot()
        const source = join(root, 'source', 'store.db')
        const target = join(root, 'target', 'store.db')
        writeStore(source, 'newer', 1_700_000_500)
        writeStore(target, 'older', 1_700_000_000)
        writeStore(`${target}-wal`, 'stale wal', 1_700_000_000)
        writeStore(`${target}-shm`, 'stale shm', 1_700_000_000)

        await expect(syncCursorChatStore({ sourceStorePath: source, targetStorePath: target, deps: noCheckpoint }))
            .resolves.toEqual({ kind: 'copied', firstImport: false })
        expect(readFileSync(target, 'utf8')).toBe('newer')
        expect(existsSync(`${target}-wal`)).toBe(false)
        expect(existsSync(`${target}-shm`)).toBe(false)
        expect(readFileSync(`${target}.hapi-bak`, 'utf8')).toBe('older')
        expect(readFileSync(`${target}-wal.hapi-bak`, 'utf8')).toBe('stale wal')
        expect(readFileSync(`${target}-shm.hapi-bak`, 'utf8')).toBe('stale shm')
    })

    it('retries a busy checkpoint, then copies', async () => {
        const root = makeRoot()
        const source = join(root, 'source', 'store.db')
        const target = join(root, 'target', 'store.db')
        writeStore(source, 'turns', 1_700_000_000)
        const checkpoint = vi.fn()
            .mockImplementationOnce(() => { throw new Error('database is locked') })
            .mockImplementationOnce(() => undefined)

        await expect(syncCursorChatStore({
            sourceStorePath: source,
            targetStorePath: target,
            deps: { checkpoint, checkpointRetryMs: 0 }
        })).resolves.toEqual({ kind: 'copied', firstImport: true })
        expect(checkpoint).toHaveBeenCalledTimes(2)
    })

    it('does not copy a store whose WAL could not be checkpointed', async () => {
        const root = makeRoot()
        const source = join(root, 'source', 'store.db')
        const target = join(root, 'target', 'store.db')
        writeStore(source, 'half written', 1_700_000_500)
        writeStore(target, 'older', 1_700_000_000)
        const checkpoint = vi.fn(() => { throw new Error('database is locked') })

        const result = await syncCursorChatStore({
            sourceStorePath: source,
            targetStorePath: target,
            deps: { checkpoint, checkpointAttempts: 3, checkpointRetryMs: 0 }
        })
        expect(result).toEqual({ kind: 'failed', message: expect.stringContaining('database is locked') })
        expect(checkpoint).toHaveBeenCalledTimes(3)
        expect(readFileSync(target, 'utf8')).toBe('older')
    })

    it('decides freshness before the checkpoint rewrites the source', async () => {
        const root = makeRoot()
        const source = join(root, 'source', 'store.db')
        const target = join(root, 'target', 'store.db')
        writeStore(source, 'older', 1_700_000_000)
        writeStore(target, 'newer phone turns', 1_700_000_500)
        // A checkpoint bumps the source mtime; it must not make the source look newer.
        const checkpoint = vi.fn((path: string) => utimesSync(path, 1_700_000_900, 1_700_000_900))

        await expect(syncCursorChatStore({ sourceStorePath: source, targetStorePath: target, deps: { checkpoint } }))
            .resolves.toEqual({ kind: 'up-to-date' })
        expect(checkpoint).not.toHaveBeenCalled()
        expect(readFileSync(target, 'utf8')).toBe('newer phone turns')
    })

    it('keeps a target whose WAL holds newer writes than the source', async () => {
        const root = makeRoot()
        const source = join(root, 'source', 'store.db')
        const target = join(root, 'target', 'store.db')
        writeStore(source, 'source', 1_700_000_500)
        writeStore(target, 'old main file', 1_700_000_000)
        writeStore(`${target}-wal`, 'uncheckpointed turns', 1_700_000_900)

        await expect(syncCursorChatStore({ sourceStorePath: source, targetStorePath: target, deps: noCheckpoint }))
            .resolves.toEqual({ kind: 'up-to-date' })
        expect(noCheckpoint.checkpoint).not.toHaveBeenCalled()
        expect(readFileSync(`${target}-wal`, 'utf8')).toBe('uncheckpointed turns')
    })

    it('counts the source WAL as a write and ignores an empty WAL', async () => {
        const root = makeRoot()
        const source = join(root, 'source', 'store.db')
        const target = join(root, 'target', 'store.db')
        writeStore(source, 'source main', 1_700_000_000)
        writeStore(`${source}-wal`, 'new terminal turns', 1_700_000_900)
        writeStore(target, 'target', 1_700_000_500)
        writeStore(`${target}-wal`, '', 1_700_001_000)

        await expect(syncCursorChatStore({ sourceStorePath: source, targetStorePath: target, deps: noCheckpoint }))
            .resolves.toEqual({ kind: 'copied', firstImport: false })
        expect(noCheckpoint.checkpoint).toHaveBeenCalledWith(source)
    })

    it('leaves the live store and older backups alone when staging the copy fails', async () => {
        const root = makeRoot()
        const source = join(root, 'source', 'store.db')
        const target = join(root, 'target', 'store.db')
        writeStore(source, 'newer', 1_700_000_500)
        writeStore(target, 'live chat', 1_700_000_000)
        writeStore(`${target}-wal`, 'live wal', 1_700_000_100)
        writeStore(`${target}-shm`, 'live shm', 1_700_000_100)
        writeFileSync(`${target}.hapi-bak`, 'previous backup')
        const copyFile = vi.fn(() => {
            throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
        })

        const result = await syncCursorChatStore({
            sourceStorePath: source,
            targetStorePath: target,
            deps: { ...noCheckpoint, fs: { copyFile } }
        })
        expect(result).toEqual({ kind: 'failed', message: expect.stringContaining('ENOSPC') })
        expect(readFileSync(target, 'utf8')).toBe('live chat')
        expect(readFileSync(`${target}-wal`, 'utf8')).toBe('live wal')
        expect(readFileSync(`${target}-shm`, 'utf8')).toBe('live shm')
        expect(readFileSync(`${target}.hapi-bak`, 'utf8')).toBe('previous backup')
        expect(readdirSync(dirname(target)).sort()).toEqual(['store.db', 'store.db-shm', 'store.db-wal', 'store.db.hapi-bak'])
    })

    it('restores the live store and its WAL/SHM when the swap fails after they were set aside', async () => {
        const root = makeRoot()
        const source = join(root, 'source', 'store.db')
        const target = join(root, 'target', 'store.db')
        writeStore(source, 'newer', 1_700_000_500)
        writeStore(target, 'live chat', 1_700_000_000)
        writeStore(`${target}-wal`, 'live wal', 1_700_000_100)
        writeStore(`${target}-shm`, 'live shm', 1_700_000_100)
        writeFileSync(`${target}.hapi-bak`, 'previous backup')
        const realRename = renameSync
        const rename = vi.fn((from: string, to: string) => {
            if (from.includes('.hapi-tmp-') && to === target) {
                throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })
            }
            realRename(from, to)
        })

        const result = await syncCursorChatStore({
            sourceStorePath: source,
            targetStorePath: target,
            deps: { ...noCheckpoint, fs: { rename } }
        })
        expect(result).toEqual({ kind: 'failed', message: expect.stringContaining('kept the existing store') })
        expect(readFileSync(target, 'utf8')).toBe('live chat')
        expect(readFileSync(`${target}-wal`, 'utf8')).toBe('live wal')
        expect(readFileSync(`${target}-shm`, 'utf8')).toBe('live shm')
        expect(readFileSync(`${target}.hapi-bak`, 'utf8')).toBe('previous backup')
        expect(readdirSync(dirname(target)).sort()).toEqual(['store.db', 'store.db-shm', 'store.db-wal', 'store.db.hapi-bak'])
    })

    it('copies the old database aside when hard links are not available', async () => {
        const root = makeRoot()
        const source = join(root, 'source', 'store.db')
        const target = join(root, 'target', 'store.db')
        writeStore(source, 'newer', 1_700_000_500)
        writeStore(target, 'older', 1_700_000_000)
        const link = vi.fn(() => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) })

        await expect(syncCursorChatStore({
            sourceStorePath: source,
            targetStorePath: target,
            deps: { ...noCheckpoint, fs: { link } }
        })).resolves.toEqual({ kind: 'copied', firstImport: false })
        expect(link).toHaveBeenCalled()
        expect(readFileSync(target, 'utf8')).toBe('newer')
        expect(readFileSync(`${target}.hapi-bak`, 'utf8')).toBe('older')
        expect(readdirSync(dirname(target)).sort()).toEqual(['store.db', 'store.db.hapi-bak'])
    })

    it('replaces a stale backup set only once a new live database is in place', async () => {
        const root = makeRoot()
        const source = join(root, 'source', 'store.db')
        const target = join(root, 'target', 'store.db')
        writeStore(source, 'newer', 1_700_000_500)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(`${target}.hapi-bak`, 'only copy of an older chat')
        writeFileSync(`${target}-wal.hapi-bak`, 'its wal')

        // No live database: a first import must not delete the backups.
        await expect(syncCursorChatStore({ sourceStorePath: source, targetStorePath: target, deps: noCheckpoint }))
            .resolves.toEqual({ kind: 'copied', firstImport: true })
        expect(readFileSync(`${target}.hapi-bak`, 'utf8')).toBe('only copy of an older chat')
        expect(readFileSync(`${target}-wal.hapi-bak`, 'utf8')).toBe('its wal')
    })

    it('does not replace a WAL/SHM pair that has no database', async () => {
        const root = makeRoot()
        const source = join(root, 'source', 'store.db')
        const target = join(root, 'target', 'store.db')
        writeStore(source, 'newer', 1_700_000_500)
        writeStore(`${target}-wal`, 'orphan wal', 1_700_000_000)

        const result = await syncCursorChatStore({ sourceStorePath: source, targetStorePath: target, deps: noCheckpoint })
        expect(result).toEqual({ kind: 'failed', message: expect.stringContaining('no database') })
        expect(existsSync(target)).toBe(false)
        expect(readFileSync(`${target}-wal`, 'utf8')).toBe('orphan wal')
    })
})

// bun:sqlite only loads under Bun; the unit suite runs on node, so these run
// the real module and real WAL-mode databases in a `bun` subprocess (same
// approach as opencodeSessions.test.ts).
const WAL_SCENARIO = /* ts */ `
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, statSync, utimesSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Database } from 'bun:sqlite'
import { syncCursorChatStore } from './cursorChatStores'

const root = process.env.ROOT
const source = join(root, 'source', 'store.db')
const target = join(root, 'target', 'store.db')

// Write rows into a WAL-mode store and die without closing it, like Cursor
// exiting uncleanly: the rows stay in store.db-wal, not in store.db.
function writeCrashed(path, rows, keepInWal) {
    mkdirSync(dirname(path), { recursive: true })
    const script = [
        "import { Database } from 'bun:sqlite'",
        'const db = new Database(' + JSON.stringify(path) + ')',
        "db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, data TEXT)')",
        "db.exec('PRAGMA wal_checkpoint(TRUNCATE)')",
        'for (const [id, data] of ' + JSON.stringify(rows) + ') db.query("INSERT INTO blobs VALUES (?, ?)").run(id, data)',
        keepInWal ? "process.kill(process.pid, 'SIGKILL')" : 'db.close()'
    ].join('\\n')
    spawnSync('bun', ['-e', script], { stdio: 'ignore' })
}

function rows(path) {
    const db = new Database(path, { readonly: true })
    try {
        return db.query('SELECT id, data FROM blobs ORDER BY id').all().map((row) => row.id + '=' + row.data)
    } finally {
        db.close()
    }
}

function setTime(path, seconds) {
    utimesSync(path, seconds, seconds)
}

const scenario = process.env.SCENARIO
let output
if (scenario === 'target-wal-newer') {
    writeCrashed(source, [['1', 'terminal turn']], false)
    writeCrashed(target, [['1', 'old turn'], ['2', 'phone turn only in wal']], true)
    setTime(target, 1_700_000_000)
    setTime(source, 1_700_000_500)
    setTime(target + '-wal', 1_700_000_900)
    const walBefore = statSync(target + '-wal').size
    const result = await syncCursorChatStore({ sourceStorePath: source, targetStorePath: target })
    output = { result, walBefore, walAfter: statSync(target + '-wal').size, targetRows: rows(target), files: readdirSync(dirname(target)).sort() }
} else if (scenario === 'source-wal-copied') {
    writeCrashed(target, [['1', 'old turn']], false)
    writeCrashed(source, [['1', 'old turn'], ['2', 'terminal turn only in wal']], true)
    setTime(target, 1_700_000_000)
    setTime(source, 1_700_000_000)
    setTime(source + '-wal', 1_700_000_900)
    const result = await syncCursorChatStore({ sourceStorePath: source, targetStorePath: target })
    output = { result, targetRows: rows(target), backupRows: rows(target + '.hapi-bak'), files: readdirSync(dirname(target)).sort() }
}
console.log(JSON.stringify(output))
`

function runWalScenario(name: string): Record<string, unknown> {
    const root = makeRoot()
    const result = spawnSync('bun', ['-e', WAL_SCENARIO], {
        cwd: import.meta.dirname,
        env: { ...process.env, SCENARIO: name, ROOT: root },
        encoding: 'utf-8'
    })
    if (result.status !== 0) throw new Error(`bun scenario '${name}' failed:\n${result.stderr}`)
    const line = result.stdout.trim().split('\n').filter(Boolean).pop()
    return JSON.parse(line ?? '{}')
}

describe('syncCursorChatStore with real WAL-mode stores', () => {
    it('keeps a target whose uncheckpointed WAL is newer than the source', () => {
        const output = runWalScenario('target-wal-newer') as any
        expect(output.result).toEqual({ kind: 'up-to-date' })
        expect(output.walBefore).toBeGreaterThan(0)
        expect(output.walAfter).toBe(output.walBefore)
        expect(output.targetRows).toEqual(['1=old turn', '2=phone turn only in wal'])
        expect(output.files).not.toContain('store.db.hapi-bak')
    })

    it('checkpoints a source WAL and installs the complete copy', () => {
        const output = runWalScenario('source-wal-copied') as any
        expect(output.result).toEqual({ kind: 'copied', firstImport: false })
        expect(output.targetRows).toEqual(['1=old turn', '2=terminal turn only in wal'])
        expect(output.backupRows).toEqual(['1=old turn'])
        expect(output.files.filter((name: string) => name.includes('.hapi-tmp-') || name.includes('.hapi-prev-'))).toEqual([])
    })
})

describe('handoff directions', () => {
    it('copies the terminal store into acp-sessions before ACP load', async () => {
        const configDir = makeRoot()
        const terminal = cursorTerminalStorePath(configDir, '/work/project', CHAT_ID)
        writeStore(terminal, 'typed in terminal', 1_700_000_000)

        await expect(syncCursorChatToAcp({ chatId: CHAT_ID, cwd: '/work/project', configDir, deps: noCheckpoint }))
            .resolves.toEqual({ kind: 'copied', firstImport: true })
        expect(readFileSync(cursorAcpStorePath(configDir, CHAT_ID), 'utf8')).toBe('typed in terminal')
    })

    it('copies the ACP store into the terminal store before agent --resume', async () => {
        const configDir = makeRoot()
        writeStore(cursorAcpStorePath(configDir, CHAT_ID), 'typed on phone', 1_700_000_000)

        await expect(syncCursorChatToTerminal({ chatId: CHAT_ID, cwd: '/work/project', configDir, deps: noCheckpoint }))
            .resolves.toEqual({ kind: 'copied', firstImport: true })
        expect(readFileSync(cursorTerminalStorePath(configDir, '/work/project', CHAT_ID), 'utf8')).toBe('typed on phone')
    })

    it('ignores ids that are not Cursor chat ids', async () => {
        const configDir = makeRoot()
        await expect(syncCursorChatToAcp({ chatId: '../../etc', cwd: '/work/project', configDir, deps: noCheckpoint }))
            .resolves.toEqual({ kind: 'no-source' })
        expect(noCheckpoint.checkpoint).not.toHaveBeenCalled()
    })
})

describe('supportsCursorNewSessionId', () => {
    function fakeProbe(output: { stdout?: string; stderr?: string; exits?: boolean }) {
        const kill = vi.fn(() => true)
        const calls: Array<{ command: string; args: string[] }> = []
        const spawnFn: CursorProbeSpawn = (command, args) => {
            calls.push({ command, args })
            const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: typeof kill }
            child.stdout = new PassThrough()
            child.stderr = new PassThrough()
            child.kill = kill
            setTimeout(() => {
                if (output.stdout) child.stdout.write(output.stdout)
                if (output.stderr) child.stderr.write(output.stderr)
                if (output.exits !== false) setTimeout(() => child.emit('exit', 1), 0)
            }, 0)
            return child as never
        }
        return { spawnFn, kill, calls }
    }

    afterEach(() => resetCursorNewSessionIdProbeForTests())

    it('detects the flag from the CLI rejecting an invalid id, and caches the answer', async () => {
        const probe = fakeProbe({ stderr: 'Error: Invalid --new-session-id "hapi-probe": expected a UUIDv4.\n' })
        await expect(supportsCursorNewSessionId({ cwd: '/work/project', env: {}, spawnFn: probe.spawnFn })).resolves.toBe(true)
        await expect(supportsCursorNewSessionId({ cwd: '/work/project', env: {}, spawnFn: probe.spawnFn })).resolves.toBe(true)
        expect(probe.calls).toEqual([{ command: 'agent', args: ['--new-session-id', 'hapi-probe'] }])
    })

    it('reports no support for an older CLI that does not know the option', async () => {
        const probe = fakeProbe({ stderr: "error: unknown option '--new-session-id'\n" })
        await expect(supportsCursorNewSessionId({ cwd: '/work/project', env: {}, spawnFn: probe.spawnFn })).resolves.toBe(false)
    })

    it('kills a probe that does not exit and reports no support', async () => {
        const probe = fakeProbe({ exits: false })
        await expect(supportsCursorNewSessionId({ cwd: '/work/project', env: {}, spawnFn: probe.spawnFn, timeoutMs: 20 }))
            .resolves.toBe(false)
        expect(probe.kill).toHaveBeenCalledWith('SIGKILL')
    })

    it('reports no support when agent cannot be spawned', async () => {
        await expect(supportsCursorNewSessionId({
            cwd: '/work/project',
            env: {},
            spawnFn: () => { throw new Error('ENOENT') }
        })).resolves.toBe(false)
    })
})

describe('terminal store presence', () => {
    it('distinguishes a missing chat, a reserved directory and a written store', () => {
        const configDir = makeRoot()
        const opts = { chatId: CHAT_ID, cwd: '/work/project', configDir }
        expect(cursorTerminalChatDirExists(opts)).toBe(false)
        mkdirSync(dirname(cursorTerminalStorePath(configDir, '/work/project', CHAT_ID)), { recursive: true })
        expect(cursorTerminalChatDirExists(opts)).toBe(true)
        expect(cursorTerminalStoreExists(opts)).toBe(false)
        writeStore(cursorTerminalStorePath(configDir, '/work/project', CHAT_ID), '', 1_700_000_000)
        expect(cursorTerminalStoreExists(opts)).toBe(true)
    })
})

describe('cursorConfigDirCandidates', () => {
    it('lists the launcher directory first, then <home>/.cursor, without duplicates', async () => {
        const { cursorConfigDirCandidates } = await import('./cursorConfigDir')
        expect(cursorConfigDirCandidates({ CURSOR_CONFIG_DIR: '/cfg' }, '/home/u')).toEqual(['/cfg', join('/home/u', '.cursor')])
        expect(cursorConfigDirCandidates({ XDG_CONFIG_HOME: '/xdg' }, '/home/u')).toEqual([join('/xdg', 'cursor'), join('/home/u', '.cursor')])
        expect(cursorConfigDirCandidates({}, '/home/u')).toEqual([join('/home/u', '.cursor')])
    })
})

describe('applySessionCursorConfigDir', () => {
    it('pins the process to the recorded directory and reports what it replaced', async () => {
        const { applySessionCursorConfigDir } = await import('./cursorConfigDir')
        const env: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: '/runner/xdg' }
        expect(applySessionCursorConfigDir('/terminal/cursor', env, '/home/u'))
            .toEqual({ configDir: '/terminal/cursor', overridden: join('/runner/xdg', 'cursor') })
        expect(env.CURSOR_CONFIG_DIR).toBe('/terminal/cursor')
    })

    it('makes a relative directory absolute against the launch directory, for the record and for agent', async () => {
        const { applySessionCursorConfigDir, resolveCursorConfigDir: resolveDir } = await import('./cursorConfigDir')
        expect(resolveDir({ CURSOR_CONFIG_DIR: './.cursor-profile' }, '/home/u', '/work/project'))
            .toBe(join('/work/project', '.cursor-profile'))
        expect(resolveDir({ XDG_CONFIG_HOME: 'cfg' }, '/home/u', '/work/project')).toBe(join('/work/project', 'cfg', 'cursor'))
        const env: NodeJS.ProcessEnv = { CURSOR_CONFIG_DIR: './.cursor-profile' }
        expect(applySessionCursorConfigDir(undefined, env, '/home/u', '/work/project'))
            .toEqual({ configDir: join('/work/project', '.cursor-profile'), overridden: null })
        expect(env.CURSOR_CONFIG_DIR).toBe(join('/work/project', '.cursor-profile'))
    })

    it('returns the resolved directory, unchanged, when none is recorded', async () => {
        const { applySessionCursorConfigDir } = await import('./cursorConfigDir')
        const env: NodeJS.ProcessEnv = {}
        expect(applySessionCursorConfigDir(undefined, env, '/home/u'))
            .toEqual({ configDir: join('/home/u', '.cursor'), overridden: null })
        expect(env.CURSOR_CONFIG_DIR).toBeUndefined()
    })
})
