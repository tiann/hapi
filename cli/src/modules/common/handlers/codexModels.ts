import { logger } from '@/ui/logger';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';
import type { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager';
import {
    listCodexModels,
    type ListCodexModelsRequest,
    type ListCodexModelsResponse
} from '../codexModels';
import { getErrorMessage, rpcError } from '../rpcResponses';

export function registerCodexModelHandlers(rpcHandlerManager: RpcHandlerManager): void {
    rpcHandlerManager.registerHandler<ListCodexModelsRequest, ListCodexModelsResponse>(RPC_METHODS.ListCodexModels, async (data) => {
        const flavor = data?.flavor === 'dcl' ? 'dcl' : 'codex';
        const label = flavor === 'dcl' ? 'DeepSeek Code' : 'Codex';
        logger.debug(`List ${label} models request`);

        try {
            const catalog = await listCodexModels(data?.includeHidden === true, flavor);
            return { success: true, ...catalog };
        } catch (error) {
            logger.debug(`Failed to list ${label} models:`, error);
            return rpcError(getErrorMessage(error, `Failed to list ${label} models`));
        }
    });
}
