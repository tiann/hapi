import { isCursorAcpCatalogModelId } from '@hapi/protocol';
import { createCursorAcpBackend } from '@/cursor/utils/cursorAcpBackend';
import { buildCursorModelsSnapshotFromAcp } from '@/cursor/utils/cursorAcpModelsSnapshot';
import type { ListCursorModelsResponse } from './cursorModels';
import { getErrorMessage } from './rpcResponses';

function hasAcpWireCatalog(response: ListCursorModelsResponse): boolean {
    return (response.availableModels ?? []).some((model) => isCursorAcpCatalogModelId(model.modelId));
}

/**
 * Short-lived `agent acp` subprocess: `initialize` + `session/new` to capture the
 * Zed-style wire catalog. Used for New Session when no on-disk ACP cache exists.
 */
export async function runCursorAcpModelProbe(cwd?: string): Promise<ListCursorModelsResponse> {
    const explicitCwd = cwd?.trim();
    const resolvedCwd = explicitCwd || process.cwd();
    // Without an explicit cwd, resolvedCwd falls back to this runner's own
    // process.cwd() — not a workspace the caller chose. --trust is a standing
    // grant Cursor persists to disk, so don't request it for that fallback.
    const backend = createCursorAcpBackend(
        explicitCwd ? { cwd: resolvedCwd } : { cwd: resolvedCwd, trustWorkspace: false }
    );

    try {
        await backend.initialize();
        const sessionId = await backend.newSession({
            cwd: resolvedCwd,
            mcpServers: []
        });
        const snapshot = buildCursorModelsSnapshotFromAcp(backend, sessionId);
        if (!snapshot || snapshot.availableModels.length === 0) {
            return { success: false, error: 'Cursor ACP session/new returned no models' };
        }

        const response: ListCursorModelsResponse = {
            success: true,
            availableModels: snapshot.availableModels,
            currentModelId: snapshot.currentModelId,
            ...(snapshot.parameterized ? { parameterized: true } : {})
        };
        if (!hasAcpWireCatalog(response)) {
            return { success: false, error: 'Cursor ACP catalog has no wire model ids' };
        }
        return response;
    } catch (error) {
        return {
            success: false,
            error: getErrorMessage(error, 'Failed to discover Cursor models via ACP')
        };
    } finally {
        await backend.disconnect().catch(() => undefined);
    }
}

export function cursorProbeResponseHasWireCatalog(response: ListCursorModelsResponse): boolean {
    return response.success === true && hasAcpWireCatalog(response);
}
