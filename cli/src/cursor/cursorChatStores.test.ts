import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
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

    it('checkpoints and copies into a missing target with the source mtime', async () => {
        const root = makeRoot()
        const source = join(root, 'source', 'store.db')
        const target = join(root, 'target', 'store.db')
        writeStore(source, 'terminal turns', 1_700_000_000)

        await expect(syncCursorChatStore({ sourceStorePath: source, targetStorePath: target, deps: noCheckpoint }))
            .resolves.toEqual({ kind: 'copied' })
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
        writeFileSync(`${target}-wal`, 'stale wal')
        writeFileSync(`${target}-shm`, 'stale shm')

        await expect(syncCursorChatStore({ sourceStorePath: source, targetStorePath: target, deps: noCheckpoint }))
            .resolves.toEqual({ kind: 'copied' })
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
        })).resolves.toEqual({ kind: 'copied' })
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
})

describe('handoff directions', () => {
    it('copies the terminal store into acp-sessions before ACP load', async () => {
        const configDir = makeRoot()
        const terminal = cursorTerminalStorePath(configDir, '/work/project', CHAT_ID)
        writeStore(terminal, 'typed in terminal', 1_700_000_000)

        await expect(syncCursorChatToAcp({ chatId: CHAT_ID, cwd: '/work/project', configDir, deps: noCheckpoint }))
            .resolves.toEqual({ kind: 'copied' })
        expect(readFileSync(cursorAcpStorePath(configDir, CHAT_ID), 'utf8')).toBe('typed in terminal')
    })

    it('copies the ACP store into the terminal store before agent --resume', async () => {
        const configDir = makeRoot()
        writeStore(cursorAcpStorePath(configDir, CHAT_ID), 'typed on phone', 1_700_000_000)

        await expect(syncCursorChatToTerminal({ chatId: CHAT_ID, cwd: '/work/project', configDir, deps: noCheckpoint }))
            .resolves.toEqual({ kind: 'copied' })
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
