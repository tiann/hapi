import WebSocket from 'ws'
import { logger } from '@/ui/logger'

/**
 * Client for the ZCode runtime daemon's app-server surface — the codex
 * `app-server-control.sock` equivalent for the zcode flavor (path A live sync).
 *
 * The daemon (`zcode-server serve`) listens on a TCP port (see
 * `~/.zcode/server/run/status.json`). Port 45893 is sniffed by first byte into
 * three faces: HTTP API (Bearer ingress-token), `WS /ws` (this client), and raw
 * TCP (proxy-stdio pipe). The WS face carries **zcode-protocol-v4**:
 *
 *   SocketProtocol frame  = 13-byte header + body
 *     header: type(u8)=1 Regular | id(u32BE)=0 | ack(u32BE)=0 | length(u32BE)
 *     body:   serialize([msgType, rpcId, channel?, method?]) ++ serialize(args)
 *
 *   ChannelServer RPC msgTypes:
 *     100 Promise       client → server request   (channel, method, args[])
 *     102 EventListen   client → server subscribe (args[] → 204 stream)
 *     200 Initialize    server → client (proactive on connect)
 *     201 PromiseSuccess / 202 PromiseError / 203 PromiseErrorObj
 *     204 EventFire / 205 EventError
 *
 *   serialize = tagged binary + VQL (LEB128) varints:
 *     0 Undefined · 1 String(len+utf8) · 2 Buffer · 3 VSBuffer · 4 Array(count+els)
 *     5 Object(VQL jsonLen + JSON.stringify) · 6 Int(VQL)
 *
 * NOTE: `ProxyChannel.call` does `target2.apply(handler, args || [])`, so the
 * request `args` MUST be an array (a bare object is read as an empty array-like
 * and the method receives `undefined`).
 *
 * Protocol source: server-core.js SocketProtocol(:24018) / ChannelServer(:24104)
 * / serialize(:23863). Cracked + live-probed 2026-12-13 (路 A 截 1/截 2);
 * see docs/PATH_A_ZCODE_DAEMON_SOCKET.md.
 */

// ---------------------------------------------------------------------------
// codec
// ---------------------------------------------------------------------------

/** LEB128 variable-length int (high bit = continuation), matches writeInt32VQL. */
function vql(n: number): number[] {
    if (n === 0) return [0]
    const out: number[] = []
    let v = n
    while (v !== 0) {
        let b = v & 127
        v = v >>> 7
        if (v > 0) b |= 128
        out.push(b)
    }
    return out
}

const enum Tag {
    Undefined = 0,
    String = 1,
    Buffer = 2,
    VSBuffer = 3,
    Array = 4,
    Object = 5,
    Int = 6,
}

/** Serialize a value into the tagged binary wire format. */
function ser(d: unknown): number[] {
    if (d === undefined || d === null) return [Tag.Undefined]
    if (typeof d === 'string') {
        const b = Buffer.from(d, 'utf8')
        return [Tag.String, ...vql(b.length), ...b]
    }
    if (Array.isArray(d)) return [Tag.Array, ...vql(d.length), ...d.flatMap(ser)]
    if (typeof d === 'number' && (d | 0) === d) return [Tag.Int, ...vql(d)]
    const j = Buffer.from(JSON.stringify(d), 'utf8')
    return [Tag.Object, ...vql(j.length), ...j]
}

function readVql(b: Buffer, o: number): [number, number] {
    let v = 0
    let sh = 0
    let p = o
    for (;;) {
        const c = b[p++]
        v |= (c & 127) << sh
        if (!(c & 128)) break
        sh += 7
    }
    return [v >>> 0, p]
}

/** Deserialize one tagged value from `b` at offset `o`; returns [value, nextOffset]. */
function deser(b: Buffer, o: number): [unknown, number] {
    const t = b[o]
    switch (t) {
        case Tag.Undefined:
            return [undefined, o + 1]
        case Tag.String: {
            const [len, n] = readVql(b, o + 1)
            return [b.subarray(n, n + len).toString('utf8'), n + len]
        }
        case Tag.Buffer:
        case Tag.VSBuffer: {
            const [len, n] = readVql(b, o + 1)
            return [b.subarray(n, n + len), n + len]
        }
        case Tag.Int: {
            const [v, n] = readVql(b, o + 1)
            return [v, n]
        }
        case Tag.Object: {
            const [len, n] = readVql(b, o + 1)
            return [JSON.parse(b.subarray(n, n + len).toString('utf8')), n + len]
        }
        case Tag.Array: {
            const [count, n] = readVql(b, o + 1)
            let p = n
            const arr: unknown[] = []
            for (let i = 0; i < count; i++) {
                const [v, p2] = deser(b, p)
                arr.push(v)
                p = p2
            }
            return [arr, p]
        }
        default:
            return [`?tag=${t}`, o + 1]
    }
}

const HEADER_SIZE = 13

/** Wrap a serialized body in a Regular SocketProtocol frame. */
function frame(body: Buffer): Buffer {
    const f = Buffer.alloc(HEADER_SIZE + body.length)
    f.writeUInt8(1, 0) // type = Regular
    f.writeUInt32BE(0, 1) // id = 0
    f.writeUInt32BE(0, 5) // ack = 0
    f.writeUInt32BE(body.length, 9)
    body.copy(f, HEADER_SIZE)
    return f
}

function encodeRequest(id: number, channel: string, method: string, args: unknown[]): Buffer {
    return frame(Buffer.concat([Buffer.from(ser([100, id, channel, method])), Buffer.from(ser(args))]))
}

function encodeListen(id: number, channel: string, method: string, args: unknown[]): Buffer {
    return frame(Buffer.concat([Buffer.from(ser([102, id, channel, method])), Buffer.from(ser(args))]))
}

/** Decode a received frame body (after the 13-byte header) into {type, id, data}. */
function decodeBody(body: Buffer): { type: number; id: number | undefined; data: unknown } {
    const [header, end] = deser(body, 0)
    const h = header as unknown[]
    const type = h[0] as number
    const id = h.length > 1 ? (h[1] as number) : undefined
    let data: unknown
    try {
        const [d] = deser(body, end)
        data = d
    } catch {
        data = undefined
    }
    return { type, id, data }
}

// ---------------------------------------------------------------------------
// client
// ---------------------------------------------------------------------------

const enum Msg {
    Promise = 100,
    PromiseCancel = 101,
    EventListen = 102,
    EventDispose = 103,
    Initialize = 200,
    PromiseSuccess = 201,
    PromiseError = 202,
    PromiseErrorObj = 203,
    EventFire = 204,
    EventError = 205,
}

export class ZCodeDaemonRpcError extends Error {
    constructor(
        message: string,
        readonly rpcType: Msg,
        readonly data?: unknown,
    ) {
        super(message)
        this.name = 'ZCodeDaemonRpcError'
    }
}

type Pending = {
    method: string
    channel: string
    resolve: (data: unknown) => void
    reject: (error: Error) => void
}

type Subscription = {
    method: string
    channel: string
    handler: (data: unknown) => void
}

export interface ZCodeDaemonClientOptions {
    /** `ws://host:port/ws` of the daemon (status.json port). */
    url: string
    /** Bearer token from `~/.zcode/server/run/ingress-token`. */
    token: string
    /** Default channel for request()/listen() when not specified per-call. */
    channel?: string
    /**
     * Auto-reconnect on unexpected close. The daemon supervisor can restart the
     * core (e.g. SIGSEGV), which drifts the listen port; without this the WS
     * connection dies forever and every consumer (mirror runner, event tail)
     * freezes. Backoff 1s→15s, unbounded attempts.
     */
    reconnect?: boolean
    /**
     * Re-resolve the endpoint before each reconnect attempt (status.json port
     * drift). Defaults to the original url/token when absent.
     */
    reResolve?: () => Promise<{ url: string; token: string }>
}

/**
 * Bidirectional ChannelServer RPC client over the daemon WS `/ws`.
 *
 * Mirrors `ZCodeTransport`'s handler shape (onEvent / onClose / onError) but the
 * wire is SocketProtocol binary frames + tagged serialization instead of JSON-RPC
 * text lines. Request/response are correlated by the rpc id carried inside the
 * frame body; EventListen subscriptions stream back as 204 EventFire frames keyed
 * by the same id.
 */
export class ZCodeDaemonClient {
    private socket: WebSocket | null = null
    private idCounter = 0
    private readonly pending = new Map<number, Pending>()
    private readonly subscriptions = new Map<number, Subscription>()
    private eventHandler: ((method: string, channel: string, data: unknown) => void) | null = null
    private closeHandler: ((code: number) => void) | null = null
    private errorHandler: ((error: Error) => void) | null = null
    private initialized = false
    private readonly initWaiters: Array<() => void> = []
    private reconnectHandler: (() => void) | null = null
    private intentionalClose = false
    private reconnecting = false
    /** Live endpoint (updated by reResolve on each reconnect attempt). */
    private currentUrl: string | null = null
    private currentToken: string | null = null

    constructor(private readonly options: ZCodeDaemonClientOptions) {}

    /** Open the WS, authenticate with the Bearer token, wait for the server's Initialize(200). */
    async connect(): Promise<void> {
        const url = this.currentUrl ?? this.options.url
        const token = this.currentToken ?? this.options.token
        const socket = new WebSocket(url, {
            headers: { Authorization: `Bearer ${token}` },
        })
        socket.binaryType = 'nodebuffer'
        this.socket = socket
        // A fresh socket means a fresh server connection: Initialize(200) comes
        // again and must be awaited anew (reconnect path).
        this.initialized = false

        await new Promise<void>((resolve, reject) => {
            let settled = false
            socket.once('open', () => {
                settled = true
                resolve()
            })
            socket.once('error', (err) => {
                if (!settled) {
                    settled = true
                    reject(err)
                }
            })
        })

        socket.on('message', (raw: Buffer) => this.handleFrame(raw))
        socket.on('close', (code) => {
            this.socket = null
            this.flushAll(new ZCodeDaemonRpcError('daemon connection closed', Msg.PromiseError))
            this.closeHandler?.(code)
            if (this.options.reconnect && !this.intentionalClose && !this.reconnecting) {
                logger.debug(`[ZCodeDaemonClient] socket closed (code=${code}) — reconnecting`)
                void this.reconnectLoop()
            }
        })
        socket.on('error', (err) => {
            logger.debug(`[ZCodeDaemonClient] WS error: ${err.message}`)
            this.errorHandler?.(err)
        })
    }

    /**
     * Backoff-reconnect loop (1s→15s, unbounded). Each attempt optionally
     * re-resolves the endpoint first — the daemon supervisor restarts the core
     * on a new random port, so the stale url alone would never come back.
     */
    private async reconnectLoop(): Promise<void> {
        this.reconnecting = true
        let attempt = 0
        try {
            for (;;) {
                attempt++
                const delay = Math.min(1000 * 2 ** (attempt - 1), 15_000)
                await new Promise<void>((r) => setTimeout(r, delay))
                if (this.intentionalClose) break
                try {
                    if (this.options.reResolve) {
                        const ep = await this.options.reResolve()
                        this.currentUrl = ep.url
                        this.currentToken = ep.token
                    }
                    await this.connect()
                    await this.waitInitialized()
                    if (this.intentionalClose) {
                        // disconnect() landed mid-attempt; drop the new socket.
                        this.socket?.close()
                        this.socket = null
                        break
                    }
                    this.reconnecting = false
                    logger.debug(`[ZCodeDaemonClient] reconnected (attempt ${attempt})`)
                    this.reconnectHandler?.()
                    return
                } catch (err) {
                    logger.debug(`[ZCodeDaemonClient] reconnect attempt ${attempt} failed: ${(err as Error).message}`)
                }
            }
        } finally {
            this.reconnecting = false
        }
    }

    /** Resolves once the server has sent its proactive Initialize(200) frame. */
    waitInitialized(): Promise<void> {
        if (this.initialized) return Promise.resolve()
        return new Promise<void>((resolve) => this.initWaiters.push(resolve))
    }

    private handleFrame(raw: Buffer): void {
        // Skip the 13-byte SocketProtocol header; the rpc message lives in the body.
        let body = raw
        if (raw.length >= HEADER_SIZE && raw.readUInt8(0) === 1) {
            const len = raw.readUInt32BE(9)
            body = raw.subarray(HEADER_SIZE, HEADER_SIZE + len)
        }
        let msg: ReturnType<typeof decodeBody>
        try {
            msg = decodeBody(body)
        } catch (err) {
            logger.debug(`[ZCodeDaemonClient] frame decode error: ${(err as Error).message}`)
            return
        }
        const { type, id, data } = msg

        switch (type) {
            case Msg.Initialize:
                this.initialized = true
                for (const w of this.initWaiters.splice(0)) w()
                return
            case Msg.PromiseSuccess: {
                const p = id !== undefined ? this.pending.get(id) : undefined
                if (id !== undefined) this.pending.delete(id)
                p?.resolve(data)
                return
            }
            case Msg.PromiseError:
            case Msg.PromiseErrorObj: {
                const p = id !== undefined ? this.pending.get(id) : undefined
                if (id !== undefined) this.pending.delete(id)
                const payload = data as { message?: string; name?: string; stack?: string[] } | undefined
                p?.reject(
                    new ZCodeDaemonRpcError(
                        payload?.message ?? `RPC error (type ${type})`,
                        type,
                        data,
                    ),
                )
                return
            }
            case Msg.EventFire: {
                const sub = id !== undefined ? this.subscriptions.get(id) : undefined
                if (sub) {
                    sub.handler(data)
                    this.eventHandler?.(sub.method, sub.channel, data)
                }
                return
            }
            case Msg.EventError: {
                const sub = id !== undefined ? this.subscriptions.get(id) : undefined
                const payload = data as { message?: string } | undefined
                this.eventHandler?.(sub?.method ?? '?', sub?.channel ?? '?', {
                    __eventError: true,
                    message: payload?.message,
                })
                return
            }
            default:
                logger.debug(`[ZCodeDaemonClient] unhandled msg type ${type}`)
        }
    }

    /** Send a Promise(100) request and await the matching 201/202. */
    request(method: string, args: unknown[] = [], channel?: string): Promise<unknown> {
        const ch = channel ?? this.options.channel ?? 'zcode-agent'
        const socket = this.socket
        if (!socket || socket.readyState !== WebSocket.OPEN) {
            return Promise.reject(new ZCodeDaemonRpcError('daemon socket not open', Msg.PromiseError))
        }
        const id = this.nextId()
        return new Promise<unknown>((resolve, reject) => {
            this.pending.set(id, { method, channel: ch, resolve, reject })
            socket.send(encodeRequest(id, ch, method, args))
        })
    }

    /**
     * Subscribe via EventListen(102). Events stream back as 204 EventFire frames
     * correlated by this subscription id. Returns a dispose handle.
     */
    listen(
        method: string,
        args: unknown[] = [],
        handler: (data: unknown) => void,
        channel?: string,
    ): { dispose(): void; id: number } {
        const ch = channel ?? this.options.channel ?? 'zcode-agent'
        const socket = this.socket
        if (!socket || socket.readyState !== WebSocket.OPEN) {
            throw new ZCodeDaemonRpcError('daemon socket not open for listen', Msg.EventListen)
        }
        const id = this.nextId()
        this.subscriptions.set(id, { method, channel: ch, handler })
        socket.send(encodeListen(id, ch, method, args))
        return {
            id,
            dispose: () => {
                this.subscriptions.delete(id)
                if (socket.readyState === WebSocket.OPEN) {
                    // 103 EventDispose tears the subscription down server-side.
                    socket.send(frame(Buffer.from(ser([103, id]))))
                }
            },
        }
    }

    private nextId(): number {
        // rpc id travels as an Int (writeInt32VQL); keep within signed-32 so the
        // serializer stays on the Int tag rather than falling back to JSON.
        this.idCounter = (this.idCounter + 1) & 0x7fffffff
        return this.idCounter
    }

    private flushAll(error: Error): void {
        for (const p of this.pending.values()) p.reject(error)
        this.pending.clear()
    }

    onEvent(handler: (method: string, channel: string, data: unknown) => void): void {
        this.eventHandler = handler
    }
    onClose(handler: (code: number) => void): void {
        this.closeHandler = handler
    }
    onError(handler: (error: Error) => void): void {
        this.errorHandler = handler
    }
    /** Fired after a successful auto-reconnect (Initialize awaited). */
    onReconnect(handler: () => void): void {
        this.reconnectHandler = handler
    }

    disconnect(): void {
        this.intentionalClose = true
        const socket = this.socket
        this.socket = null
        this.pending.clear()
        this.subscriptions.clear()
        try {
            socket?.close()
        } catch {
            /* already closing */
        }
    }
}