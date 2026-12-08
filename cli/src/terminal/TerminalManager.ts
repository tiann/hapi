import { logger } from '@/ui/logger'
import { getInvokedCwd } from '@/utils/invokedCwd'
import type {
    TerminalErrorPayload,
    TerminalExitPayload,
    TerminalOutputPayload,
    TerminalReadyPayload
} from '@hapi/protocol'
import type { TerminalSession } from './types'

type TerminalRuntime = TerminalSession & {
    proc: Bun.Subprocess
    terminal: Bun.Terminal
    idleTimer: ReturnType<typeof setTimeout> | null
    pendingChunks: string[]
    pendingHead: number
    pendingBytes: number
    flushTimer: ReturnType<typeof setTimeout> | null
}

type TerminalManagerOptions = {
    sessionId: string
    getSessionPath: () => string | null
    onReady: (payload: TerminalReadyPayload) => void
    onOutput: (payload: TerminalOutputPayload) => void
    onExit: (payload: TerminalExitPayload) => void
    onError: (payload: TerminalErrorPayload) => void
    isSocketConnected?: () => boolean
    idleTimeoutMs?: number
    maxTerminals?: number
    disconnectGraceMs?: number
    coalesceMs?: number
    maxFrameBytes?: number
    maxPendingBytes?: number
}

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000
const DEFAULT_MAX_TERMINALS = 4
export const DEFAULT_TERMINAL_DISCONNECT_GRACE_MS = 180_000
export const DEFAULT_TERMINAL_COALESCE_MS = 20
export const DEFAULT_TERMINAL_MAX_FRAME_BYTES = 32 * 1024
export const DEFAULT_TERMINAL_MAX_PENDING_BYTES = 512 * 1024
const SENSITIVE_ENV_KEYS = new Set([
    'CLI_API_TOKEN',
    'HAPI_API_URL',
    'HAPI_HTTP_MCP_URL',
    'TELEGRAM_BOT_TOKEN',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY'
])

/**
 * Runner-injected / agent-harness markers. The web Terminal button opens a
 * human-facing PTY (not an agent tool shell); inheriting these would make
 * operator tools (lane B auth, stack-switch guards) refuse a real person.
 * Keep HAPI_SESSION_ID so session-scoped CLI helpers still work.
 */
const AGENT_CONTEXT_ENV_KEYS = new Set([
    'HAPI_AGENT_CONTEXT',
    'CURSOR_AGENT',
    'CURSOR_AGENT_SESSION_ID',
    'CLAUDECODE',
])

function getOptionalBun(): typeof Bun | null {
    return typeof Bun === 'undefined' ? null : Bun
}

function resolveEnvNumber(name: string, fallback: number): number {
    const raw = process.env[name]
    if (!raw) {
        return fallback
    }
    const parsed = Number.parseInt(raw, 10)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function resolveWindowsShellCommand(): string[] {
    const configuredShell = process.env.HAPI_TERMINAL_SHELL?.trim()
    if (configuredShell) {
        return [configuredShell]
    }

    const bun = getOptionalBun()
    const candidates = ['pwsh.exe', 'powershell.exe']
    for (const candidate of candidates) {
        try {
            const resolved = bun?.which?.(candidate)
            if (resolved) {
                return [resolved, '-NoLogo']
            }
        } catch {
            // Ignore PATH lookup failures and try the next fallback.
        }
    }

    return [process.env.ComSpec || 'cmd.exe']
}

export function resolveShellCommand(): string[] {
    if (process.platform === 'win32') {
        return resolveWindowsShellCommand()
    }
    if (process.env.SHELL) {
        return [process.env.SHELL]
    }
    if (process.platform === 'darwin') {
        return ['/bin/zsh']
    }
    return ['/bin/bash']
}

export function normalizeTerminalInputForHost(data: string): string {
    if (process.platform !== 'win32') {
        return data
    }

    let normalized = ''
    for (let index = 0; index < data.length; index += 1) {
        const char = data[index]
        if (char === '\n' && data[index - 1] !== '\r') {
            normalized += '\r'
        } else {
            normalized += char
        }
    }
    return normalized
}

/** Env for web Terminal PTYs: strip secrets + agent-context; mark human-facing. */
export function buildFilteredEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {}
    for (const [key, value] of Object.entries(source)) {
        if (!value) {
            continue
        }
        if (SENSITIVE_ENV_KEYS.has(key) || AGENT_CONTEXT_ENV_KEYS.has(key)) {
            continue
        }
        env[key] = value
    }
    // Positive signal for tooling that wants "web Terminal", not agent context.
    env.HAPI_USER_TERMINAL = '1'
    if (!env.TERM) {
        env.TERM = 'xterm-256color'
    }
    if (!env.COLORTERM) {
        env.COLORTERM = 'truecolor'
    }
    if (!env.LANG) {
        env.LANG = process.platform === 'darwin' || process.platform === 'win32' ? 'en_US.UTF-8' : 'C.UTF-8'
    }
    return env
}

export class TerminalManager {
    private readonly sessionId: string
    private readonly getSessionPath: () => string | null
    private readonly onReady: (payload: TerminalReadyPayload) => void
    private readonly onOutput: (payload: TerminalOutputPayload) => void
    private readonly onExit: (payload: TerminalExitPayload) => void
    private readonly onError: (payload: TerminalErrorPayload) => void
    private readonly isSocketConnected?: () => boolean
    private readonly idleTimeoutMs: number
    private readonly maxTerminals: number
    private readonly disconnectGraceMs: number
    private readonly coalesceMs: number
    private readonly maxFrameBytes: number
    private readonly maxPendingBytes: number
    private readonly terminals: Map<string, TerminalRuntime> = new Map()
    private readonly filteredEnv: NodeJS.ProcessEnv
    private disconnectGraceTimer: ReturnType<typeof setTimeout> | null = null

    constructor(options: TerminalManagerOptions) {
        this.sessionId = options.sessionId
        this.getSessionPath = options.getSessionPath
        this.onReady = options.onReady
        this.onOutput = options.onOutput
        this.onExit = options.onExit
        this.onError = options.onError
        this.isSocketConnected = options.isSocketConnected
        this.idleTimeoutMs = options.idleTimeoutMs ?? resolveEnvNumber('HAPI_TERMINAL_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS)
        this.maxTerminals = options.maxTerminals ?? resolveEnvNumber('HAPI_TERMINAL_MAX_TERMINALS', DEFAULT_MAX_TERMINALS)
        this.disconnectGraceMs = options.disconnectGraceMs ?? DEFAULT_TERMINAL_DISCONNECT_GRACE_MS
        this.coalesceMs = options.coalesceMs ?? DEFAULT_TERMINAL_COALESCE_MS
        this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_TERMINAL_MAX_FRAME_BYTES
        this.maxPendingBytes = options.maxPendingBytes ?? DEFAULT_TERMINAL_MAX_PENDING_BYTES
        this.filteredEnv = buildFilteredEnv()
    }

    create(terminalId: string, cols: number, rows: number): void {
        const existing = this.terminals.get(terminalId)
        if (existing) {
            existing.cols = cols
            existing.rows = rows
            existing.terminal.resize(cols, rows)
            this.markActivity(existing)
            this.onReady({ sessionId: this.sessionId, terminalId })
            return
        }

        if (this.terminals.size >= this.maxTerminals) {
            this.emitError(terminalId, `Too many terminals open (max ${this.maxTerminals}).`)
            return
        }

        const bun = getOptionalBun()
        if (!bun || typeof bun.spawn !== 'function') {
            this.emitError(terminalId, 'Terminal is unavailable in this runtime.')
            return
        }

        const sessionPath = this.getSessionPath() ?? getInvokedCwd()
        const shellCommand = resolveShellCommand()
        const decoder = new TextDecoder()

        try {
            const proc = bun.spawn(shellCommand, {
                cwd: sessionPath,
                env: this.filteredEnv,
                terminal: {
                    cols,
                    rows,
                    data: (terminal, data) => {
                        const text = decoder.decode(data, { stream: true })
                        const active = this.terminals.get(terminalId)
                        if (text) {
                            if (active) {
                                this.enqueueOutput(active, text)
                            } else {
                                this.onOutput({ sessionId: this.sessionId, terminalId, data: text })
                            }
                        }
                        if (active) {
                            this.markActivity(active)
                        }
                    },
                    exit: (terminal, exitCode) => {
                        if (exitCode === 1) {
                            this.emitError(terminalId, 'Terminal stream closed unexpectedly.')
                        }
                    }
                },
                onExit: (subprocess, exitCode) => {
                    const active = this.terminals.get(terminalId)
                    if (active) {
                        this.flushOutput(active, true)
                    }
                    const signal = subprocess.signalCode ?? null
                    this.onExit({
                        sessionId: this.sessionId,
                        terminalId,
                        code: exitCode ?? null,
                        signal
                    })
                    this.cleanup(terminalId)
                }
            })

            const terminal = proc.terminal
            if (!terminal) {
                try {
                    proc.kill()
                } catch (error) {
                    logger.debug('[TERMINAL] Failed to kill process after missing terminal', { error })
                }
                this.emitError(terminalId, 'Failed to attach terminal.')
                return
            }

            const runtime: TerminalRuntime = {
                terminalId,
                cols,
                rows,
                proc,
                terminal,
                idleTimer: null,
                pendingChunks: [],
                pendingHead: 0,
                pendingBytes: 0,
                flushTimer: null
            }

            this.terminals.set(terminalId, runtime)
            this.markActivity(runtime)
            this.onReady({ sessionId: this.sessionId, terminalId })
        } catch (error) {
            logger.debug('[TERMINAL] Failed to spawn terminal', { error })
            const message = process.platform === 'win32'
                && error instanceof Error
                && error.message.includes('terminal option is not supported')
                ? 'Remote terminal on Windows requires Bun 1.3.14 or newer.'
                : 'Failed to spawn terminal.'
            this.emitError(terminalId, message)
        }
    }

    write(terminalId: string, data: string): void {
        const runtime = this.terminals.get(terminalId)
        if (!runtime) {
            this.emitError(terminalId, 'Terminal not found.')
            return
        }
        runtime.terminal.write(normalizeTerminalInputForHost(data))
        this.markActivity(runtime)
    }

    resize(terminalId: string, cols: number, rows: number): void {
        const runtime = this.terminals.get(terminalId)
        if (!runtime) {
            return
        }
        runtime.cols = cols
        runtime.rows = rows
        runtime.terminal.resize(cols, rows)
        this.markActivity(runtime)
    }

    close(terminalId: string): void {
        this.cleanup(terminalId)
    }

    getActiveTerminalIds(): string[] {
        return Array.from(this.terminals.keys())
    }

    /**
     * Keep PTYs alive across transient CLI socket disconnects for up to
     * `disconnectGraceMs` (default 180s). Only tear them down if the socket
     * never recovers before the grace window expires.
     */
    onDisconnect(): void {
        if (this.terminals.size === 0) {
            return
        }
        if (this.disconnectGraceMs <= 0) {
            this.closeAll()
            return
        }
        if (this.disconnectGraceTimer) {
            return
        }
        this.disconnectGraceTimer = setTimeout(() => {
            this.disconnectGraceTimer = null
            this.closeAll()
        }, this.disconnectGraceMs)
        this.disconnectGraceTimer.unref?.()
    }

    /**
     * Cancel any disconnect grace timer upon socket reconnect, resume flushing
     * any buffered PTY output, and return the surviving terminal ids for
     * `terminal:reattach`.
     */
    onReconnect(): string[] {
        if (this.disconnectGraceTimer) {
            clearTimeout(this.disconnectGraceTimer)
            this.disconnectGraceTimer = null
        }
        for (const runtime of this.terminals.values()) {
            if (runtime.pendingBytes > 0 && !runtime.flushTimer) {
                this.scheduleFlush(runtime)
            }
        }
        return this.getActiveTerminalIds()
    }

    closeAll(): void {
        if (this.disconnectGraceTimer) {
            clearTimeout(this.disconnectGraceTimer)
            this.disconnectGraceTimer = null
        }
        for (const terminalId of this.terminals.keys()) {
            this.cleanup(terminalId)
        }
    }

    private enqueueOutput(runtime: TerminalRuntime, text: string): void {
        if (this.coalesceMs <= 0) {
            this.onOutput({ sessionId: this.sessionId, terminalId: runtime.terminalId, data: text })
            return
        }
        runtime.pendingChunks.push(text)
        runtime.pendingBytes += text.length
        // High-watermark flow control: drop oldest queued output above the cap
        // so flooding commands (e.g. `yes`) cannot starve `/cli` heartbeats or RPCs.
        while (runtime.pendingBytes > this.maxPendingBytes && runtime.pendingHead < runtime.pendingChunks.length) {
            const first = runtime.pendingChunks[runtime.pendingHead]!
            const excess = runtime.pendingBytes - this.maxPendingBytes
            if (first.length <= excess) {
                runtime.pendingBytes -= first.length
                runtime.pendingChunks[runtime.pendingHead] = ''
                runtime.pendingHead += 1
            } else {
                runtime.pendingChunks[runtime.pendingHead] = first.slice(excess)
                runtime.pendingBytes -= excess
                break
            }
        }
        if (runtime.pendingHead > 64 && runtime.pendingHead * 2 >= runtime.pendingChunks.length) {
            runtime.pendingChunks = runtime.pendingChunks.slice(runtime.pendingHead)
            runtime.pendingHead = 0
        }
        this.scheduleFlush(runtime)
    }

    private scheduleFlush(runtime: TerminalRuntime): void {
        if (runtime.flushTimer) {
            return
        }
        runtime.flushTimer = setTimeout(() => {
            runtime.flushTimer = null
            this.flushOutput(runtime, false)
        }, this.coalesceMs)
        runtime.flushTimer.unref?.()
    }

    private takeNextFrame(runtime: TerminalRuntime): string {
        if (runtime.pendingBytes === 0) {
            return ''
        }
        const parts: string[] = []
        let collected = 0
        while (runtime.pendingHead < runtime.pendingChunks.length && collected < this.maxFrameBytes) {
            const chunk = runtime.pendingChunks[runtime.pendingHead]!
            if (!chunk) {
                runtime.pendingHead += 1
                continue
            }
            const remaining = this.maxFrameBytes - collected
            if (chunk.length <= remaining) {
                parts.push(chunk)
                collected += chunk.length
                runtime.pendingBytes -= chunk.length
                runtime.pendingChunks[runtime.pendingHead] = ''
                runtime.pendingHead += 1
            } else {
                parts.push(chunk.slice(0, remaining))
                runtime.pendingChunks[runtime.pendingHead] = chunk.slice(remaining)
                collected += remaining
                runtime.pendingBytes -= remaining
                break
            }
        }
        if (runtime.pendingHead >= runtime.pendingChunks.length) {
            runtime.pendingChunks.length = 0
            runtime.pendingHead = 0
            runtime.pendingBytes = 0
        } else if (runtime.pendingHead > 64 && runtime.pendingHead * 2 >= runtime.pendingChunks.length) {
            runtime.pendingChunks = runtime.pendingChunks.slice(runtime.pendingHead)
            runtime.pendingHead = 0
        }
        return parts.length === 1 ? parts[0]! : parts.join('')
    }

    private flushOutput(runtime: TerminalRuntime, drainAll: boolean): void {
        if (runtime.pendingBytes === 0) {
            return
        }
        if (!drainAll && this.isSocketConnected && !this.isSocketConnected()) {
            return
        }
        do {
            const frame = this.takeNextFrame(runtime)
            if (!frame) break
            this.onOutput({ sessionId: this.sessionId, terminalId: runtime.terminalId, data: frame })
        } while (drainAll && runtime.pendingBytes > 0)

        if (!drainAll && runtime.pendingBytes > 0) {
            this.scheduleFlush(runtime)
        }
    }

    private markActivity(runtime: TerminalRuntime): void {
        this.scheduleIdleTimer(runtime)
    }

    private scheduleIdleTimer(runtime: TerminalRuntime): void {
        if (this.idleTimeoutMs <= 0) {
            return
        }

        if (runtime.idleTimer) {
            clearTimeout(runtime.idleTimer)
        }

        runtime.idleTimer = setTimeout(() => {
            this.emitError(runtime.terminalId, 'Terminal closed due to inactivity.')
            this.cleanup(runtime.terminalId)
        }, this.idleTimeoutMs)
    }

    private cleanup(terminalId: string): void {
        const runtime = this.terminals.get(terminalId)
        if (!runtime) {
            return
        }

        this.terminals.delete(terminalId)
        if (runtime.idleTimer) {
            clearTimeout(runtime.idleTimer)
            runtime.idleTimer = null
        }
        if (runtime.flushTimer) {
            clearTimeout(runtime.flushTimer)
            runtime.flushTimer = null
        }
        runtime.pendingChunks.length = 0
        runtime.pendingHead = 0
        runtime.pendingBytes = 0

        if (!runtime.proc.killed && runtime.proc.exitCode === null) {
            try {
                runtime.proc.kill()
            } catch (error) {
                logger.debug('[TERMINAL] Failed to kill process', { error })
            }
        }

        try {
            runtime.terminal.close()
        } catch (error) {
            logger.debug('[TERMINAL] Failed to close terminal', { error })
        }
    }

    private emitError(terminalId: string, message: string): void {
        this.onError({ sessionId: this.sessionId, terminalId, message })
    }
}
