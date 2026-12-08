import { useCallback, useEffect, useRef, useState } from 'react'
import { Manager, type Socket } from 'socket.io-client'

export const AGENT_TERMINAL_RECONNECT_MAX_DELAY_MS = 30_000

type AgentTerminalConnectionState =
    | { status: 'idle' }
    | { status: 'connecting' }
    | { status: 'connected' }
    | { status: 'error'; error: string }

type UseAgentTerminalSocketOptions = {
    baseUrl: string
    token: string
    sessionId: string
    /** Optional auth refresh hook invoked when `connect_error` signals 401 / expired credentials. */
    onAuthError?: () => Promise<string | null>
}

type TerminalOutputPayload = {
    terminalId: string
    data: string
}

function isTerminalAuthError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? '')
    return /\b401\b|unauthorized|expired|invalid token|jwt/i.test(message)
}

function isDocumentHidden(): boolean {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden'
}

export function useAgentTerminalSocket(options: UseAgentTerminalSocketOptions): {
    state: AgentTerminalConnectionState
    connect: () => void
    disconnect: () => void
    resubscribe: () => void
    unsubscribe: () => void
    onOutput: (handler: (data: string) => void) => void
    resize: (cols: number, rows: number) => void
    sendInput: (data: string) => void
} {
    const [state, setState] = useState<AgentTerminalConnectionState>({ status: 'idle' })
    const socketRef = useRef<Socket | null>(null)
    const managerRef = useRef<Manager | null>(null)
    const outputHandlerRef = useRef<(data: string) => void>(() => {})
    const sessionIdRef = useRef(options.sessionId)
    const tokenRef = useRef(options.token)
    const baseUrlRef = useRef(options.baseUrl)
    const onAuthErrorRef = useRef(options.onAuthError)
    onAuthErrorRef.current = options.onAuthError
    const pausedForBackgroundRef = useRef(false)
    const refreshingAuthRef = useRef(false)
    // Whether the viewer currently wants the PTY streamed. Connecting alone must
    // NOT subscribe — SessionChat mounts this hidden for every PTY session, and
    // an unconditional subscribe-on-connect would stream the high-frequency raw
    // TUI even when the terminal is never opened. Subscribe is gated on this so
    // (re)connects only re-subscribe when the terminal is actually visible.
    const subscribedRef = useRef(false)

    useEffect(() => {
        sessionIdRef.current = options.sessionId
        baseUrlRef.current = options.baseUrl
    }, [options.sessionId, options.baseUrl])

    useEffect(() => {
        tokenRef.current = options.token
        const socket = socketRef.current
        if (!socket) {
            return
        }
        if (!options.token) {
            if (socket.connected) {
                socket.disconnect()
            }
            return
        }
        // Keep the live PTY connection intact across routine JWT renewals;
        // update `socket.auth` so any future reconnect presents the fresh token.
        socket.auth = { token: options.token }
    }, [options.token])

    useEffect(() => {
        if (typeof document === 'undefined' || typeof window === 'undefined') {
            return
        }
        const setManagerReconnection = (enabled: boolean) => {
            const opts = managerRef.current?.opts
            if (opts) {
                opts.reconnection = enabled
            }
        }
        const handleVisibilityChange = () => {
            const socket = socketRef.current
            if (!socket) return
            if (isDocumentHidden()) {
                if (!socket.connected) {
                    pausedForBackgroundRef.current = true
                    setManagerReconnection(false)
                    socket.disconnect()
                }
                return
            }
            if (pausedForBackgroundRef.current || !socket.connected) {
                pausedForBackgroundRef.current = false
                setManagerReconnection(true)
                if (!socket.connected && tokenRef.current) {
                    socket.auth = { token: tokenRef.current }
                    setState({ status: 'connecting' })
                    socket.connect()
                }
            }
        }
        const handleOnline = () => {
            if (isDocumentHidden()) return
            const socket = socketRef.current
            if (!socket || socket.connected || !tokenRef.current) return
            pausedForBackgroundRef.current = false
            setManagerReconnection(true)
            socket.auth = { token: tokenRef.current }
            setState({ status: 'connecting' })
            socket.connect()
        }
        document.addEventListener('visibilitychange', handleVisibilityChange)
        window.addEventListener('online', handleOnline)
        return () => {
            document.removeEventListener('visibilitychange', handleVisibilityChange)
            window.removeEventListener('online', handleOnline)
        }
    }, [])

    const connect = useCallback(() => {
        const token = tokenRef.current
        const sessionId = sessionIdRef.current

        if (!token || !sessionId) {
            setState({ status: 'error', error: 'Missing terminal credentials.' })
            return
        }

        if (socketRef.current) {
            const socket = socketRef.current
            socket.auth = { token }
            pausedForBackgroundRef.current = false
            if (managerRef.current?.opts) {
                managerRef.current.opts.reconnection = true
            }
            if (socket.connected) {
                setState({ status: 'connected' })
            } else {
                setState({ status: 'connecting' })
                socket.connect()
            }
            return
        }

        const manager = new Manager(baseUrlRef.current, {
            path: '/socket.io/',
            reconnection: true,
            reconnectionAttempts: Infinity,
            reconnectionDelay: 1000,
            reconnectionDelayMax: AGENT_TERMINAL_RECONNECT_MAX_DELAY_MS,
            transports: ['polling', 'websocket'],
            // Once a websocket upgrade has succeeded, reconnects go straight
            // to websocket instead of repeating the HTTP long-polling
            // handshake — several fewer round-trips through the relay tunnel
            // on every reconnect. First-ever connects keep the polling
            // fallback for networks that block websockets.
            rememberUpgrade: true,
            autoConnect: false
        })
        managerRef.current = manager
        const socket = manager.socket('/terminal', {
            auth: { token }
        })

        socketRef.current = socket
        pausedForBackgroundRef.current = false
        setState({ status: 'connecting' })

        if (typeof manager.on === 'function') {
            manager.on('reconnect_attempt', () => {
                if (socketRef.current !== socket) return
                if (isDocumentHidden()) {
                    pausedForBackgroundRef.current = true
                    if (manager.opts) manager.opts.reconnection = false
                    socket.disconnect()
                    return
                }
                socket.auth = { token: tokenRef.current }
                setState({ status: 'connecting' })
            })
        }

        socket.on('connect', () => {
            // Re-subscribe across reconnects only if the viewer still wants it,
            // reading the latest sessionId via ref rather than a stale closure.
            const currentSessionId = sessionIdRef.current
            if (subscribedRef.current && currentSessionId) {
                socket.emit('agent-terminal:subscribe', { sessionId: currentSessionId })
            }
            setState({ status: 'connected' })
        })

        socket.on('agent-terminal:output', (payload: TerminalOutputPayload) => {
            if (payload.terminalId !== 'agent') {
                return
            }
            outputHandlerRef.current(payload.data)
        })

        socket.on('connect_error', (error) => {
            const message = error instanceof Error ? error.message : 'Connection error'
            setState({ status: 'error', error: message })

            if (isDocumentHidden()) {
                pausedForBackgroundRef.current = true
                if (manager.opts) manager.opts.reconnection = false
                socket.disconnect()
                return
            }

            if (isTerminalAuthError(error) && onAuthErrorRef.current && !refreshingAuthRef.current) {
                refreshingAuthRef.current = true
                if (manager.opts) manager.opts.reconnection = false
                void onAuthErrorRef.current()
                    .then((refreshed) => {
                        if (socketRef.current !== socket) return
                        if (typeof refreshed === 'string' && refreshed) {
                            tokenRef.current = refreshed
                            socket.auth = { token: refreshed }
                        }
                        if (!isDocumentHidden() && tokenRef.current) {
                            if (manager.opts) manager.opts.reconnection = true
                            setState({ status: 'connecting' })
                            socket.connect()
                        } else {
                            pausedForBackgroundRef.current = true
                        }
                    })
                    .catch(() => {})
                    .finally(() => {
                        refreshingAuthRef.current = false
                    })
            }
        })

        socket.on('disconnect', (reason) => {
            if (reason === 'io client disconnect') {
                if (!pausedForBackgroundRef.current) {
                    setState({ status: 'idle' })
                }
                return
            }
            if (isDocumentHidden()) {
                pausedForBackgroundRef.current = true
                if (manager.opts) manager.opts.reconnection = false
                socket.disconnect()
                return
            }
            setState({ status: 'error', error: `Disconnected: ${reason}` })
        })

        socket.connect()
    }, [])

    const disconnect = useCallback(() => {
        const socket = socketRef.current
        const manager = managerRef.current
        pausedForBackgroundRef.current = false
        if (!socket) {
            return
        }
        if (typeof manager?.removeAllListeners === 'function') {
            manager.removeAllListeners()
        }
        socket.removeAllListeners()
        socket.disconnect()
        socketRef.current = null
        managerRef.current = null
        setState({ status: 'idle' })
    }, [])

    const resubscribe = useCallback(() => {
        subscribedRef.current = true
        const socket = socketRef.current
        const sessionId = sessionIdRef.current
        if (socket?.connected && sessionId) {
            socket.emit('agent-terminal:subscribe', { sessionId })
        }
    }, [])

    // Tell the hub we're no longer viewing, so the CLI can stop streaming the PTY
    // when no viewers remain. (Safe to miss — the runner keeps streaming until it
    // hears this, never the other way around, so a missed unsubscribe never
    // causes a black screen.)
    const unsubscribe = useCallback(() => {
        subscribedRef.current = false
        const socket = socketRef.current
        const sessionId = sessionIdRef.current
        if (socket?.connected && sessionId) {
            socket.emit('agent-terminal:unsubscribe', { sessionId })
        }
    }, [])

    const resize = useCallback((cols: number, rows: number) => {
        const socket = socketRef.current
        const sessionId = sessionIdRef.current
        if (!socket?.connected || !sessionId || cols < 1 || rows < 1) {
            return
        }
        socket.emit('agent-terminal:resize', { sessionId, cols, rows })
    }, [])

    const onOutput = useCallback((handler: (data: string) => void) => {
        outputHandlerRef.current = handler
    }, [])

    const sendInput = useCallback((data: string) => {
        const socket = socketRef.current
        const sessionId = sessionIdRef.current
        if (!socket?.connected || !sessionId || !data) {
            return
        }
        socket.emit('agent-terminal:input', { sessionId, data })
    }, [])

    return {
        state,
        connect,
        disconnect,
        resubscribe,
        unsubscribe,
        onOutput,
        resize,
        sendInput
    }
}
