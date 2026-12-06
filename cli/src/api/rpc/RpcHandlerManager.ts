/**
 * Generic RPC handler manager for session and machine clients
 * Manages RPC method registration and handler execution (no encryption).
 */

import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { logger as defaultLogger } from '@/ui/logger'
import type { RpcHandler, RpcHandlerConfig, RpcHandlerMap, RpcRequest } from './types'
import type { Socket } from 'socket.io-client'

function safeJsonParse(value: string): unknown {
    try {
        return JSON.parse(value) as unknown
    } catch {
        return null
    }
}

export class RpcHandlerManager {
    private handlers: RpcHandlerMap = new Map()
    private readonly activeCalls = new Map<string, AbortController>()
    private readonly scopePrefix: string
    private readonly logger: (message: string, data?: any) => void
    private socket: Socket | null = null

    constructor(config: RpcHandlerConfig) {
        this.scopePrefix = config.scopePrefix
        this.logger = config.logger || ((msg, data) => defaultLogger.debug(msg, data))
        // Pure in-memory zero-I/O liveness probe registered unconditionally on
        // both machine and session sockets for RpcGateway's stall watchdog.
        this.registerHandler(RPC_METHODS.Ping, () => ({ ok: true, ts: Date.now() }))
    }

    registerHandler<TRequest = any, TResponse = any>(
        method: string,
        handler: RpcHandler<TRequest, TResponse>
    ): void {
        const prefixedMethod = this.getPrefixedMethod(method)

        this.handlers.set(prefixedMethod, handler)

        if (this.socket) {
            this.socket.emit('rpc-register', { method: prefixedMethod })
        }
    }

    cancelRequest(callId: string): boolean {
        const controller = this.activeCalls.get(callId)
        if (!controller) {
            return false
        }
        this.activeCalls.delete(callId)
        controller.abort()
        return true
    }

    async handleRequest(request: RpcRequest): Promise<string> {
        const callId = typeof request.callId === 'string' && request.callId.length > 0 ? request.callId : undefined
        const controller = callId ? new AbortController() : undefined
        if (callId && controller) {
            this.activeCalls.set(callId, controller)
        }
        try {
            const handler = this.handlers.get(request.method)
            if (!handler) {
                this.logger('[RPC] [ERROR] Method not found', { method: request.method })
                return JSON.stringify({ error: 'Method not found' })
            }

            const params = safeJsonParse(request.params)
            const result = await handler(params as any, controller ? { signal: controller.signal, callId } : undefined)
            return JSON.stringify(result)
        } catch (error) {
            const details = error instanceof Error
                ? { message: error.message, stack: error.stack }
                : { error: String(error) }
            this.logger('[RPC] [ERROR] Error handling request', details)
            return JSON.stringify({
                error: error instanceof Error ? error.message : 'Unknown error'
            })
        } finally {
            if (callId && this.activeCalls.get(callId) === controller) {
                this.activeCalls.delete(callId)
            }
        }
    }

    onSocketConnect(socket: Socket): void {
        this.socket = socket
        for (const [prefixedMethod] of this.handlers) {
            socket.emit('rpc-register', { method: prefixedMethod })
        }
    }

    onSocketDisconnect(): void {
        this.socket = null
        for (const controller of this.activeCalls.values()) {
            controller.abort()
        }
        this.activeCalls.clear()
    }

    getHandlerCount(): number {
        return this.handlers.size
    }

    hasHandler(method: string): boolean {
        const prefixedMethod = this.getPrefixedMethod(method)
        return this.handlers.has(prefixedMethod)
    }

    clearHandlers(): void {
        this.handlers.clear()
        this.logger('Cleared all RPC handlers')
    }

    private getPrefixedMethod(method: string): string {
        return `${this.scopePrefix}:${method}`
    }
}

export function createRpcHandlerManager(config: RpcHandlerConfig): RpcHandlerManager {
    return new RpcHandlerManager(config)
}
