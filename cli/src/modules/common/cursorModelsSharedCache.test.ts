import { afterAll, afterEach, describe, expect, test } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    readSharedCursorModelsCache,
    readSharedCursorModelsCacheEnvelope,
    writeSharedCursorModelsCache,
    _resetCursorCatalogCaptureForTests,
    _resetSharedCursorModelsCacheForTests,
    _setOnBeforeSharedCursorModelsCacheRenameForTests,
    _setSharedCursorModelsCacheCapturedAtForTests
} from './cursorModelsSharedCache';

// Isolate the on-disk cursor-models cache to this file's own HAPI_HOME so
// parallel vitest workers don't race on the shared $HAPI_HOME/cache path
// (see heavygee/hapi#101).
const previousHapiHome = process.env.HAPI_HOME;
const testHapiHome = mkdtempSync(join(tmpdir(), 'hapi-cursor-models-shared-cache-'));
process.env.HAPI_HOME = testHapiHome;

afterEach(() => {
    _setOnBeforeSharedCursorModelsCacheRenameForTests(null);
    _resetSharedCursorModelsCacheForTests();
});

// Remove the per-file temp root after the suite so runs don't leak dirs into
// the system temp dir (afterEach only clears the cache file inside it).
afterAll(() => {
    if (previousHapiHome === undefined) delete process.env.HAPI_HOME;
    else process.env.HAPI_HOME = previousHapiHome;
    rmSync(testHapiHome, { recursive: true, force: true });
});

describe('cursorModelsSharedCache', () => {
    test('round-trips a usable models response', () => {
        const payload = {
            success: true as const,
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]'
        };

        writeSharedCursorModelsCache(payload);

        expect(readSharedCursorModelsCache()).toEqual(payload);
    });

    test('ignores empty or invalid cache files', () => {
        writeSharedCursorModelsCache({ success: true, availableModels: [], currentModelId: null });
        expect(readSharedCursorModelsCache()).toBeNull();
    });

    test('round-trips cliModelSkus with wire catalog', () => {
        const payload = {
            success: true as const,
            availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]',
            cliModelSkus: [
                { modelId: 'gpt-5.5-medium', name: 'GPT-5.5 1M' }
            ]
        };

        writeSharedCursorModelsCache(payload);

        expect(readSharedCursorModelsCache()?.cliModelSkus).toEqual(payload.cliModelSkus);
    });

    test('skips an enrichment write when the source capture was replaced', () => {
        const original = {
            success: true as const,
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]'
        };
        writeSharedCursorModelsCache(original);
        const sourceCapturedAt = Date.now() - 5_000;
        _setSharedCursorModelsCacheCapturedAtForTests(sourceCapturedAt);
        _resetCursorCatalogCaptureForTests();
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [
                { modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' },
                { modelId: 'gpt-5.6[fast=true]', name: 'gpt-5.6' }
            ],
            currentModelId: 'gpt-5.6[fast=true]'
        });

        writeSharedCursorModelsCache(original, {
            preserveCapture: true,
            expectedCapturedAt: sourceCapturedAt
        });

        expect(readSharedCursorModelsCacheEnvelope()?.capturedAt).not.toBe(sourceCapturedAt);

        expect(readSharedCursorModelsCache()?.availableModels?.map((row) => row.modelId)).toEqual([
            'composer-2.5[fast=true]',
            'gpt-5.6[fast=true]'
        ]);
    });

    test('does not restore a superseded catalog after the capture comparison', () => {
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]'
        });
        const sourceCapturedAt = readSharedCursorModelsCacheEnvelope()?.capturedAt;
        const cachePath = join(testHapiHome, 'cache', 'cursor-models.json');
        _setOnBeforeSharedCursorModelsCacheRenameForTests(() => {
            const current = JSON.parse(readFileSync(cachePath, 'utf8')) as {
                version: number;
                capturedAt?: number;
                cursorExecutable?: { path: string; mtimeMs: number } | null;
            };
            writeFileSync(cachePath, JSON.stringify({
                ...current,
                capturedAt: Date.now() + 1_000,
                response: {
                    success: true,
                    availableModels: [
                        { modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' },
                        { modelId: 'gpt-5.6[fast=true]', name: 'gpt-5.6' }
                    ],
                    currentModelId: 'gpt-5.6[fast=true]'
                }
            }), 'utf8');
        });

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]',
            cliModelSkus: [{ modelId: 'composer-2.5', name: 'Composer 2.5' }]
        }, {
            preserveCapture: true,
            expectedCapturedAt: sourceCapturedAt
        });

        expect(readSharedCursorModelsCache()?.availableModels?.map((row) => row.modelId)).toEqual([
            'composer-2.5[fast=true]',
            'gpt-5.6[fast=true]'
        ]);
    });

    test('merges concurrent SKU additions that share a capture revision', () => {
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]',
            cliModelSkus: [{ modelId: 'composer-2.5', name: 'Composer 2.5' }]
        });
        const source = readSharedCursorModelsCacheEnvelope();

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]',
            cliModelSkus: [
                { modelId: 'composer-2.5', name: 'Composer 2.5' },
                { modelId: 'composer-2.5-fast', name: 'Composer 2.5 Fast' }
            ]
        }, {
            preserveCapture: true,
            expectedCapturedAt: source?.capturedAt,
            expectedRevision: source?.revision ?? 0
        });
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]',
            cliModelSkus: [
                { modelId: 'composer-2.5', name: 'Composer 2.5' },
                { modelId: 'gpt-5.6', name: 'GPT-5.6' }
            ]
        }, {
            preserveCapture: true,
            expectedCapturedAt: source?.capturedAt,
            expectedRevision: source?.revision ?? 0
        });

        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId).sort()).toEqual([
            'composer-2.5',
            'composer-2.5-fast',
            'gpt-5.6'
        ]);
    });

    test('publishes a fresh catalog after a crashed writer leaves a stale lock', () => {
        const lockPath = join(testHapiHome, 'cache', 'cursor-models.json.lock');
        mkdirSync(lockPath, { recursive: true });
        const stale = new Date(Date.now() - 20_000);
        utimesSync(lockPath, stale, stale);

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]'
        });

        expect(readSharedCursorModelsCache()?.currentModelId).toBe('composer-2.5[fast=true]');
    });

    test('ignores pre-versioned cache files that carry synthesized wire ids', () => {
        // v1 files carried `[fast=…]` wires Cursor rejects; a runner must re-probe
        // instead of serving them forever (listCursorModels trusts the cache).
        mkdirSync(join(testHapiHome, 'cache'), { recursive: true });
        writeFileSync(
            join(testHapiHome, 'cache', 'cursor-models.json'),
            JSON.stringify({
                success: true,
                availableModels: [{ modelId: 'grok-4.6[fast=false]', name: 'Cursor Grok 4.6' }],
                currentModelId: 'grok-4.6[fast=false]'
            }),
            'utf8'
        );

        expect(readSharedCursorModelsCache()).toBeNull();
    });
});
