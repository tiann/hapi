import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import type { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager'
import { getProcessStartMarker } from '@/utils/process'

/** Never alias this to KillSession: older clients must refuse, not archive. */
export function registerSuspendForRestart(rpc: RpcHandlerManager, suspend: () => void | Promise<void>): void {
    rpc.registerHandler(RPC_METHODS.SuspendForRestart, async (raw: unknown) => {
        const target = raw as { pid?: number; marker?: string } | null
        if (target?.pid !== process.pid || !target.marker || target.marker !== getProcessStartMarker(process.pid)) {
            throw new Error('Session generation changed before restart')
        }
        await suspend()
        return { success: true }
    })
}
