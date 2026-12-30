import { stat } from 'node:fs/promises';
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
                // once resolved, confirmed within the machine's own
                // workspace roots, AND confirmed to exist as a directory --
                // a session-scoped registration has no workspacePolicy at
                // all, so a session's own RPC always resolves against its
                // fixed path regardless of this field.
                let cwd = workingDirectory;
                const requestedCwd = typeof data?.cwd === 'string' ? data.cwd.trim() : '';
                if (requestedCwd && workspacePolicy) {
                    const resolved = await workspacePolicy.resolveForCheck(requestedCwd);
                    if (workspacePolicy.isWithinBrowseRoots(resolved)) {
                        // resolveForCheck tolerates a MISSING path (New
                        // Session allows a directory that will be created at
                        // launch): it walks up to the nearest existing
                        // ancestor and joins the missing tail back on, which
                        // is correct for classifying containment but not for
                        // trusting this as a probe cwd -- Cursor's own ACP
                        // process cannot start in a directory that doesn't
                        // exist yet, leaving the picker empty on a cold
                        // machine. Stay on workingDirectory (the registered,
                        // already-existing runner directory) until the
                        // selected workspace actually exists.
                        const exists = await stat(resolved).then((entry) => entry.isDirectory()).catch(() => false);
                        if (exists) {
                            cwd = resolved;
                        }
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
