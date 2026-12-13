import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { logger } from '@/ui/logger'
import { JsonLineParser } from '@/utils/jsonLineParser'
import type { ZCodeMessage } from './types'

/**
 * A rejected client → server request. Carries the protocol error code and data
 * so callers can branch on specific failures — e.g. `-32004` / `runtimeNotReady`
 * when the app-server has unloaded an idle session and needs a resume.
 */
export class ZCodeRpcError extends Error {
    constructor(
        message: string,
        readonly rpcCode: number | undefined,
        readonly data?: unknown,
    ) {
        super(message)
        this.name = 'ZCodeRpcError'
    }
}

export interface ZCodeTransportOptions {
    command: string
    args: string[]
    cwd: string
    env?: NodeJS.ProcessEnv
}

type PendingRequest = {
    method: string
    resolve: (data: unknown) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
}

/**
 * Bidirectional JSON-RPC transport for `zcode app-server`.
 *
 * Extends the shared `JsonLineParser` (newline-delimited stdout) and adds the
 * two things Pi's one-way transport lacks:
 *  - client → server request/response correlation (`request()` + a pending map)
 *  - server → client request dispatch (`onServerRequest()` + `respond()`)
 *
 * Message shapes on stdout:
 *   { id: "server-N", method, params }        server → client request
 *   { id: <number>, result } | { id, error }  response to a client request
 *   { method, params }                        notification / event
 */
export class ZCodeTransport extends JsonLineParser {
    private process: ChildProcessWithoutNullStreams | null = null
    private idCounter = 0
    private readonly pending = new Map<number, PendingRequest>()
    private terminalError: Error | null = null
    private serverRequestHandler: ((method: string, params: Record<string, unknown>, id: string) => void) | null = null
    private eventHandler: ((message: ZCodeMessage) => void) | null = null
    private closeHandler: ((code: number | null, signal: string | null) => void) | null = null
    private errorHandler: ((error: Error) => void) | null = null
    private killed = false
    private started = false
    private exited = false
    private closeReported = false
    private readonly options: ZCodeTransportOptions

    constructor(options: ZCodeTransportOptions) {
        super()
        this.options = options
    }

    start(): void {
        if (this.started) {
            logger.warn('[zcode] ZCodeTransport.start() called twice — ignoring')
            return
        }
        this.started = true

        logger.debug(`[zcode] Starting: ${this.options.command} ${this.options.args.join(' ')}`)

        this.process = spawn(this.options.command, this.options.args, {
            cwd: this.options.cwd,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: this.options.env,
        }) as ChildProcessWithoutNullStreams

        this.process.stdout.setEncoding('utf8')
        this.process.stdout.on('data', (chunk: string) => this.feed(chunk))
        this.process.stdout.on('end', () => {
            // stdout can end before `close`; the close handler is the one
            // authority on exit status (mirrors PiTransport).
            logger.debug('[zcode] stdout ended; awaiting process close for exit status')
        })

        this.process.stderr.setEncoding('utf8')
        this.process.stderr.on('data', (chunk: string) => {
            logger.debug(`[zcode][stderr] ${chunk.toString().trim()}`)
        })

        this.process.on('close', (code, signal) => {
            logger.debug(`[zcode] Process exited (code=${code}, signal=${signal})`)
            this.exited = true
            this.rejectAll(new Error(`ZCode app-server exited (code=${code}, signal=${signal})`))
            if (this.closeReported) return
            this.closeReported = true
            this.closeHandler?.(code, signal)
        })

        this.process.on('error', (err) => {
            const nodeErr = err as NodeJS.ErrnoException
            if (nodeErr.code === 'ENOENT') {
                this.errorHandler?.(new Error(
                    `ZCode was not found at "${this.options.command}". `
                    + 'Install the ZCode CLI or set HAPI_ZCODE_PATH and retry.'
                ))
            } else {
                this.errorHandler?.(new Error(`Failed to start ZCode: ${nodeErr.message}`))
            }
        })
    }

    /**
     * Client → server request, correlated by numeric id. Resolves with the
     * response `result`, rejects on `error` or timeout.
     */
    request<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
        if (this.terminalError) return Promise.reject(this.terminalError)
        const id = ++this.idCounter
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id)
                reject(new Error(`ZCode RPC ${method} (id=${id}) timed out after ${timeoutMs}ms`))
            }, timeoutMs)

            this.pending.set(id, {
                method,
                timer,
                resolve: resolve as (data: unknown) => void,
                reject,
            })

            this.write({ id, method, params })
        })
    }

    /** Respond to a server → client request (e.g. requestPermission, requestRuntimePreferences). */
    respond(id: string | number, result: unknown): void {
        this.write({ id, result })
    }

    private write(msg: unknown): void {
        if (!this.process || this.killed || this.exited
            || this.process.stdin.destroyed || this.process.stdin.writableEnded) {
            logger.debug('[zcode] Dropping message: transport not running')
            return
        }
        try {
            this.process.stdin.write(JSON.stringify(msg) + '\n')
        } catch (err) {
            const nodeErr = err as NodeJS.ErrnoException
            if (nodeErr.code === 'EPIPE') {
                logger.debug('[zcode] EPIPE on write — process likely exited')
            } else {
                throw err
            }
        }
    }

    onServerRequest(handler: (method: string, params: Record<string, unknown>, id: string) => void): void {
        this.serverRequestHandler = handler
    }

    onEvent(handler: (message: ZCodeMessage) => void): void {
        this.eventHandler = handler
    }

    onClose(handler: (code: number | null, signal: string | null) => void): void {
        this.closeHandler = handler
    }

    onError(handler: (error: Error) => void): void {
        this.errorHandler = handler
    }

    kill(): void {
        if (!this.process || this.killed) return
        this.killed = true
        this.process.kill('SIGTERM')
    }

    /** Reject every in-flight request (terminal error or process exit). */
    rejectAll(error: Error): void {
        this.terminalError ??= error
        for (const [id, pending] of this.pending) {
            clearTimeout(pending.timer)
            this.pending.delete(id)
            pending.reject(error)
        }
    }

    protected handleLine(line: string): void {
        let parsed: ZCodeMessage
        try {
            parsed = JSON.parse(line) as ZCodeMessage
        } catch {
            logger.debug(`[zcode] Skipping malformed JSON: ${line.slice(0, 100)}`)
            return
        }

        const hasId = 'id' in parsed && parsed.id !== undefined
        const hasMethod = 'method' in parsed && typeof (parsed as { method?: unknown }).method === 'string'

        if (hasId && hasMethod) {
            // Server → client request: { id: "server-N", method, params }
            const req = parsed as { id: string | number; method: string; params?: Record<string, unknown> }
            this.serverRequestHandler?.(req.method, req.params ?? {}, String(req.id))
            return
        }

        if (hasId && ('result' in parsed || 'error' in parsed)) {
            // Response to a client request: { id, result } | { id, error }
            const res = parsed as {
                id: string | number
                result?: unknown
                error?: { code?: number; message?: string; data?: unknown }
            }
            const pending = this.pending.get(Number(res.id))
            if (pending) {
                clearTimeout(pending.timer)
                this.pending.delete(Number(res.id))
                if (res.error) {
                    pending.reject(new ZCodeRpcError(
                        res.error.message ?? `ZCode RPC ${pending.method} failed`,
                        res.error.code,
                        res.error.data,
                    ))
                } else {
                    pending.resolve(res.result)
                }
            }
            return
        }

        if (hasMethod) {
            // Notification / event: { method, params }
            this.eventHandler?.(parsed)
        }
    }
}