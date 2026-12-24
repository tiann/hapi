import { z } from 'zod'
import { rpcKey, type RpcRegistry } from '../../rpcRegistry'
import type { CliSocketWithData } from '../../socketTypes'
import type { AccessResult } from './types'

const rpcRegisterSchema = z.object({
    method: z.string().min(1)
})

const rpcUnregisterSchema = z.object({
    method: z.string().min(1)
})

export type RpcHandlersDeps = {
    rpcRegistry: RpcRegistry
    resolveSessionAccess: (sessionId: string) => AccessResult<unknown>
    resolveMachineAccess: (machineId: string) => AccessResult<unknown>
}

export function registerRpcHandlers(socket: CliSocketWithData, deps: RpcHandlersDeps): void {
    const { rpcRegistry, resolveSessionAccess, resolveMachineAccess } = deps

    socket.on('rpc-register', (data: unknown) => {
        const parsed = rpcRegisterSchema.safeParse(data)
        if (!parsed.success) {
            return
        }
        // Methods are `<sessionId>:<name>` or `<machineId>:<name>`. The CLI connects
        // only after the hub has the row, so an unknown target is refused too.
        const { method } = parsed.data
        const targetId = method.split(':', 1)[0]
        if (resolveSessionAccess(targetId).ok) {
            rpcRegistry.register(socket, rpcKey('session', method))
        }
        if (resolveMachineAccess(targetId).ok) {
            rpcRegistry.register(socket, rpcKey('machine', method))
        }
    })

    socket.on('rpc-unregister', (data: unknown) => {
        const parsed = rpcUnregisterSchema.safeParse(data)
        if (!parsed.success) {
            return
        }
        rpcRegistry.unregister(socket, rpcKey('session', parsed.data.method))
        rpcRegistry.unregister(socket, rpcKey('machine', parsed.data.method))
    })
}
