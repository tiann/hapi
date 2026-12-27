import type { CursorModelsResponse } from '@hapi/protocol/apiTypes';
import {
    CURSOR_AUTO_MODEL_ID,
    cursorSpawnModelId,
    isCursorAutoModelId,
    parseCursorAvailableModelsFromRejection,
    remapStaleCursorModelId
} from '@hapi/protocol';
import { readSharedCursorModelsCache } from '@/modules/common/cursorModelsSharedCache';

export function catalogEntriesFromCursorModelsResponse(
    response: CursorModelsResponse | null | undefined
): { modelId: string }[] {
    if (!response?.success) {
        return [];
    }

    const entries: { modelId: string }[] = [];
    for (const entry of response.availableModels ?? []) {
        const modelId = entry.modelId?.trim();
        if (modelId) {
            entries.push({ modelId });
        }
    }
    for (const entry of response.cliModelSkus ?? []) {
        const modelId = entry.modelId?.trim();
        if (modelId) {
            entries.push({ modelId });
        }
    }
    return entries;
}

export function resolveCursorSpawnModel(
    model: string | null | undefined
): string | null | undefined {
    const pinned = cursorSpawnModelId(model);
    if (!pinned) {
        return model;
    }
    if (pinned === CURSOR_AUTO_MODEL_ID) {
        return CURSOR_AUTO_MODEL_ID;
    }
    const trimmed = pinned;

    // KNOWN GAP (tiann/hapi#3125, declined on #1753): defect at cursorStaleModelRemap.ts --
    // readSharedCursorModelsCache returns only the response, with no identity check against the calling
    // session's own executable/profile -- the write side this reads
    // (cursorModelsSharedCache.ts's retention logic) already gates retained
    // CLI SKUs on existingIdentityMatches, but this read does not. A reseed
    // can retain a same-family SKU confirmed under a DIFFERENT Cursor
    // profile sharing this cache file; on resume, that retained SKU can
    // replace a valid saved wire this session's own install never actually
    // offered. Closing it needs this cycle's own executable/profile (the
    // caller only has `session.path`, not plumbed to either call site of
    // this function today) threaded through and checked the same way
    // cursorModels.ts gates every other shared-cache read.
    const cached = catalogEntriesFromCursorModelsResponse(readSharedCursorModelsCache());
    if (cached.length === 0) {
        return model;
    }

    return remapStaleCursorModelId(trimmed, cached) ?? model;
}

export function tryRemapCursorSpawnModelFromError(
    model: string | null | undefined,
    ...sources: Array<string | null | undefined>
): string | null {
    const trimmed = model?.trim();
    if (!trimmed || isCursorAutoModelId(trimmed)) {
        return null;
    }

    for (const source of sources) {
        if (!source?.trim()) {
            continue;
        }
        const available = parseCursorAvailableModelsFromRejection(source).map((modelId) => ({ modelId }));
        if (available.length === 0) {
            continue;
        }
        const remapped = remapStaleCursorModelId(trimmed, available);
        if (remapped && remapped !== trimmed) {
            return remapped;
        }
    }

    return null;
}

/** Retry stderr remap on the original legacy wire when cache pre-resolution picked a stale SKU. */
export function tryRemapCursorSpawnModelFromConnectError(
    resolvedSpawnModel: string | null | undefined,
    requestedSpawnModel: string | null | undefined,
    ...sources: Array<string | null | undefined>
): string | null {
    return tryRemapCursorSpawnModelFromError(resolvedSpawnModel, ...sources)
        ?? tryRemapCursorSpawnModelFromError(requestedSpawnModel, ...sources);
}
