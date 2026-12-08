import { describe, expect, it, vi } from 'vitest'
import type { Socket } from 'socket.io-client'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { RpcHandlerManager } from './RpcHandlerManager'

describe('RpcHandlerManager', () => {
    it('auto-registers zero-I/O ping handler on construction and emits rpc-register on connect', async () => {
        const manager = new RpcHandlerManager({ scopePrefix: 'session-1' })
        expect(manager.hasHandler(RPC_METHODS.Ping)).toBe(true)

        const raw = await manager.handleRequest({
            method: `session-1:${RPC_METHODS.Ping}`,
            params: '{}'
        })
        const parsed = JSON.parse(raw) as { ok?: boolean; ts?: number }
        expect(parsed.ok).toBe(true)
        expect(typeof parsed.ts).toBe('number')

        const emit = vi.fn()
        manager.onSocketConnect({ emit } as unknown as Socket)
        expect(emit).toHaveBeenCalledWith('rpc-register', { method: `session-1:${RPC_METHODS.Ping}` })
    })

    it('passes AbortSignal context for requests with callId and aborts on cancelRequest', async () => {
        const manager = new RpcHandlerManager({ scopePrefix: 'session-1' })
        let observedSignal: AbortSignal | undefined
        let resolveWork!: (value: unknown) => void

        manager.registerHandler('slow-op', async (_params, context) => {
            observedSignal = context?.signal
            return await new Promise((resolve) => {
                resolveWork = resolve
                context?.signal?.addEventListener('abort', () => resolve({ aborted: true }), { once: true })
            })
        })

        const pending = manager.handleRequest({
            method: 'session-1:slow-op',
            params: '{}',
            callId: 'call-123'
        })

        expect(observedSignal).toBeDefined()
        expect(observedSignal?.aborted).toBe(false)
        expect(manager.cancelRequest('call-123')).toBe(true)
        expect(observedSignal?.aborted).toBe(true)
        // Second cancel for same callId is a no-op.
        expect(manager.cancelRequest('call-123')).toBe(false)

        const raw = await pending
        expect(JSON.parse(raw)).toEqual({ aborted: true })
        resolveWork({ done: true })
    })

    it('aborts in-flight calls when socket disconnects', async () => {
        const manager = new RpcHandlerManager({ scopePrefix: 'machine-1' })
        let signalAborted = false
        manager.registerHandler('long-scan', async (_params, context) => {
            return await new Promise((resolve) => {
                context?.signal?.addEventListener('abort', () => {
                    signalAborted = true
                    resolve({ cancelled: true })
                }, { once: true })
            })
        })

        const pending = manager.handleRequest({
            method: 'machine-1:long-scan',
            params: '{}',
            callId: 'call-disconnect'
        })

        manager.onSocketDisconnect()
        const raw = await pending
        expect(signalAborted).toBe(true)
        expect(JSON.parse(raw)).toEqual({ cancelled: true })
    })
})
