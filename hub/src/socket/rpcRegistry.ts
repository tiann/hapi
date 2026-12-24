import type { Socket } from 'socket.io'

export type RpcScope = 'session' | 'machine'

/**
 * Registry key of a wire method (`<targetId>:<name>`). Clients choose session ids, so one can equal
 * a machine id of another namespace; the scope keeps the two apart.
 */
export function rpcKey(scope: RpcScope, method: string): string {
    return `${scope}:${method}`
}

export class RpcRegistry {
    private readonly methodToSocketId: Map<string, string> = new Map()
    private readonly socketIdToMethods: Map<string, Set<string>> = new Map()

    register(socket: Socket, method: string): void {
        if (!method) {
            return
        }

        this.methodToSocketId.set(method, socket.id)

        const existing = this.socketIdToMethods.get(socket.id)
        if (existing) {
            existing.add(method)
        } else {
            this.socketIdToMethods.set(socket.id, new Set([method]))
        }
    }

    unregister(socket: Socket, method: string): void {
        const socketId = this.methodToSocketId.get(method)
        if (socketId === socket.id) {
            this.methodToSocketId.delete(method)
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
            const socketId = this.methodToSocketId.get(method)
            if (socketId === socket.id) {
                this.methodToSocketId.delete(method)
            }
        }
        this.socketIdToMethods.delete(socket.id)
    }

    getSocketIdForMethod(method: string): string | null {
        return this.methodToSocketId.get(method) ?? null
    }
}

