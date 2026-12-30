import { isCursorAcpCatalogModelId } from '@hapi/protocol';
import { createCursorAcpBackend } from '@/cursor/utils/cursorAcpBackend';
import { buildCursorModelsSnapshotFromAcp } from '@/cursor/utils/cursorAcpModelsSnapshot';
import type { ListCursorModelsResponse } from './cursorModels';
import {
    captureCursorCatalogIdentityForResolvedSpawn,
    type CursorCatalogCapture
} from './cursorModelsSharedCache';
import { getInvokedCwd } from '@/utils/invokedCwd';
import { getErrorMessage } from './rpcResponses';

function hasAcpWireCatalog(response: ListCursorModelsResponse): boolean {
    return (response.availableModels ?? []).some((model) => isCursorAcpCatalogModelId(model.modelId));
}

/**
 * Short-lived `agent acp` subprocess: `initialize` + `session/new` to capture the
 * Zed-style wire catalog. Used for New Session when no on-disk ACP cache exists.
 *
 * `onCapture`, when supplied, receives the executable identity captured
 * immediately before the real spawn (after any agent-cli spawn lease wait),
 * not before this function is even called. A caller that stamps this
 * probe's discoveries with an identity must use THIS value, not one it
 * pinned earlier itself -- the lease wait can block arbitrarily long while
 * another launch holds it, during which Cursor can be upgraded, so a
 * pre-wait capture can misattribute this probe's own (post-upgrade)
 * discoveries to a pre-upgrade identity. The capture itself fingerprints
 * the EXACT command/profile createCursorAcpBackend already fixed, not a
 * fresh ambient re-resolve -- PATH or the launcher override can point
 * somewhere else entirely by the time the lease clears, and a fresh resolve
 * would follow that even though the already-fixed command is what actually
 * gets spawned.
 */
export async function runCursorAcpModelProbe(
    cwd?: string,
    onCapture?: (capture: CursorCatalogCapture) => void
): Promise<ListCursorModelsResponse> {
    // Not `cwd?.trim()` -- a caller-supplied workspace path is allowed to
    // legitimately end in a space; trimming it here can make it resolve to a
    // DIFFERENT (or nonexistent) directory than what the caller actually
    // captured its profile under. Only fall back to ambient resolution when
    // no directory was supplied at all.
    const resolvedCwd = cwd || getInvokedCwd();
    let backend: ReturnType<typeof createCursorAcpBackend> | undefined;

    try {
        backend = createCursorAcpBackend({
            cwd: resolvedCwd,
            onBeforeSpawn: ({ command, cursorConfigDir, cursorSelector }) => {
                onCapture?.(captureCursorCatalogIdentityForResolvedSpawn(command, cursorConfigDir, cursorSelector));
            }
        });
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
        await backend?.disconnect().catch(() => undefined);
    }
}

export function cursorProbeResponseHasWireCatalog(response: ListCursorModelsResponse): boolean {
    return response.success === true && hasAcpWireCatalog(response);
}
