import type { Socket } from 'socket.io-client'
import type { AuthProxyGate } from '@/api/authProxy'

/**
 * Keeps a socket from connecting while requests are redirected. socket.io retries every few seconds,
 * and a sign-in gateway starts a login for each attempt.
 */
export function pauseSocketWhileRedirected(socket: Socket, gate: AuthProxyGate | undefined): {
    connect: () => void
    release: () => void
} {
    let isWaiting = false
    const connect = () => {
        isWaiting = gate?.isRedirected() ?? false
        if (!isWaiting) socket.connect()
    }
    const pause = () => {
        // An inactive socket doesn't retry.
        if (!gate?.isRedirected() || socket.connected || !socket.active) return
        isWaiting = true
        socket.disconnect()
    }
    socket.on('connect_error', () => {
        // In a hidden tab, nothing else might notice the redirects.
        if (gate && !gate.isRedirected() && socket.active) void gate.check()
        else pause()
    })
    socket.on('disconnect', pause)
    const release = gate?.subscribe(() => {
        if (gate.isRedirected()) pause()
        else if (isWaiting) connect()
    })
    return { connect, release: () => release?.() }
}
