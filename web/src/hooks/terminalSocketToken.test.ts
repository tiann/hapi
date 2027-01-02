import { renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { AuthProxyGate } from '@/api/authProxy'
import type { ApiClient } from '@/api/client'
import { useAgentTerminalSocket } from './useAgentTerminalSocket'
import { useTerminalSocket } from './useTerminalSocket'

type Auth = { token: string } | ((send: (data: { token: string }) => void) => void)

const { handshakes } = vi.hoisted(() => ({ handshakes: [] as string[] }))

vi.mock('socket.io-client', () => ({
    Manager: class {
        socket(_namespace: string, { auth }: { auth: Auth }) {
            const socket = {
                auth, active: false, connected: false,
                on() {}, emit() {}, disconnect() { socket.active = false },
                connect() {
                    socket.active = true
                    if (typeof socket.auth === 'function') socket.auth(data => handshakes.push(data.token))
                    else handshakes.push(socket.auth.token)
                },
            }
            return socket
        }
    }
}))

afterEach(() => { vi.unstubAllGlobals(); handshakes.length = 0 })

const hooks: Record<string, (options: { baseUrl: string; token: string; sessionId: string; api: ApiClient }) => { connect: (cols: number, rows: number) => void }> = {
    useTerminalSocket: options => useTerminalSocket({ ...options, terminalId: 'terminal' }),
    useAgentTerminalSocket,
}

it.each(Object.keys(hooks))('%s connects after redirects with the renewed token, before React passes it on', async name => {
    let token = 'expired'
    const redirectGate = new AuthProxyGate({
        probeUrl: 'https://hub.example/api/features',
        beforeResume: async () => { token = 'renewed'; return true },
    })
    vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
        if (init?.redirect === 'manual') return { type: 'opaqueredirect', status: 0, ok: false }
        throw new TypeError('Failed to fetch')
    }))
    await redirectGate.fetch('/api/a').catch(() => {})

    const api = { redirectGate, getAuthToken: () => token } as unknown as ApiClient
    const { result } = renderHook(() => hooks[name]!({ baseUrl: 'https://hub.example', token: 'expired', sessionId: 'session', api }))
    result.current.connect(80, 24)
    expect(handshakes).toEqual([])

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Missing authorization token' }, { status: 401 })))
    await redirectGate.probe()
    expect(handshakes).toEqual(['renewed'])
})
