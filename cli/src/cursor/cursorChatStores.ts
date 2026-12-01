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
import { createHash } from 'node:crypto'
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    renameSync,
    rmSync,
    statSync,
    utimesSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { logger } from '@/ui/logger'
import { getAgentLaunchCommand } from '@/agent/agentLaunchCommand'

const CURSOR_CHAT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DEFAULT_PROBE_TIMEOUT_MS = 10_000
const DEFAULT_CHECKPOINT_ATTEMPTS = 5
const DEFAULT_CHECKPOINT_RETRY_MS = 400
// Copies keep the source mtime; anything within this window is "same age".
const MTIME_TOLERANCE_MS = 1

export function isCursorChatId(value: string): boolean {
    return CURSOR_CHAT_ID_RE.test(value)
}

/** Same lookup order as the Cursor CLI's config directory. */
export function resolveCursorConfigDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
    const explicit = env.CURSOR_CONFIG_DIR?.trim()
    if (explicit) return explicit
    const xdg = env.XDG_CONFIG_HOME?.trim()
    if (xdg) return join(xdg, 'cursor')
    return join(home, '.cursor')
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

function mtimeMsOrNull(path: string): number | null {
    try {
        return statSync(path).mtimeMs
    } catch {
        return null
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((done) => setTimeout(done, ms))
}

export type CursorStoreSyncResult =
    | { kind: 'copied' }
    | { kind: 'up-to-date' }
    | { kind: 'no-source' }
    | { kind: 'failed'; message: string }

export type CursorStoreSyncDeps = {
    checkpoint?: CursorStoreCheckpoint
    checkpointAttempts?: number
    checkpointRetryMs?: number
}

/**
 * Copy `sourceStorePath` over `targetStorePath` when the source is newer.
 * The previous target (and its WAL/SHM) is kept as `*.hapi-bak`. Callers must
 * only use this while no Cursor process has either store open.
 */
export async function syncCursorChatStore(options: {
    sourceStorePath: string
    targetStorePath: string
    deps?: CursorStoreSyncDeps
}): Promise<CursorStoreSyncResult> {
    const { sourceStorePath, targetStorePath } = options
    const deps = options.deps ?? {}
    if (!existsSync(sourceStorePath)) {
        return { kind: 'no-source' }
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
        return {
            kind: 'failed',
            message: `could not checkpoint ${sourceStorePath}: ${checkpointError instanceof Error ? checkpointError.message : String(checkpointError)}`
        }
    }

    const sourceMtimeMs = mtimeMsOrNull(sourceStorePath)
    if (sourceMtimeMs === null) {
        return { kind: 'no-source' }
    }
    const targetMtimeMs = mtimeMsOrNull(targetStorePath)
    if (targetMtimeMs !== null && sourceMtimeMs <= targetMtimeMs + MTIME_TOLERANCE_MS) {
        return { kind: 'up-to-date' }
    }

    try {
        const targetDir = dirname(targetStorePath)
        mkdirSync(targetDir, { recursive: true, mode: 0o700 })
        for (const suffix of ['', '-wal', '-shm']) {
            const current = `${targetStorePath}${suffix}`
            if (existsSync(current)) {
                renameSync(current, `${current}.hapi-bak`)
            } else {
                rmSync(`${current}.hapi-bak`, { force: true })
            }
        }
        copyFileSync(sourceStorePath, targetStorePath)
        // Same mtime on both sides: the next handoff only copies real changes.
        const sourceTime = new Date(sourceMtimeMs)
        utimesSync(targetStorePath, sourceTime, sourceTime)
        return { kind: 'copied' }
    } catch (error) {
        return {
            kind: 'failed',
            message: `could not copy ${sourceStorePath} to ${targetStorePath}: ${error instanceof Error ? error.message : String(error)}`
        }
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
