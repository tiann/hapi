import { useCallback, useEffect, useRef, useState } from 'react'
import { Manager, type Socket } from 'socket.io-client'

export const TERMINAL_RECONNECT_MAX_DELAY_MS = 30_000
export const TERMINAL_READY_TIMEOUT_MS = 15_000

type TerminalConnectionState =
    | { status: 'idle' }
    | { status: 'connecting' }
    | { status: 'connected' }
    | { status: 'error'; error: string }

type UseTerminalSocketOptions = {
    baseUrl: string
    token: string
    sessionId: string
    terminalId: string
    /** Optional auth refresh hook invoked when `connect_error` signals 401 / expired credentials. */
    onAuthError?: () => Promise<string | null>
}

function isTerminalAuthError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? '')
    return /\b401\b|unauthorized|expired|invalid token|jwt/i.test(message)
}

function isDocumentHidden(): boolean {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden'
}

type TerminalReadyPayload = {
    terminalId: string
}

type TerminalOutputPayload = {
    terminalId: string
    data: string
}

type TerminalExitPayload = {
    terminalId: string
    code: number | null
    signal: string | null
}

type TerminalErrorPayload = {
    terminalId: string
    message: string
}

export function useTerminalSocket(options: UseTerminalSocketOptions): {
    state: TerminalConnectionState
    connect: (cols: number, rows: number) => void
    write: (data: string) => void
    resize: (cols: number, rows: number) => void
    disconnect: () => void
    onOutput: (handler: (data: string) => void) => void
    onExit: (handler: (code: number | null, signal: string | null) => void) => void
} {
    const [state, setState] = useState<TerminalConnectionState>({ status: 'idle' })
    const socketRef = useRef<Socket | null>(null)
    const managerRef = useRef<Manager | null>(null)
    const outputHandlerRef = useRef<(data: string) => void>(() => {})
    const exitHandlerRef = useRef<(code: number | null, signal: string | null) => void>(() => {})
    const sessionIdRef = useRef(options.sessionId)
    const terminalIdRef = useRef(options.terminalId)
    const tokenRef = useRef(options.token)
    const baseUrlRef = useRef(options.baseUrl)
    const onAuthErrorRef = useRef(options.onAuthError)
    onAuthErrorRef.current = options.onAuthError
    const lastSizeRef = useRef<{ cols: number; rows: number } | null>(null)
    const readyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const pausedForBackgroundRef = useRef(false)
    const refreshingAuthRef = useRef(false)

    const clearReadyTimer = useCallback(() => {
        if (readyTimerRef.current !== null) {
            clearTimeout(readyTimerRef.current)
            readyTimerRef.current = null
        }
    }, [])

    useEffect(() => {
        sessionIdRef.current = options.sessionId
        terminalIdRef.current = options.terminalId
        baseUrlRef.current = options.baseUrl
    }, [options.sessionId, options.terminalId, options.baseUrl])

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
        // Keep active PTY sessions connected across routine JWT renewals;
        // update `socket.auth` so subsequent reconnects use the fresh token.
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

    const isCurrentTerminal = useCallback((terminalId: string) => terminalId === terminalIdRef.current, [])

    const setErrorState = useCallback((message: string) => {
        clearReadyTimer()
        setState({ status: 'error', error: message })
    }, [clearReadyTimer])

    const emitCreate = useCallback((socket: Socket, size: { cols: number; rows: number }) => {
        clearReadyTimer()
        readyTimerRef.current = setTimeout(() => {
            readyTimerRef.current = null
            if (socketRef.current !== socket) return
            setState({ status: 'error', error: 'Terminal startup timed out.' })
        }, TERMINAL_READY_TIMEOUT_MS)
        socket.emit('terminal:create', {
            sessionId: sessionIdRef.current,
            terminalId: terminalIdRef.current,
            cols: size.cols,
            rows: size.rows
        })
    }, [clearReadyTimer])

    const connect = useCallback((cols: number, rows: number) => {
        lastSizeRef.current = { cols, rows }
        const token = tokenRef.current
        const sessionId = sessionIdRef.current
        const terminalId = terminalIdRef.current

        if (!token || !sessionId || !terminalId) {
            setErrorState('Missing terminal credentials.')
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
                setState({ status: 'connecting' })
                emitCreate(socket, { cols, rows })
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
            reconnectionDelayMax: TERMINAL_RECONNECT_MAX_DELAY_MS,
            transports: ['polling', 'websocket'],
            // Skip the HTTP long-polling phase on reconnects once a websocket
            // upgrade has succeeded — see useAgentTerminalSocket.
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
            const size = lastSizeRef.current ?? { cols, rows }
            setState({ status: 'connecting' })
            emitCreate(socket, size)
        })

        socket.on('terminal:ready', (payload: TerminalReadyPayload) => {
            if (!isCurrentTerminal(payload.terminalId)) {
                return
            }
            clearReadyTimer()
            setState({ status: 'connected' })
        })

        socket.on('terminal:output', (payload: TerminalOutputPayload) => {
            if (!isCurrentTerminal(payload.terminalId)) {
                return
            }
            outputHandlerRef.current(payload.data)
        })

        socket.on('terminal:exit', (payload: TerminalExitPayload) => {
            if (!isCurrentTerminal(payload.terminalId)) {
                return
            }
            exitHandlerRef.current(payload.code, payload.signal)
            setErrorState('Terminal exited.')
        })

        socket.on('terminal:error', (payload: TerminalErrorPayload) => {
            if (!isCurrentTerminal(payload.terminalId)) {
                return
            }
            setErrorState(payload.message)
        })

        socket.on('connect_error', (error) => {
            const message = error instanceof Error ? error.message : 'Connection error'
            setErrorState(message)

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
            clearReadyTimer()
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
            setErrorState(`Disconnected: ${reason}`)
        })

        socket.connect()
    }, [clearReadyTimer, emitCreate, setErrorState, isCurrentTerminal])

    const write = useCallback((data: string) => {
        const socket = socketRef.current
        if (!socket || !socket.connected) {
            return
        }
        socket.emit('terminal:write', { terminalId: terminalIdRef.current, data })
    }, [])

    const resize = useCallback((cols: number, rows: number) => {
        lastSizeRef.current = { cols, rows }
        const socket = socketRef.current
        if (!socket || !socket.connected) {
            return
        }
        socket.emit('terminal:resize', { terminalId: terminalIdRef.current, cols, rows })
    }, [])

    const disconnect = useCallback(() => {
        clearReadyTimer()
        pausedForBackgroundRef.current = false
        const socket = socketRef.current
        const manager = managerRef.current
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
    }, [clearReadyTimer])

    const onOutput = useCallback((handler: (data: string) => void) => {
        outputHandlerRef.current = handler
    }, [])

    const onExit = useCallback((handler: (code: number | null, signal: string | null) => void) => {
        exitHandlerRef.current = handler
    }, [])

    return {
        state,
        connect,
        write,
        resize,
        disconnect,
        onOutput,
        onExit
    }
}
