import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CursorModelsResponse } from '@hapi/protocol/apiTypes';
import { getAgentLaunchCommand, resolveExecutable } from '@/agent/agentLaunchCommand';
import { resolveHapiHomeDir } from '@/configuration';

function getHapiHomeDir(): string {
    return resolveHapiHomeDir();
}

function getSharedCachePath(): string {
    return join(getHapiHomeDir(), 'cache', 'cursor-models.json');
}

function isUsableModelsResponse(response: CursorModelsResponse | null): response is CursorModelsResponse {
    return Boolean(
        response?.success
        && (response.availableModels?.length ?? 0) > 0
    );
}

/**
 * Bumped when a cached catalog can no longer be trusted. v1 carried synthesized
 * `[fast=…]` wire ids that Cursor rejects at `session/new`; `listCursorModels`
 * serves the on-disk cache without re-probing, so stale entries must not be read.
 */
const SHARED_CACHE_VERSION = 2;

export type CursorExecutableIdentity = {
    path: string;
    mtimeMs: number;
};

type SharedCacheEnvelope = {
    version: number;
    capturedAt?: number;
    cursorExecutable?: CursorExecutableIdentity | null;
    response: CursorModelsResponse;
};

export type WriteSharedCursorModelsCacheOptions = {
    /** Keep the original ACP/probe capture time and executable identity. */
    preserveCapture?: boolean;
};

export type SharedCursorModelsCacheEnvelope = {
    capturedAt?: number;
    cursorExecutable: CursorExecutableIdentity | null;
    response: CursorModelsResponse;
};

/**
 * Executable identity of the Cursor binary that produced the in-flight catalog.
 * Captured when an ACP backend or model probe starts so a later republish cannot
 * stamp a newer on-disk binary onto a catalog from the old process.
 */
let catalogOriginExecutable: CursorExecutableIdentity | null | undefined;

function readSharedCacheEnvelope(): SharedCacheEnvelope | null {
    const path = getSharedCachePath();
    if (!existsSync(path)) {
        return null;
    }

    try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<SharedCacheEnvelope> | null;
        if (!parsed || parsed.version !== SHARED_CACHE_VERSION) {
            return null;
        }
        const response = parsed.response ?? null;
        if (!isUsableModelsResponse(response)) {
            return null;
        }
        const envelope: SharedCacheEnvelope = {
            version: SHARED_CACHE_VERSION,
            capturedAt: typeof parsed.capturedAt === 'number' ? parsed.capturedAt : undefined,
            cursorExecutable: parsed.cursorExecutable ?? null,
            response
        };
        onSharedCacheReadForTests?.();
        return envelope;
    } catch {
        return null;
    }
}

/** Resolved Cursor binary identity, or null when it cannot be verified. */
export function getResolvedCursorExecutableIdentity(): CursorExecutableIdentity | null {
    const resolved = resolveExecutable(getAgentLaunchCommand('cursor'));
    if (!resolved) {
        return null;
    }
    try {
        return { path: resolved, mtimeMs: statSync(resolved).mtimeMs };
    } catch {
        return null;
    }
}

export function readSharedCursorModelsCacheExecutableIdentity(): CursorExecutableIdentity | null {
    const identity = readSharedCacheEnvelope()?.cursorExecutable;
    if (!identity || typeof identity.path !== 'string' || typeof identity.mtimeMs !== 'number') {
        return null;
    }
    return identity;
}

/** Cross-process catalog for New Session while an ACP lock blocks `agent --list-models`. */
export function readSharedCursorModelsCache(): CursorModelsResponse | null {
    return readSharedCacheEnvelope()?.response ?? null;
}

export function readSharedCursorModelsCacheEnvelope(): SharedCursorModelsCacheEnvelope | null {
    const envelope = readSharedCacheEnvelope();
    if (!envelope) {
        return null;
    }
    return {
        capturedAt: envelope.capturedAt,
        cursorExecutable: envelope.cursorExecutable ?? null,
        response: envelope.response
    };
}

/** Record the Cursor binary that is about to produce a catalog. */
export function captureCursorCatalogOriginIdentity(
    options: { replace?: boolean } = {}
): CursorExecutableIdentity | null {
    if (options.replace !== false || catalogOriginExecutable === undefined) {
        catalogOriginExecutable = getResolvedCursorExecutableIdentity();
    }
    return catalogOriginExecutable;
}

function identityForLiveCatalogWrite(): CursorExecutableIdentity | null {
    if (catalogOriginExecutable === undefined) {
        catalogOriginExecutable = getResolvedCursorExecutableIdentity();
    }
    return catalogOriginExecutable;
}

/** Age of the on-disk catalog in ms, or null when there is no cache file. */
export function getSharedCursorModelsCacheAgeMs(): number | null {
    const envelope = readSharedCacheEnvelope();
    if (!envelope) {
        return null;
    }
    if (typeof envelope.capturedAt === 'number') {
        return Math.max(0, Date.now() - envelope.capturedAt);
    }
    try {
        return Math.max(0, Date.now() - statSync(getSharedCachePath()).mtimeMs);
    } catch {
        return null;
    }
}

function availableModelIds(response: CursorModelsResponse): string {
    return (response.availableModels ?? []).map((row) => row.modelId).join('\0');
}

export function writeSharedCursorModelsCache(
    response: CursorModelsResponse,
    options: WriteSharedCursorModelsCacheOptions = {}
): void {
    if (!isUsableModelsResponse(response)) {
        return;
    }

    const path = getSharedCachePath();
    try {
        mkdirSync(dirname(path), { recursive: true });
        const existing = readSharedCacheEnvelope();
        const sameRows = Boolean(
            existing
            && availableModelIds(existing.response) === availableModelIds(response)
        );
        const keepCapture = options.preserveCapture || sameRows;
        const capturedAt = existing?.capturedAt
            ?? (existing ? statSync(path).mtimeMs : Date.now());
        const envelope: SharedCacheEnvelope = {
            version: SHARED_CACHE_VERSION,
            capturedAt: keepCapture ? capturedAt : Date.now(),
            cursorExecutable: keepCapture
                ? (existing?.cursorExecutable ?? null)
                : identityForLiveCatalogWrite(),
            response
        };
        writeFileSync(path, JSON.stringify(envelope), 'utf8');
    } catch {
        // Best effort — in-process cache still works in the session child.
    }
}

export function _resetSharedCursorModelsCacheForTests(): void {
    catalogOriginExecutable = undefined;
    onSharedCacheReadForTests = null;
    const path = getSharedCachePath();
    if (existsSync(path)) {
        rmSync(path, { force: true });
    }
}

let onSharedCacheReadForTests: (() => void) | null = null;

export function _setOnSharedCursorModelsCacheReadForTests(hook: (() => void) | null): void {
    onSharedCacheReadForTests = hook;
}

export function _setSharedCursorModelsCacheCapturedAtForTests(capturedAt: number): void {
    const envelope = readSharedCacheEnvelope();
    if (!envelope) {
        return;
    }
    writeFileSync(
        getSharedCachePath(),
        JSON.stringify({ ...envelope, capturedAt }),
        'utf8'
    );
}
