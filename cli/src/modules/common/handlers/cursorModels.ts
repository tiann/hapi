import { logger } from '@/ui/logger';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';
import type { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager';
import {
    listCursorModels,
    type ListCursorModelsRequest,
    type ListCursorModelsResponse
} from '../cursorModels';
import { getErrorMessage, rpcError } from '../rpcResponses';

export interface CursorModelsWorkspacePolicy {
    resolveForCheck: (path: string) => Promise<string>;
    isWithinBrowseRoots: (path: string) => boolean;
}

export function registerCursorModelHandlers(
    rpcHandlerManager: RpcHandlerManager,
    workingDirectory: string,
    workspacePolicy?: CursorModelsWorkspacePolicy
): void {
    rpcHandlerManager.registerHandler<ListCursorModelsRequest, ListCursorModelsResponse>(
        RPC_METHODS.ListCursorModels,
        async (data) => {
            logger.debug('List Cursor models request');

            try {
                // data.cwd is a client-selected workspace (New Session's
                // target directory), distinct from this registration's own
                // workingDirectory (the runner's invoked cwd). Only trust it
                // once resolved and confirmed within the machine's own
                // workspace roots -- a session-scoped registration has no
                // workspacePolicy at all, so a session's own RPC always
                // resolves against its fixed path regardless of this field.
                let cwd = workingDirectory;
                const requestedCwd = typeof data?.cwd === 'string' ? data.cwd.trim() : '';
                if (requestedCwd && workspacePolicy) {
                    const resolved = await workspacePolicy.resolveForCheck(requestedCwd);
                    if (workspacePolicy.isWithinBrowseRoots(resolved)) {
                        cwd = resolved;
                    }
                }
                return await listCursorModels({ cwd });
            } catch (error) {
                logger.debug('Failed to list Cursor models:', error);
                return rpcError(getErrorMessage(error, 'Failed to list Cursor models'));
            }
        }
    );
}
