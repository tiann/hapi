import type { Socket } from 'socket.io-client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AuthProxyGate } from '@/api/authProxy'
import { pauseSocketWhileRedirected } from './redirectPausedSocket'

class FakeSocket {
    connected = false
    active = false
    readonly handlers = new Map<string, () => void>()
    readonly connect = vi.fn(() => { this.active = true })
    readonly disconnect = vi.fn(() => { this.active = false; this.connected = false })
    on(event: string, handler: () => void) { this.handlers.set(event, handler) }
    fail() { this.handlers.get('connect_error')!() }
    lose() { this.connected = false; this.handlers.get('disconnect')!() }
}

let gate: AuthProxyGate
let socket: FakeSocket
let connection: ReturnType<typeof pauseSocketWhileRedirected>

const redirectFetch = () => {
    vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
        if (init?.redirect === 'manual') return { type: 'opaqueredirect', status: 0, ok: false }
        throw new TypeError('Failed to fetch')
    }))
}
const startRedirects = async () => {
    redirectFetch()
    await gate.fetch('/api/a').catch(() => {})
    expect(gate.isRedirected()).toBe(true)
}
const endRedirects = async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Missing authorization token' }, { status: 401 })))
    await gate.probe()
    expect(gate.isRedirected()).toBe(false)
}

beforeEach(() => {
    gate = new AuthProxyGate({ probeUrl: 'https://hub.example/api/features' })
    socket = new FakeSocket()
    connection = pauseSocketWhileRedirected(socket as unknown as Socket, gate)
})

afterEach(() => { vi.unstubAllGlobals() })

it('stops a socket that is retrying and connects it afterwards', async () => {
    connection.connect()
    await startRedirects()
    expect(socket.disconnect).toHaveBeenCalledTimes(1)

    await endRedirects()
    expect(socket.connect).toHaveBeenCalledTimes(2)
})

it('keeps an open connection, but does not retry once it is lost', async () => {
    connection.connect()
    socket.connected = true
    await startRedirects()
    expect(socket.disconnect).not.toHaveBeenCalled()

    socket.lose()
    expect(socket.disconnect).toHaveBeenCalledTimes(1)
    await endRedirects()
    expect(socket.connect).toHaveBeenCalledTimes(2)
})

it('finds out by itself that its attempts are redirected', async () => {
    connection.connect()
    redirectFetch()
    socket.fail()
    await vi.waitFor(() => expect(gate.isRedirected()).toBe(true))
    expect(socket.disconnect).toHaveBeenCalledTimes(1)
    await endRedirects()
    expect(socket.connect).toHaveBeenCalledTimes(2)
})

it('checks once at a time and stops when the page behind the redirect does not answer', async () => {
    connection.connect()
    let giveUp!: (error: Error) => void
    vi.stubGlobal('fetch', vi.fn((_input: unknown, init?: RequestInit) => init?.redirect === 'manual'
        ? Promise.resolve({ type: 'opaqueredirect', status: 0, ok: false })
        : new Promise((_resolve, reject) => { giveUp = reject })))
    socket.fail()
    await vi.waitFor(() => expect(giveUp).toBeDefined())
    socket.fail()
    socket.fail()
    expect(fetch).toHaveBeenCalledTimes(2)

    giveUp(new DOMException('', 'TimeoutError'))
    await vi.waitFor(() => expect(gate.isRedirected()).toBe(true))
    expect(socket.disconnect).toHaveBeenCalledTimes(1)
})

it('keeps retrying after another kind of failure', async () => {
    connection.connect()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })))
    socket.fail()
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    await Promise.resolve()
    expect(socket.disconnect).not.toHaveBeenCalled()

    socket.active = false
    socket.fail()
    expect(fetch).toHaveBeenCalledTimes(1)
})

it('connects a new socket only after the redirects', async () => {
    await startRedirects()
    connection.connect()
    expect(socket.connect).not.toHaveBeenCalled()
    await endRedirects()
    expect(socket.connect).toHaveBeenCalledTimes(1)
})

it('leaves a socket alone that does not retry or was released', async () => {
    connection.connect()
    socket.active = false
    await startRedirects()
    await endRedirects()
    expect(socket.connect).toHaveBeenCalledTimes(1)

    await startRedirects()
    connection.connect()
    connection.release()
    await endRedirects()
    expect(socket.connect).toHaveBeenCalledTimes(1)
})
