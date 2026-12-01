/**
 * Cursor keeps one chat in two places:
 *
 *   - the terminal UI (`agent`, `agent --resume <id>`) reads and writes
 *     `<config>/chats/<md5(resolved cwd)>/<id>/store.db`;
 *   - `agent acp` (HAPI remote) reads and writes
 *     `<config>/acp-sessions/<id>/store.db` (it rewrites `meta.json` on load).
 *
 * The SQLite schema is identical (see hub/src/cursor/cursorLegacyMigrator.ts),
 * so the same chat id can move between the two by copying the store. HAPI
 * drives only one of them at a time, so at every local↔remote handoff the
 * newer store is copied over the older one before the next process opens it.
 */
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
    copyFileSync,
    existsSync,
    linkSync,
    mkdirSync,
    renameSync,
    rmSync,
    statSync,
    utimesSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { logger } from '@/ui/logger'
import { getAgentLaunchCommand } from '@/agent/agentLaunchCommand'
import { resolveCursorConfigDir } from './cursorConfigDir'

export { resolveCursorConfigDir }

const CURSOR_CHAT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DEFAULT_PROBE_TIMEOUT_MS = 10_000
const DEFAULT_CHECKPOINT_ATTEMPTS = 5
const DEFAULT_CHECKPOINT_RETRY_MS = 400
// Copies keep the source mtime; anything within this window is "same age".
const MTIME_TOLERANCE_MS = 1

export function isCursorChatId(value: string): boolean {
    return CURSOR_CHAT_ID_RE.test(value)
}

export function cursorTerminalStorePath(configDir: string, cwd: string, chatId: string): string {
    const workspaceHash = createHash('md5').update(resolve(cwd)).digest('hex')
    return join(configDir, 'chats', workspaceHash, chatId, 'store.db')
}

export function cursorAcpStorePath(configDir: string, chatId: string): string {
    return join(configDir, 'acp-sessions', chatId, 'store.db')
}

export type CursorStoreCheckpoint = (storeDbPath: string) => void | Promise<void>

async function defaultCheckpoint(storeDbPath: string): Promise<void> {
    // bun:sqlite is only reachable at runtime (same pattern as PrepareCursorImport).
    const { checkpointLegacySqliteStore } = await import('@/modules/common/cursorImportSessions')
    checkpointLegacySqliteStore(storeDbPath)
}

function sleep(ms: number): Promise<void> {
    return new Promise((done) => setTimeout(done, ms))
}

const SQLITE_SIDECARS = ['-wal', '-shm'] as const

type CursorStoreStat = { mtimeMs: number; size: number }
type CursorStoreStatFn = (path: string) => CursorStoreStat

const defaultStat: CursorStoreStatFn = (path) => statSync(path)

/**
 * Stats of `path`, or null only when it does not exist (ENOENT). Other errors
 * (EACCES, EIO, …) are thrown: an unreadable store is not an absent one.
 */
function statIfExists(stat: CursorStoreStatFn, path: string): CursorStoreStat | null {
    try {
        return stat(path)
    } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null
        throw error
    }
}

/**
 * Newest write to a store: the main file, or its WAL when the WAL still holds
 * frames (after an unclean exit the latest turns can live only in the WAL).
 * Null when neither exists; throws when either cannot be inspected.
 */
export function cursorStoreLastWriteMs(storeDbPath: string, stat: CursorStoreStatFn = defaultStat): number | null {
    let latest: number | null = statIfExists(stat, storeDbPath)?.mtimeMs ?? null
    const wal = statIfExists(stat, `${storeDbPath}-wal`)
    if (wal && wal.size > 0 && (latest === null || wal.mtimeMs > latest)) {
        latest = wal.mtimeMs
    }
    return latest
}

function randomSuffix(): string {
    return `${process.pid}-${randomBytes(4).toString('hex')}`
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

export type CursorStoreSyncResult =
    /** `firstImport`: the target store did not exist before this copy. */
    | { kind: 'copied'; firstImport: boolean }
    | { kind: 'up-to-date' }
    | { kind: 'no-source' }
    | { kind: 'failed'; message: string }

/** File operations used to install a copy; replaceable in tests. */
export type CursorStoreFs = {
    copyFile: (from: string, to: string) => void
    rename: (from: string, to: string) => void
    link: (existing: string, newPath: string) => void
    stat: CursorStoreStatFn
}

const defaultFs: CursorStoreFs = {
    copyFile: (from, to) => copyFileSync(from, to),
    rename: (from, to) => renameSync(from, to),
    link: (existing, newPath) => linkSync(existing, newPath),
    stat: defaultStat
}

export type CursorStoreSyncDeps = {
    checkpoint?: CursorStoreCheckpoint
    checkpointAttempts?: number
    checkpointRetryMs?: number
    fs?: Partial<CursorStoreFs>
}

/**
 * Copy `sourceStorePath` over `targetStorePath` when the source is newer.
 * Callers must only use this while no Cursor process has either store open.
 *
 * The copy is staged next to the target and moved in with one rename, so the
 * target path always holds a complete database. The replaced database and its
 * WAL/SHM are kept as `*.hapi-bak`; if installing fails they are put back.
 */
export async function syncCursorChatStore(options: {
    sourceStorePath: string
    targetStorePath: string
    deps?: CursorStoreSyncDeps
}): Promise<CursorStoreSyncResult> {
    const { sourceStorePath, targetStorePath } = options
    const deps = options.deps ?? {}
    const fs: CursorStoreFs = { ...defaultFs, ...deps.fs }
    // Only a missing file counts as absent. A store that cannot be inspected
    // (EACCES, EIO) fails the handoff: treating it as missing would open the
    // other, possibly older copy.
    let targetExists: boolean
    try {
        if (!statIfExists(fs.stat, sourceStorePath)) {
            return { kind: 'no-source' }
        }
        // Decide before checkpointing, which rewrites store.db and its mtime.
        // WAL frames count as writes on both sides, so a target whose newest
        // turns are still in its WAL is not replaced by an older source.
        const sourceLastWriteMs = cursorStoreLastWriteMs(sourceStorePath, fs.stat)
        if (sourceLastWriteMs === null) {
            return { kind: 'no-source' }
        }
        const targetLastWriteMs = cursorStoreLastWriteMs(targetStorePath, fs.stat)
        if (targetLastWriteMs !== null && sourceLastWriteMs <= targetLastWriteMs + MTIME_TOLERANCE_MS) {
            return { kind: 'up-to-date' }
        }
        targetExists = statIfExists(fs.stat, targetStorePath) !== null
        if (!targetExists && SQLITE_SIDECARS.some((suffix) => statIfExists(fs.stat, `${targetStorePath}${suffix}`) !== null)) {
            // A WAL without its database cannot be backed up as a set; leave it.
            return { kind: 'failed', message: `${targetStorePath} has WAL/SHM files but no database; not replacing it` }
        }
    } catch (error) {
        return { kind: 'failed', message: `could not inspect ${sourceStorePath} or ${targetStorePath}: ${errorMessage(error)}` }
    }

    // Fold the source WAL into store.db so a plain file copy is complete.
    const checkpoint = deps.checkpoint ?? defaultCheckpoint
    const attempts = Math.max(1, deps.checkpointAttempts ?? DEFAULT_CHECKPOINT_ATTEMPTS)
    let checkpointError: unknown = null
    for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
            await checkpoint(sourceStorePath)
            checkpointError = null
            break
        } catch (error) {
            checkpointError = error
            if (attempt + 1 < attempts) {
                await sleep(deps.checkpointRetryMs ?? DEFAULT_CHECKPOINT_RETRY_MS)
            }
        }
    }
    if (checkpointError) {
        return { kind: 'failed', message: `could not checkpoint ${sourceStorePath}: ${errorMessage(checkpointError)}` }
    }

    let sourceMtimeMs: number
    try {
        const sourceStat = statIfExists(fs.stat, sourceStorePath)
        if (!sourceStat) return { kind: 'no-source' }
        sourceMtimeMs = sourceStat.mtimeMs
    } catch (error) {
        return { kind: 'failed', message: `could not inspect ${sourceStorePath}: ${errorMessage(error)}` }
    }

    const targetDir = dirname(targetStorePath)
    const tag = randomSuffix()
    const stagedPath = `${targetStorePath}.hapi-tmp-${tag}`
    const firstImport = !targetExists

    // 1. Stage the full copy in the target directory; the live files are untouched.
    try {
        mkdirSync(targetDir, { recursive: true, mode: 0o700 })
        fs.copyFile(sourceStorePath, stagedPath)
        if (statSync(stagedPath).size !== statSync(sourceStorePath).size) {
            throw new Error('staged copy is incomplete')
        }
        // Same mtime on both sides: the next handoff only copies real changes.
        const sourceTime = new Date(sourceMtimeMs)
        utimesSync(stagedPath, sourceTime, sourceTime)
    } catch (error) {
        rmSync(stagedPath, { force: true })
        return { kind: 'failed', message: `could not copy ${sourceStorePath} to ${targetStorePath}: ${errorMessage(error)}` }
    }

    if (firstImport) {
        try {
            fs.rename(stagedPath, targetStorePath)
            return { kind: 'copied', firstImport: true }
        } catch (error) {
            rmSync(stagedPath, { force: true })
            return { kind: 'failed', message: `could not install ${targetStorePath}: ${errorMessage(error)}` }
        }
    }

    // 2. Keep the current database (hard link, or a copy where links fail)
    //    and move its WAL/SHM aside: they belong to the old database only.
    const keptDb = `${targetStorePath}.hapi-prev-${tag}`
    const movedSidecars: Array<{ live: string; kept: string }> = []
    const restoreSidecars = () => {
        for (const { live, kept } of movedSidecars.splice(0).reverse()) {
            try {
                fs.rename(kept, live)
            } catch (error) {
                logger.warn(`[cursor-store] could not restore ${live} from ${kept}: ${errorMessage(error)}`)
            }
        }
    }
    try {
        try {
            fs.link(targetStorePath, keptDb)
        } catch {
            fs.copyFile(targetStorePath, keptDb)
        }
        for (const suffix of SQLITE_SIDECARS) {
            const live = `${targetStorePath}${suffix}`
            if (!statIfExists(fs.stat, live)) continue
            const kept = `${keptDb}${suffix}`
            fs.rename(live, kept)
            movedSidecars.push({ live, kept })
        }
        // 3. One atomic rename replaces the database.
        fs.rename(stagedPath, targetStorePath)
    } catch (error) {
        restoreSidecars()
        rmSync(stagedPath, { force: true })
        rmSync(keptDb, { force: true })
        return { kind: 'failed', message: `could not install ${targetStorePath}: ${errorMessage(error)}; kept the existing store` }
    }

    // 4. The new database is live: the kept set becomes the backup set.
    try {
        fs.rename(keptDb, `${targetStorePath}.hapi-bak`)
        for (const suffix of SQLITE_SIDECARS) {
            const backup = `${targetStorePath}${suffix}.hapi-bak`
            const kept = movedSidecars.find((entry) => entry.live === `${targetStorePath}${suffix}`)?.kept
            if (kept) {
                fs.rename(kept, backup)
            } else {
                rmSync(backup, { force: true })
            }
        }
    } catch (error) {
        logger.warn(`[cursor-store] ${targetStorePath} replaced, but its backup stays under ${keptDb}*: ${errorMessage(error)}`)
    }
    return { kind: 'copied', firstImport: false }
}

/** A handoff whose store copy failed; the destination must not be opened. */
export class CursorStoreHandoffError extends Error {
    constructor(readonly chatId: string, readonly target: 'terminal' | 'acp', readonly detail: string) {
        super(`Could not bring Cursor chat ${chatId} up to date for the ${target === 'acp' ? 'remote (ACP)' : 'terminal'} side: ${detail}. `
            + 'The chat was not opened, so no turns are lost; fix the cause (for example, free disk space) and try again.')
        this.name = 'CursorStoreHandoffError'
    }
}

/** Before `agent --resume <id>`: bring the ACP copy of the chat into the terminal store. */
export async function syncCursorChatToTerminal(options: {
    chatId: string
    cwd: string
    configDir?: string
    deps?: CursorStoreSyncDeps
}): Promise<CursorStoreSyncResult> {
    if (!isCursorChatId(options.chatId)) return { kind: 'no-source' }
    const configDir = options.configDir ?? resolveCursorConfigDir()
    const result = await syncCursorChatStore({
        sourceStorePath: cursorAcpStorePath(configDir, options.chatId),
        targetStorePath: cursorTerminalStorePath(configDir, options.cwd, options.chatId),
        deps: options.deps
    })
    logCursorStoreSync('terminal', options.chatId, result)
    return result
}

/** Before ACP `session/load`: bring the terminal copy of the chat into the ACP store. */
export async function syncCursorChatToAcp(options: {
    chatId: string
    cwd: string
    configDir?: string
    deps?: CursorStoreSyncDeps
}): Promise<CursorStoreSyncResult> {
    if (!isCursorChatId(options.chatId)) return { kind: 'no-source' }
    const configDir = options.configDir ?? resolveCursorConfigDir()
    const result = await syncCursorChatStore({
        sourceStorePath: cursorTerminalStorePath(configDir, options.cwd, options.chatId),
        targetStorePath: cursorAcpStorePath(configDir, options.chatId),
        deps: options.deps
    })
    logCursorStoreSync('acp', options.chatId, result)
    return result
}

function logCursorStoreSync(target: 'terminal' | 'acp', chatId: string, result: CursorStoreSyncResult): void {
    if (result.kind === 'failed') {
        logger.warn(`[cursor-store] ${target} copy of chat ${chatId} not updated: ${result.message}`)
        return
    }
    logger.debug(`[cursor-store] ${target} copy of chat ${chatId}: ${result.kind}`)
}

export type CursorProbeSpawn = (
    command: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv }
) => {
    stdout: NodeJS.ReadableStream | null
    stderr: NodeJS.ReadableStream | null
    once(event: 'exit', listener: (code: number | null) => void): unknown
    once(event: 'error', listener: (error: Error) => void): unknown
    kill(signal?: NodeJS.Signals): boolean
}

const NEW_SESSION_ID_PROBE_ARG = 'hapi-probe'
let newSessionIdSupport: Promise<boolean> | null = null

/** Test hook: forget the cached `--new-session-id` probe result. */
export function resetCursorNewSessionIdProbeForTests(): void {
    newSessionIdSupport = null
}

/**
 * Whether the installed Cursor CLI accepts `--new-session-id <uuid>` (a hidden
 * flag: the terminal UI then creates `chats/<md5(cwd)>/<uuid>/store.db`). The
 * probe passes an invalid value, which the CLI rejects with "expected a UUIDv4"
 * before creating anything; an older CLI reports an unknown option instead.
 * (`agent create-chat` is not used: in Cursor 2026.12.01 it prints an id but
 * never writes the store.)
 */
export function supportsCursorNewSessionId(options: {
    cwd: string
    env?: NodeJS.ProcessEnv
    timeoutMs?: number
    spawnFn?: CursorProbeSpawn
}): Promise<boolean> {
    newSessionIdSupport ??= probeCursorNewSessionId(options)
    return newSessionIdSupport
}

async function probeCursorNewSessionId(options: {
    cwd: string
    env?: NodeJS.ProcessEnv
    timeoutMs?: number
    spawnFn?: CursorProbeSpawn
}): Promise<boolean> {
    const env = options.env ?? process.env
    const spawnFn: CursorProbeSpawn = options.spawnFn ?? ((command, args, spawnOptions) => spawn(command, args, {
        cwd: spawnOptions.cwd,
        env: spawnOptions.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: process.platform === 'win32'
    }))
    let child: ReturnType<CursorProbeSpawn>
    try {
        child = spawnFn(getAgentLaunchCommand('cursor', env), ['--new-session-id', NEW_SESSION_ID_PROBE_ARG], { cwd: options.cwd, env })
    } catch (error) {
        logger.debug('[cursor-store] --new-session-id probe could not start', error)
        return false
    }
    let output = ''
    const collect = (chunk: Buffer | string) => {
        if (output.length < 8192) output += chunk.toString()
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    const exited = await new Promise<boolean>((done) => {
        const timer = setTimeout(() => done(false), options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS)
        child.once('exit', () => {
            clearTimeout(timer)
            done(true)
        })
        child.once('error', () => {
            clearTimeout(timer)
            done(true)
        })
    })
    if (!exited) child.kill('SIGKILL')
    const supported = /--new-session-id[^\n]*expected a UUIDv4/i.test(output)
    logger.debug(`[cursor-store] agent --new-session-id ${supported ? 'supported' : 'not supported'}${exited ? '' : ' (probe timed out)'}`)
    return supported
}

export function cursorTerminalStoreExists(options: { chatId: string; cwd: string; configDir?: string }): boolean {
    const configDir = options.configDir ?? resolveCursorConfigDir()
    return existsSync(cursorTerminalStorePath(configDir, options.cwd, options.chatId))
}

export function cursorTerminalChatDirExists(options: { chatId: string; cwd: string; configDir?: string }): boolean {
    const configDir = options.configDir ?? resolveCursorConfigDir()
    return existsSync(dirname(cursorTerminalStorePath(configDir, options.cwd, options.chatId)))
}
