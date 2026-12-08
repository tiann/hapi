import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'

class FakeTerminalSocket {
    connected = false
    auth: unknown
    readonly emitted: Array<{ event: string; data: unknown }> = []
    private readonly handlers = new Map<string, (arg?: unknown) => void>()

    constructor(auth: unknown) {
        this.auth = auth
    }

    on(event: string, handler: (arg?: unknown) => void): this {
        this.handlers.set(event, handler)
        return this
    }

    emit(event: string, data: unknown): boolean {
        this.emitted.push({ event, data })
        return true
    }

    connect(): void {
        this.connected = true
        this.handlers.get('connect')?.()
    }

    disconnect(): void {
        this.connected = false
    }

    removeAllListeners(): void {
        this.handlers.clear()
    }

    trigger(event: string, arg?: unknown): void {
        this.handlers.get(event)?.(arg)
    }
}

let lastSocket: FakeTerminalSocket | null = null
let lastManagerOpts: Record<string, unknown> | null = null

vi.mock('socket.io-client', () => ({
    Manager: class {
        opts: Record<string, unknown>
        constructor(_url: string, opts: Record<string, unknown>) {
            this.opts = opts
            lastManagerOpts = opts
        }
        on(): this { return this }
        removeAllListeners(): void {}
        socket(_nsp: string, opts: { auth: unknown }): FakeTerminalSocket {
            lastSocket = new FakeTerminalSocket(opts.auth)
            return lastSocket
        }
    }
}))

import {
    TERMINAL_READY_TIMEOUT_MS,
    TERMINAL_RECONNECT_MAX_DELAY_MS,
    useTerminalSocket
} from './useTerminalSocket'

describe('useTerminalSocket', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        lastSocket = null
        lastManagerOpts = null
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    })

    afterEach(() => {
        vi.useRealTimers()
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    })

    it('caps reconnection backoff at 30s and times out if terminal:ready never arrives within 15s', () => {
        const { result } = renderHook(() => useTerminalSocket({
            baseUrl: 'http://hub.test',
            token: 'tok-1',
            sessionId: 'sess-1',
            terminalId: 'term-1',
        }))

        act(() => result.current.connect(80, 24))
        expect(lastManagerOpts?.reconnectionDelayMax).toBe(TERMINAL_RECONNECT_MAX_DELAY_MS)
        expect(TERMINAL_RECONNECT_MAX_DELAY_MS).toBe(30_000)
        expect(result.current.state.status).toBe('connecting')

        act(() => { vi.advanceTimersByTime(TERMINAL_READY_TIMEOUT_MS - 1) })
        expect(result.current.state.status).toBe('connecting')

        act(() => { vi.advanceTimersByTime(1) })
        expect(result.current.state).toEqual({
            status: 'error',
            error: 'Terminal startup timed out.',
        })
    })

    it('clears the ready timeout once terminal:ready lands and keeps socket alive on token renewal', () => {
        const { result, rerender } = renderHook(
            ({ token }) => useTerminalSocket({
                baseUrl: 'http://hub.test',
                token,
                sessionId: 'sess-1',
                terminalId: 'term-1',
            }),
            { initialProps: { token: 'tok-1' } }
        )

        act(() => result.current.connect(80, 24))
        act(() => lastSocket!.trigger('terminal:ready', { terminalId: 'term-1' }))
        expect(result.current.state).toEqual({ status: 'connected' })

        act(() => { vi.advanceTimersByTime(TERMINAL_READY_TIMEOUT_MS * 2) })
        expect(result.current.state).toEqual({ status: 'connected' })

        const disconnectSpy = vi.spyOn(lastSocket!, 'disconnect')
        rerender({ token: 'tok-2' })
        expect(lastSocket!.auth).toEqual({ token: 'tok-2' })
        expect(disconnectSpy).not.toHaveBeenCalled()
    })

    it('pauses reconnect while hidden and wakes on online / visible, and refreshes auth on 401', async () => {
        const onAuthError = vi.fn().mockResolvedValue('tok-refreshed')
        const { result } = renderHook(() => useTerminalSocket({
            baseUrl: 'http://hub.test',
            token: 'tok-expired',
            sessionId: 'sess-1',
            terminalId: 'term-1',
            onAuthError,
        }))

        act(() => result.current.connect(80, 24))
        // Simulate 401 connect_error -> awaits onAuthError -> updates socket.auth & reconnects.
        const connectSpy = vi.spyOn(lastSocket!, 'connect')
        lastSocket!.connected = false
        await act(async () => {
            lastSocket!.trigger('connect_error', new Error('401 Unauthorized'))
            await Promise.resolve()
        })

        expect(onAuthError).toHaveBeenCalledTimes(1)
        expect(lastSocket!.auth).toEqual({ token: 'tok-refreshed' })
        expect(connectSpy).toHaveBeenCalledTimes(1)

        // Going hidden while disconnected pauses manager reconnection.
        lastSocket!.connected = false
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })
        expect(lastManagerOpts?.reconnection).toBe(false)

        // Returning visible immediately restores reconnection and connects.
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })
        expect(lastManagerOpts?.reconnection).toBe(true)
        expect(connectSpy).toHaveBeenCalledTimes(2)
    })
})
