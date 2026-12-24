import type { Socket } from 'socket.io'

export type RpcScope = 'session' | 'machine'

/**
 * Registry key of a wire method (`<targetId>:<name>`). The method alone is ambiguous: clients choose
 * their ids, so a session id can equal a machine id, and a machine id can contain a colon.
 */
export function rpcKey(scope: RpcScope, targetId: string, method: string): string {
    return JSON.stringify([scope, targetId, method])
}

export class RpcRegistry {
    private readonly handlers: Map<string, { socketId: string; hasAccess: () => boolean }> = new Map()
    private readonly socketIdToMethods: Map<string, Set<string>> = new Map()

    /** `hasAccess` is asked again on every lookup: a registration can outlive its session. */
    register(socket: Socket, method: string, hasAccess: () => boolean): void {
        if (!method || !hasAccess()) {
            return
        }

        this.handlers.set(method, { socketId: socket.id, hasAccess })

        const existing = this.socketIdToMethods.get(socket.id)
        if (existing) {
            existing.add(method)
        } else {
            this.socketIdToMethods.set(socket.id, new Set([method]))
        }
    }

    unregister(socket: Socket, method: string): void {
        const socketId = this.handlers.get(method)?.socketId
        if (socketId === socket.id) {
            this.handlers.delete(method)
        }

        const methods = this.socketIdToMethods.get(socket.id)
        if (methods) {
            methods.delete(method)
            if (methods.size === 0) {
                this.socketIdToMethods.delete(socket.id)
            }
        }
    }

    unregisterAll(socket: Socket): void {
        const methods = this.socketIdToMethods.get(socket.id)
        if (!methods) {
            return
        }
        for (const method of methods) {
            const socketId = this.handlers.get(method)?.socketId
            if (socketId === socket.id) {
                this.handlers.delete(method)
            }
        }
        this.socketIdToMethods.delete(socket.id)
    }

    getSocketIdForMethod(method: string): string | null {
        const handler = this.handlers.get(method)
        return handler?.hasAccess() ? handler.socketId : null
    }
}

