import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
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
    revision?: number;
    cursorExecutable?: CursorExecutableIdentity | null;
    response: CursorModelsResponse;
};

export type WriteSharedCursorModelsCacheOptions = {
    /** Keep the original ACP/probe capture time and executable identity. */
    preserveCapture?: boolean;
    /** Skip the write when the on-disk snapshot is no longer this capture. */
    expectedCapturedAt?: number;
    /** Skip the write when a later live publication reused the same capture time. */
    expectedRevision?: number;
    /** Used when a legacy envelope has no capture timestamp. */
    expectedAvailableModelIds?: string;
};

export type SharedCursorModelsCacheEnvelope = {
    capturedAt?: number;
    revision?: number;
    cursorExecutable: CursorExecutableIdentity | null;
    response: CursorModelsResponse;
};

type SharedCacheLockOwner = {
    pid: number;
    token: string;
};

/**
 * Executable identity of the Cursor binary that produced the in-flight catalog.
 * Captured when an ACP backend or model probe starts so a later republish cannot
 * stamp a newer on-disk binary onto a catalog from the old process.
 */
let catalogOriginExecutable: CursorExecutableIdentity | null | undefined;
let catalogCapturedAt: number | undefined;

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
            revision: typeof parsed.revision === 'number' ? parsed.revision : undefined,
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
        revision: envelope.revision,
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
        catalogCapturedAt = Date.now();
    }
    return catalogOriginExecutable;
}

function liveCatalogCapture(): { capturedAt: number; cursorExecutable: CursorExecutableIdentity | null } {
    if (catalogOriginExecutable === undefined || catalogCapturedAt === undefined) {
        catalogOriginExecutable = getResolvedCursorExecutableIdentity();
        catalogCapturedAt = Date.now();
    }
    return { capturedAt: catalogCapturedAt, cursorExecutable: catalogOriginExecutable };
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

function snapshotMatchesExpected(
    existing: SharedCacheEnvelope | null,
    options: WriteSharedCursorModelsCacheOptions
): boolean {
    if (options.expectedRevision !== undefined) {
        return Boolean(existing && (existing.revision ?? 0) === options.expectedRevision);
    }
    if (options.expectedCapturedAt !== undefined) {
        return Boolean(existing && existing.capturedAt === options.expectedCapturedAt);
    }
    if (options.expectedAvailableModelIds !== undefined) {
        return Boolean(existing && availableModelIds(existing.response) === options.expectedAvailableModelIds);
    }
    return true;
}

function readSharedCacheLockOwner(lockPath: string): SharedCacheLockOwner | null {
    try {
        const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<SharedCacheLockOwner> | null;
        if (!parsed || typeof parsed.pid !== 'number' || typeof parsed.token !== 'string' || !parsed.token) {
            return null;
        }
        return { pid: parsed.pid, token: parsed.token };
    } catch {
        return null;
    }
}

function recoverDeadSharedCacheLock(lockPath: string, observed: SharedCacheLockOwner): void {
    const current = readSharedCacheLockOwner(lockPath);
    if (!current || current.token !== observed.token || isPidAlive(current.pid)) {
        return;
    }
    const recoveryPath = `${lockPath}.${observed.token}.dead`;
    try {
        renameSync(lockPath, recoveryPath);
    } catch {
        return;
    }
    try {
        const recovered = readSharedCacheLockOwner(recoveryPath);
        if (!recovered || recovered.token !== observed.token || isPidAlive(recovered.pid)) {
            try {
                linkSync(recoveryPath, lockPath);
            } catch {
                // A successor already published a new lock.
            }
            return;
        }
    } finally {
        try {
            unlinkSync(recoveryPath);
        } catch {
            // Best effort cleanup of the recovery path.
        }
    }
}

function getSharedCacheLockPath(): string {
    return `${getSharedCachePath()}.lock`;
}

function isPidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

function sleepMs(ms: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

let sharedCacheLockDepth = 0;

function withSharedCursorModelsCacheLock(fn: () => void): void {
    if (sharedCacheLockDepth > 0) {
        sharedCacheLockDepth += 1;
        try {
            fn();
        } finally {
            sharedCacheLockDepth -= 1;
        }
        return;
    }

    const lockPath = getSharedCacheLockPath();
    mkdirSync(dirname(lockPath), { recursive: true });
    const owner: SharedCacheLockOwner = { pid: process.pid, token: randomUUID() };
    const candidate = `${lockPath}.${owner.token}.tmp`;
    const deadline = Date.now() + 2_000;
    let acquired = false;
    while (Date.now() < deadline) {
        try {
            writeFileSync(candidate, JSON.stringify(owner), { encoding: 'utf8', flag: 'wx' });
            try {
                linkSync(candidate, lockPath);
                acquired = true;
                break;
            } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;
                if (code !== 'EEXIST') {
                    throw error;
                }
                const existing = readSharedCacheLockOwner(lockPath);
                if (existing && !isPidAlive(existing.pid)) {
                    recoverDeadSharedCacheLock(lockPath, existing);
                    continue;
                }
            } finally {
                rmSync(candidate, { force: true });
            }
        } catch (error) {
            rmSync(candidate, { force: true });
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'EEXIST') {
                throw error;
            }
        }
        sleepMs(10);
    }
    if (!acquired) {
        return;
    }
    sharedCacheLockDepth = 1;
    try {
        fn();
    } finally {
        sharedCacheLockDepth = 0;
        try {
            if (readSharedCacheLockOwner(lockPath)?.token === owner.token) {
                unlinkSync(lockPath);
            }
        } catch {
            // Best effort unlock.
        }
    }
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
        withSharedCursorModelsCacheLock(() => {
            mkdirSync(dirname(path), { recursive: true });
            const existing = readSharedCacheEnvelope();
            if (!snapshotMatchesExpected(existing, options)) {
                return;
            }
            const live = liveCatalogCapture();
            const capturedAt = options.preserveCapture
                ? (existing?.capturedAt ?? (existing ? statSync(path).mtimeMs : live.capturedAt))
                : live.capturedAt;
            if (
                !options.preserveCapture
                && typeof existing?.capturedAt === 'number'
                && existing.capturedAt > capturedAt
            ) {
                // An older session must not replace a newer live capture.
                return;
            }
            const revision = options.preserveCapture
                ? (existing?.revision ?? 0)
                : ((existing?.revision ?? 0) + 1);
            const envelope: SharedCacheEnvelope = {
                version: SHARED_CACHE_VERSION,
                capturedAt,
                revision,
                cursorExecutable: options.preserveCapture
                    ? (existing?.cursorExecutable ?? null)
                    : live.cursorExecutable,
                response
            };
            const tmp = `${path}.${process.pid}.tmp`;
            writeFileSync(tmp, JSON.stringify(envelope), 'utf8');
            onBeforeSharedCacheRenameForTests?.();
            const latest = readSharedCacheEnvelope();
            if (!snapshotMatchesExpected(latest, options)) {
                rmSync(tmp, { force: true });
                return;
            }
            if (
                !options.preserveCapture
                && typeof latest?.capturedAt === 'number'
                && latest.capturedAt > capturedAt
            ) {
                rmSync(tmp, { force: true });
                return;
            }
            renameSync(tmp, path);
        });
    } catch {
        // Best effort — in-process cache still works in the session child.
    }
}

export function _resetCursorCatalogCaptureForTests(): void {
    catalogOriginExecutable = undefined;
    catalogCapturedAt = undefined;
}

export function _setCursorCatalogCaptureCapturedAtForTests(capturedAt: number): void {
    catalogCapturedAt = capturedAt;
}

export function _resetSharedCursorModelsCacheForTests(): void {
    catalogOriginExecutable = undefined;
    catalogCapturedAt = undefined;
    onSharedCacheReadForTests = null;
    onBeforeSharedCacheRenameForTests = null;
    const path = getSharedCachePath();
    if (existsSync(path)) {
        rmSync(path, { force: true });
    }
    const lockPath = `${path}.lock`;
    if (existsSync(lockPath)) {
        rmSync(lockPath, { force: true });
    }
}

let onSharedCacheReadForTests: (() => void) | null = null;

export function _setOnSharedCursorModelsCacheReadForTests(hook: (() => void) | null): void {
    onSharedCacheReadForTests = hook;
}

let onBeforeSharedCacheRenameForTests: (() => void) | null = null;

export function _setOnBeforeSharedCursorModelsCacheRenameForTests(hook: (() => void) | null): void {
    onBeforeSharedCacheRenameForTests = hook;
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
